import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PropertyRole } from '@prisma/client';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { dirname, join } from 'path';
import { Readable } from 'stream';
import { PrismaService } from '../database/prisma.service';
import { GlobalRole } from '../auth/entities/user.entity';
import { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { UsersRepository } from '../auth/repositories/user.repository';
import { RedisService } from '../redis/redis.service';
import { PresignUploadDto } from './dto/presign-upload.dto';
import {
  UPLOAD_RULES,
  UPLOAD_TOKEN_TTL_MS,
  buildUploadKey,
  contentMatchesType,
  extensionFor,
  isValidDocumentFileName,
  normaliseContentType,
  resolveStoragePath,
  signUploadToken,
  uploadTokenId,
  verifyUploadToken,
} from './upload-security';

export interface PresignResult {
  uploadUrl: string;
  url: string;
  key: string;
}

const DOCUMENT_CONTENT_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  png: 'image/png',
};

/**
 * Local-disk upload pipeline (dev and single-box deployments). The portal asks
 * for a short-lived signed upload link, PUTs the raw file to it, and stores the
 * returned `url` in the onboarding draft. Photos are public; documents (KYC)
 * are only readable through the authenticated documents route.
 *
 * Swapping to S3/R2 later means presign() returns a real presigned URL and the
 * PUT/document routes go away; the portal contract stays the same.
 */
@Injectable()
export class UploadsService implements OnModuleInit {
  private readonly logger = new Logger(UploadsService.name);
  private secret = '';
  private baseUrl = '';
  readonly rootDir = join(process.cwd(), 'uploads');

