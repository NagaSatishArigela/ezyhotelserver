/**
 * Pure helpers for the upload pipeline: signed upload tokens, file-type
 * sniffing and safe storage paths. No Nest/Prisma imports so they can be unit
 * tested in isolation (and run with `node --experimental-strip-types`).
 */
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { resolve, sep } from 'path';

export type UploadKind = 'photo' | 'document';

export const UPLOAD_KINDS: readonly UploadKind[] = ['photo', 'document'];

const MB = 1024 * 1024;

/** Allowed content types per kind (value = stored file extension) and size caps. */
export const UPLOAD_RULES: Record<
  UploadKind,
  { maxBytes: number; types: Readonly<Record<string, string>> }
> = {
  photo: {
    maxBytes: 5 * MB,
    types: { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' },
  },
  document: {
    maxBytes: 10 * MB,
    types: { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' },
  },
};

/** Upload links are valid for 10 minutes. */
export const UPLOAD_TOKEN_TTL_MS = 10 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY_RE =
  /^(photos|documents)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|pdf)$/;
const DOCUMENT_FILE_RE = /^[0-9a-f-]{36}\.(pdf|jpg|png)$/;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/** Extension for an allowed content type of the kind, or null when not allowed. */
export function extensionFor(kind: UploadKind, contentType: string): string | null {
  const rules = UPLOAD_RULES[kind];
  if (!rules) return null;
  return Object.prototype.hasOwnProperty.call(rules.types, contentType)
    ? rules.types[contentType]
    : null;
}

/**
 * Storage key for a new upload. The client's file name is never used: the key
 * is built only from the kind, the property id and a server-generated UUID.
 */
export function buildUploadKey(
  kind: UploadKind,
  propertyId: string,
  fileUuid: string,
  contentType: string,
): string {
  const pid = propertyId.toLowerCase();
  const fid = fileUuid.toLowerCase();
  if (!isUuid(pid) || !isUuid(fid)) {
    throw new Error('Invalid id for upload key');
  }
  const ext = extensionFor(kind, contentType);
  if (!ext) {
    throw new Error('Content type not allowed for this upload kind');
  }
  return `${kind}s/${pid}/${fid}.${ext}`;
}

export function isValidUploadKey(key: string): boolean {
  return KEY_RE.test(key);
}

/** File-name check for the authenticated document route. */
export function isValidDocumentFileName(file: string): boolean {
  return DOCUMENT_FILE_RE.test(file);
}

export interface UploadTokenPayload {
  key: string;
  contentType: string;
  maxSize: number;
  /** Expiry, epoch milliseconds. */
  exp: number;
}

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function signature(encodedPayload: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(`upload-v1.${encodedPayload}`).digest();
}

export function signUploadToken(payload: UploadTokenPayload, secret: string): string {
  if (!secret) throw new Error('Upload signing secret is required');
  const encoded = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  return `${encoded}.${b64url(signature(encoded, secret))}`;
}

export type VerifyTokenResult =
  | { ok: true; payload: UploadTokenPayload }
  | { ok: false; reason: 'malformed' | 'bad_signature' | 'expired' };

export function verifyUploadToken(
  token: string,
  secret: string,
  nowMs: number = Date.now(),
): VerifyTokenResult {
  if (typeof token !== 'string' || token.length > 2048) {
    return { ok: false, reason: 'malformed' };
  }
  const parts = token.split('.');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1])) {
    return { ok: false, reason: 'malformed' };
  }
  const [encoded, sig] = parts;
  const expected = signature(encoded, secret);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: 'bad_signature' };
  }
  let payload: UploadTokenPayload;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as UploadTokenPayload;
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (
    !payload ||
    typeof payload.key !== 'string' ||
    typeof payload.contentType !== 'string' ||
    typeof payload.maxSize !== 'number' ||
    typeof payload.exp !== 'number' ||
    !isValidUploadKey(payload.key)
  ) {
    return { ok: false, reason: 'malformed' };
  }
  if (payload.exp <= nowMs) {
    return { ok: false, reason: 'expired' };
  }
  return { ok: true, payload };
}

/** Stable id for single-use tracking (hash of the signature part). */
export function uploadTokenId(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Detect the real file type from its first bytes. */
export function sniffContentType(buf: Buffer): string | null {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buf.toString('ascii', 0, 4) === '%PDF') return 'application/pdf';
  return null;
}

export function contentMatchesType(buf: Buffer, contentType: string): boolean {
  const sniffed = sniffContentType(buf);
  return sniffed !== null && sniffed === contentType;
}

/**
 * Absolute path for a storage key under root. Throws for any key that is not
 * exactly `<kind>s/<uuid>/<uuid>.<ext>` or that would land outside root.
 */
export function resolveStoragePath(rootDir: string, key: string): string {
  if (!isValidUploadKey(key)) {
    throw new Error('Invalid storage key');
  }
  const root = resolve(rootDir);
  const full = resolve(root, key);
  if (!full.startsWith(root + sep)) {
    throw new Error('Storage key escapes the upload root');
  }
  return full;
}

/** Normalise the content-type header (drop parameters, lower-case). */
export function normaliseContentType(header: string | undefined | null): string {
  if (!header) return '';
  return header.split(';')[0].trim().toLowerCase();
}
