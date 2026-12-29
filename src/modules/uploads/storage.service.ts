import { BadRequestException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'crypto';
import { PresignUploadDto } from './dto/presign-upload.dto';

const EXT_MAP: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
};

/** An address on R2's S3 API host, which needs a signature to read. */
function isPrivateStorageUrl(value: string): boolean {
  if (!value) return false;
  try {
    return new URL(value).hostname.toLowerCase().endsWith('.r2.cloudflarestorage.com');
  } catch {
    return false;
  }
}

const PHOTO_KEY = /^properties\/([0-9a-f-]{36})\/photo\/([0-9a-f-]{36}\.(?:jpg|png|webp))$/;

export interface PresignedUpload {
  key: string;
  uploadUrl: string;
  url: string;
  expiresIn: number;
}

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private readonly client: S3Client | null;
  private readonly bucket: string;
  private readonly publicBaseUrl: string;
  private readonly presignExpiresIn = 900;
  private readonly storageHost: string;

  constructor(private readonly config: ConfigService) {
    const endpointValue = this.config.get<string>('S3_ENDPOINT', '').trim();
    this.bucket = this.config.get<string>('S3_BUCKET', 'ezyhotels-staging').trim();
    // An R2 S3-API address (<account>.r2.cloudflarestorage.com) is never
    // public, even when it is put in S3_PUBLIC_BASE_URL: treat that as unset,
    // so photos are served by the API instead of as broken links.
    const publicBase = this.config.get<string>('S3_PUBLIC_BASE_URL', '').trim().replace(/\/$/, '');
    this.publicBaseUrl = isPrivateStorageUrl(publicBase) ? '' : publicBase;

    this.storageHost = '';
    if (endpointValue) {
      try { this.storageHost = new URL(endpointValue).host; } catch { /* checked again below */ }
    }

    if (!endpointValue || !this.config.get<string>('S3_ACCESS_KEY_ID') || !this.config.get<string>('S3_SECRET_ACCESS_KEY')) {
      this.client = null;
      return;
    }

    const endpoint = new URL(endpointValue);
    this.client = new S3Client({
      endpoint: endpoint.origin,
      region: this.config.get<string>('S3_REGION', 'auto'),
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: {
        accessKeyId: this.config.getOrThrow<string>('S3_ACCESS_KEY_ID'),
        secretAccessKey: this.config.getOrThrow<string>('S3_SECRET_ACCESS_KEY'),
      },
    });
  }

  private privateBucket(): string {
    // Temporary staging mode: use the configured bucket until a dedicated
    // private bucket is provisioned. Set S3_PRIVATE_BUCKET later to split it.
    return this.config.get<string>('S3_PRIVATE_BUCKET', '').trim() || this.bucket;
  }
  private apiBase(): string {
    const base = (this.config.get<string>('API_PUBLIC_URL', '').trim() || 'https://ezyhotelserver-production.up.railway.app').replace(/\/$/, '');
    if (!base || !/^https?:\/\//.test(base)) throw new ServiceUnavailableException('Document API URL is not configured');
    return base;
  }
  private documentBase(): string {
    return this.apiBase() + '/uploads/documents';
  }

  /**
   * Where a hotel photo is served from. With S3_PUBLIC_BASE_URL set (a public
   * bucket or CDN), straight from there. Otherwise the bucket is private, so
   * the API serves it at /media/photos/... (MediaController) and no bucket
   * setting is needed.
   */
  photoUrl(key: string): string {
    if (this.publicBaseUrl) return `${this.publicBaseUrl}/${key}`;
    const match = PHOTO_KEY.exec(key);
    if (!match) return endpointForObject(this.config, this.bucket, key);
    return `${this.apiBase()}/media/photos/${match[1]}/${match[2]}`;
  }

  /**
   * A photo link saved before photos were served by the API points at the
   * private bucket and does not open. Returns the served link for such a
   * link, or null when the link is fine as it is.
   */
  servedPhotoUrl(url: string): string | null {
    if (this.publicBaseUrl) return null;
    let parsed: URL;
    try { parsed = new URL(url); } catch { return null; }
    // A signed link (upload or download) has a query string: leave it alone.
    const privateHost = parsed.host === this.storageHost || isPrivateStorageUrl(url);
    if (!privateHost || parsed.search || parsed.hash) return null;
    const match = /(?:^|\/)properties\/([0-9a-f-]{36})\/photo\/([0-9a-f-]{36}\.(?:jpg|jpeg|png|webp))$/i.exec(parsed.pathname);
    if (!match) return null;
    try {
      return `${this.apiBase()}/media/photos/${match[1]}/${match[2]}`;
    } catch {
      return null;
    }
  }

  /** The photo's bytes, for the public /media/photos route. */
  async openPhoto(propertyId: string, file: string): Promise<{ body: NodeJS.ReadableStream; contentType: string; length?: number }> {
    if (!this.client) throw new ServiceUnavailableException('Object storage is not configured');
    if (!/^[0-9a-f-]{36}$/i.test(propertyId) || !/^[0-9a-f-]{36}\.(jpg|jpeg|png|webp)$/i.test(file)) throw new NotFoundException();
    try {
      const object = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: `properties/${propertyId}/photo/${file}` }));
      const contentType = object.ContentType ?? '';
      if (!object.Body || !contentType.startsWith('image/')) throw new NotFoundException();
      return { body: object.Body as NodeJS.ReadableStream, contentType, length: object.ContentLength };
    } catch (err) {
      if (err instanceof NotFoundException) throw err;
      const name = (err as { name?: string }).name;
      if (name === 'NoSuchKey' || name === 'NotFound') throw new NotFoundException();
      throw err;
    }
  }
  private documentKey(propertyId: string, file: string): string {
    if (!/^[0-9a-f-]{36}\.(pdf|jpg|png|webp)$/.test(file)) throw new BadRequestException('Invalid document reference');
    return 'properties/' + propertyId + '/document/' + file;
  }
  async validateDocument(propertyId: string, url: string, imageOnly = false): Promise<void> {
    if (!this.client) throw new ServiceUnavailableException('Object storage is not configured');
    const prefix = this.documentBase() + '/' + propertyId + '/';
    if (!url.startsWith(prefix)) throw new BadRequestException('Upload documents to private storage before saving');
    const key = this.documentKey(propertyId, url.slice(prefix.length));
    const object = await this.client.send(new HeadObjectCommand({ Bucket: this.privateBucket(), Key: key }));
    if (imageOnly && !['image/jpeg', 'image/png', 'image/webp'].includes(object.ContentType ?? '')) throw new BadRequestException('Owner photo must be an image');
    if (!object.ContentLength || object.ContentLength > 10 * 1024 * 1024 || !Object.keys(EXT_MAP).includes(object.ContentType ?? '')) {
      throw new BadRequestException('Document size or content type is invalid');
    }
  }
  async readDocument(propertyId: string, file: string): Promise<{ url: string }> {
    if (!this.client) throw new ServiceUnavailableException('Object storage is not configured');
    const key = this.documentKey(propertyId, file);
    return { url: await getSignedUrl(this.client, new GetObjectCommand({
      Bucket: this.privateBucket(), Key: key, ResponseCacheControl: 'private, no-store',
    }), { expiresIn: 60 }) };
  }
  async readPhoto(propertyId: string, file: string): Promise<{ url: string }> {
    if (!this.client) throw new ServiceUnavailableException('Object storage is not configured');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/.test(file)) {
      throw new BadRequestException('Invalid photo reference');
    }
    return { url: await getSignedUrl(this.client, new GetObjectCommand({
      Bucket: this.bucket, Key: `properties/${propertyId}/photo/${file}`,
      ResponseCacheControl: 'private, no-store',
    }), { expiresIn: 300 }) };
  }

  async presignPut(dto: PresignUploadDto): Promise<PresignedUpload> {
    if (!this.client) {
      throw new ServiceUnavailableException('Object storage is not configured');
    }

    const extension = EXT_MAP[dto.contentType];
    const key = `properties/${dto.propertyId}/${dto.kind}/${randomUUID()}${extension}`;
    const command = new PutObjectCommand({
      Bucket: dto.kind === 'document' ? this.privateBucket() : this.bucket,
      Key: key,
      ContentType: dto.contentType,
      ContentLength: dto.size,
    });

    const uploadUrl = await getSignedUrl(this.client, command, {
      expiresIn: this.presignExpiresIn,
      signableHeaders: new Set(['content-type', 'content-length']),
    });

    this.logger.log({ event: 'storage.upload_presigned', propertyId: dto.propertyId, kind: dto.kind });

    return {
      key,
      uploadUrl,
      url: dto.kind === 'document' ? this.documentBase() + '/' + dto.propertyId + '/' + key.split('/').pop() : this.photoUrl(key),
      expiresIn: this.presignExpiresIn,
    };
  }
}

function endpointForObject(config: ConfigService, bucket: string, key: string): string {
  const endpoint = config.getOrThrow<string>('S3_ENDPOINT').replace(/\/$/, '');
  if (endpoint.endsWith(`/${bucket}`)) return `${endpoint}/${key}`;
  return `${endpoint}/${bucket}/${key}`;
}