  constructor(
    private readonly config: ConfigService,
    private readonly users: UsersRepository,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  onModuleInit(): void {
    const isProduction = this.config.get<string>('NODE_ENV') === 'production';
    const dedicated = this.config.get<string>('UPLOAD_SIGNING_SECRET');
    if (dedicated) {
      this.secret = dedicated;
    } else if (isProduction) {
      throw new Error('UPLOAD_SIGNING_SECRET must be set in production');
    } else {
      // Dev/test convenience only. Prefixed so an upload token can never be
      // confused with a JWT signed by the same secret.
      this.secret = `upload-dev:${this.config.getOrThrow<string>('JWT_ACCESS_SECRET')}`;
    }
    const port = this.config.get<string | number>('PORT') ?? 4000;
    const base = this.config.get<string>('PUBLIC_API_URL') ?? `http://localhost:${port}`;
    this.baseUrl = base.replace(/\/+$/, '');
  }

  async presign(user: JwtPayload, dto: PresignUploadDto): Promise<PresignResult> {
    const propertyId = dto.propertyId.toLowerCase();
    await this.assertCanUpload(user, propertyId);

    const rules = UPLOAD_RULES[dto.kind];
    const contentType = normaliseContentType(dto.contentType);
    if (!extensionFor(dto.kind, contentType)) {
      throw new BadRequestException(
        dto.kind === 'photo'
          ? 'Photos must be JPG, PNG or WEBP.'
          : 'Documents must be PDF, JPG or PNG.',
      );
    }
    if (dto.size > rules.maxBytes) {
      throw new BadRequestException(
        `File too large. Max ${rules.maxBytes / (1024 * 1024)} MB.`,
      );
    }

    const key = buildUploadKey(dto.kind, propertyId, randomUUID(), contentType);
    const token = signUploadToken(
      { key, contentType, maxSize: dto.size, exp: Date.now() + UPLOAD_TOKEN_TTL_MS },
      this.secret,
    );

    this.logger.log({
      event: 'uploads.presigned',
      userId: user.id,
      propertyId,
      kind: dto.kind,
      key,
      size: dto.size,
    });

    return {
      uploadUrl: `${this.baseUrl}/uploads/put/${token}`,
      url: `${this.baseUrl}/uploads/${key}`,
      key,
    };
  }

  /**
   * Receive the raw file for a signed upload link. `request` is the incoming
   * HTTP stream; nothing else has read it (Nest's body parsers only handle
   * JSON and form bodies).
   */
  async receive(
    token: string,
    contentTypeHeader: string | undefined,
    contentLengthHeader: string | undefined,
    request: Readable,
  ): Promise<{ key: string; url: string; size: number }> {
    const verified = verifyUploadToken(token, this.secret);
    if (!verified.ok) {
      this.logger.warn({ event: 'uploads.put_rejected', reason: verified.reason });
      throw new ForbiddenException(
        verified.reason === 'expired'
          ? 'This upload link has expired. Please try again.'
          : 'Invalid upload link.',
      );
    }
    const { key, contentType, maxSize } = verified.payload;

    if (normaliseContentType(contentTypeHeader) !== contentType) {
      throw new UnsupportedMediaTypeException('Content-Type does not match the upload link.');
    }
    const declaredLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
    if (Number.isFinite(declaredLength) && declaredLength > maxSize) {
      throw new PayloadTooLargeException('File is larger than allowed for this upload link.');
    }

    // Single use: claim the link before reading the body.
    const ttlSeconds = Math.max(
      60,
      Math.ceil((verified.payload.exp - Date.now()) / 1000) + 60,
    );
    const claimed = await this.redis.client.set(
      `uploads:used:${uploadTokenId(token)}`,
      '1',
      'EX',
      ttlSeconds,
      'NX',
    );
    if (claimed !== 'OK') {
      throw new ConflictException('This upload link was already used. Please try again.');
    }

    const body = await this.readBody(request, maxSize);
    if (body.length === 0) {
      throw new BadRequestException('The file is empty.');
    }
    if (!contentMatchesType(body, contentType)) {
      this.logger.warn({ event: 'uploads.put_rejected', reason: 'content_mismatch', key });
      throw new UnsupportedMediaTypeException('The file content does not match its type.');
    }

    const path = resolveStoragePath(this.rootDir, key);
    await fs.mkdir(dirname(path), { recursive: true });
    try {
      await fs.writeFile(path, body, { flag: 'wx', mode: 0o640 });
    } catch (error) {
      if ((error as { code?: string }).code === 'EEXIST') {
        throw new ConflictException('This upload link was already used.');
      }
      throw error;
    }

    this.logger.log({ event: 'uploads.stored', key, size: body.length });
    return { key, url: `${this.baseUrl}/uploads/${key}`, size: body.length };
  }

  /** Storage key (relative to rootDir) + content type of a stored document, or 404. */
  async documentFile(
    propertyId: string,
    file: string,
  ): Promise<{ key: string; contentType: string }> {
    if (!isValidDocumentFileName(file)) {
      throw new NotFoundException('Document not found');
    }
    const key = `documents/${propertyId.toLowerCase()}/${file}`;
    let path: string;
    try {
      path = resolveStoragePath(this.rootDir, key);
    } catch {
      throw new NotFoundException('Document not found');
    }
    try {
      const stat = await fs.stat(path);
      if (!stat.isFile()) throw new Error('not a file');
    } catch {
      throw new NotFoundException('Document not found');
    }
    const ext = file.slice(file.lastIndexOf('.') + 1);
    return { key, contentType: DOCUMENT_CONTENT_TYPES[ext] };
  }

  private async assertCanUpload(user: JwtPayload, propertyId: string): Promise<void> {
    if (
      user.globalRole === GlobalRole.ADMIN ||
      user.globalRole === GlobalRole.SUPER_ADMIN
    ) {
      const exists = await this.prisma.property.findUnique({
        where: { id: propertyId },
        select: { id: true },
      });
      if (!exists) throw new NotFoundException('Property not found');
      return;
    }
    // hasPropertyRole also accepts the property's ownerId (covers drafts,
    // which have no UserPropertyRole row yet).
    const allowed = await this.users.hasPropertyRole(user.id, propertyId, [PropertyRole.OWNER]);
    if (!allowed) {
      this.logger.warn({ event: 'uploads.presign_denied', userId: user.id, propertyId });
      throw new ForbiddenException('Insufficient property role');
    }
  }

  private readBody(request: Readable, maxBytes: number): Promise<Buffer> {
    return new Promise<Buffer>((resolvePromise, rejectPromise) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        request.removeListener('data', onData);
        request.resume(); // drain the rest so the socket can be reused/closed
        rejectPromise(error);
      };
      const onData = (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) {
          fail(new PayloadTooLargeException('File is larger than allowed for this upload link.'));
          return;
        }
        chunks.push(chunk);
      };
      request.on('data', onData);
      request.on('end', () => {
        if (settled) return;
        settled = true;
        resolvePromise(Buffer.concat(chunks));
      });
      request.on('error', (error: Error) => fail(error));
      request.on('aborted', () => fail(new BadRequestException('Upload was interrupted.')));
    });
  }
}
