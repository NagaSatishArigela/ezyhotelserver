import { join } from 'path';
import {
  UPLOAD_RULES,
  buildUploadKey,
  contentMatchesType,
  extensionFor,
  isValidDocumentFileName,
  isValidUploadKey,
  normaliseContentType,
  resolveStoragePath,
  signUploadToken,
  sniffContentType,
  uploadTokenId,
  verifyUploadToken,
} from '../upload-security';

const PROPERTY = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const FILE = '9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d';
const SECRET = 'test-upload-secret-0123456789abcdef';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
const PDF = Buffer.from('%PDF-1.7\n%');
const HTML = Buffer.from('<html><script>alert(1)</script>');

describe('upload-security', () => {
  describe('allowed types', () => {
    it('allows jpeg/png/webp photos up to 5 MB and pdf/jpeg/png documents up to 10 MB', () => {
      expect(UPLOAD_RULES.photo.maxBytes).toBe(5 * 1024 * 1024);
      expect(UPLOAD_RULES.document.maxBytes).toBe(10 * 1024 * 1024);
      expect(extensionFor('photo', 'image/webp')).toBe('webp');
      expect(extensionFor('photo', 'application/pdf')).toBeNull();
      expect(extensionFor('document', 'application/pdf')).toBe('pdf');
      expect(extensionFor('document', 'image/webp')).toBeNull();
      expect(extensionFor('document', 'toString')).toBeNull();
    });

    it('normalises content-type headers', () => {
      expect(normaliseContentType('Image/JPEG; charset=binary')).toBe('image/jpeg');
      expect(normaliseContentType(undefined)).toBe('');
    });
  });

  describe('buildUploadKey', () => {
    it('builds the key from kind, property and a server uuid only', () => {
      expect(buildUploadKey('photo', PROPERTY, FILE, 'image/png')).toBe(`photos/${PROPERTY}/${FILE}.png`);
      expect(buildUploadKey('document', PROPERTY.toUpperCase(), FILE, 'application/pdf')).toBe(
        `documents/${PROPERTY}/${FILE}.pdf`,
      );
    });

    it('rejects non-uuid ids and disallowed types', () => {
      expect(() => buildUploadKey('photo', '../../etc', FILE, 'image/png')).toThrow();
      expect(() => buildUploadKey('photo', PROPERTY, 'x/../y', 'image/png')).toThrow();
      expect(() => buildUploadKey('photo', PROPERTY, FILE, 'text/html')).toThrow();
    });
  });

  describe('upload tokens', () => {
    const now = 1_800_000_000_000;
    const payload = {
      key: `photos/${PROPERTY}/${FILE}.jpg`,
      contentType: 'image/jpeg',
      maxSize: 1000,
      exp: now + 600_000,
    };

    it('round-trips a signed token', () => {
      const token = signUploadToken(payload, SECRET);
      const result = verifyUploadToken(token, SECRET, now);
      expect(result).toEqual({ ok: true, payload });
    });

    it('rejects a token signed with another secret', () => {
      const token = signUploadToken(payload, 'another-secret-another-secret-123');
      expect(verifyUploadToken(token, SECRET, now)).toEqual({ ok: false, reason: 'bad_signature' });
    });

    it('rejects a tampered payload', () => {
      const token = signUploadToken(payload, SECRET);
      const [, sig] = token.split('.');
      const forged = Buffer.from(JSON.stringify({ ...payload, maxSize: 999_999_999 })).toString('base64url');
      expect(verifyUploadToken(`${forged}.${sig}`, SECRET, now)).toEqual({ ok: false, reason: 'bad_signature' });
    });

    it('rejects an expired token', () => {
      const token = signUploadToken(payload, SECRET);
      expect(verifyUploadToken(token, SECRET, payload.exp)).toEqual({ ok: false, reason: 'expired' });
    });

    it('rejects malformed tokens and signed payloads with an unsafe key', () => {
      expect(verifyUploadToken('nope', SECRET, now)).toEqual({ ok: false, reason: 'malformed' });
      expect(verifyUploadToken('a.b.c', SECRET, now)).toEqual({ ok: false, reason: 'malformed' });
      expect(verifyUploadToken('ab$.cd', SECRET, now)).toEqual({ ok: false, reason: 'malformed' });
      const evil = signUploadToken({ ...payload, key: '../../../etc/passwd' }, SECRET);
      expect(verifyUploadToken(evil, SECRET, now)).toEqual({ ok: false, reason: 'malformed' });
    });

    it('gives each token a stable single-use id', () => {
      const token = signUploadToken(payload, SECRET);
      expect(uploadTokenId(token)).toBe(uploadTokenId(token));
      expect(uploadTokenId(token)).toMatch(/^[0-9a-f]{64}$/);
      expect(() => signUploadToken(payload, '')).toThrow();
    });
  });

  describe('sniffContentType', () => {
    it('detects jpeg, png, webp and pdf by magic bytes', () => {
      expect(sniffContentType(JPEG)).toBe('image/jpeg');
      expect(sniffContentType(PNG)).toBe('image/png');
      expect(sniffContentType(WEBP)).toBe('image/webp');
      expect(sniffContentType(PDF)).toBe('application/pdf');
      expect(sniffContentType(HTML)).toBeNull();
      expect(sniffContentType(Buffer.from([0xff]))).toBeNull();
    });

    it('rejects content that does not match the declared type', () => {
      expect(contentMatchesType(JPEG, 'image/jpeg')).toBe(true);
      expect(contentMatchesType(HTML, 'image/jpeg')).toBe(false);
      expect(contentMatchesType(PDF, 'image/png')).toBe(false);
      // RIFF container that is not WEBP (e.g. WAV/AVI)
      const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WAVE')]);
      expect(contentMatchesType(wav, 'image/webp')).toBe(false);
    });
  });

  describe('storage paths', () => {
    const root = join('/srv', 'app', 'uploads');

    it('resolves a valid key inside the root', () => {
      expect(resolveStoragePath(root, `photos/${PROPERTY}/${FILE}.jpg`)).toBe(
        join(root, 'photos', PROPERTY, `${FILE}.jpg`),
      );
    });

    it('refuses traversal, absolute and odd keys', () => {
      for (const key of [
        `photos/${PROPERTY}/../../secret.jpg`,
        `/etc/passwd`,
        `photos/${PROPERTY}/${FILE}.html`,
        `documents/${PROPERTY}/${FILE}.pdf/..`,
        `other/${PROPERTY}/${FILE}.jpg`,
        `photos\\${PROPERTY}\\${FILE}.jpg`,
        '',
      ]) {
        expect(() => resolveStoragePath(root, key)).toThrow();
        expect(isValidUploadKey(key)).toBe(false);
      }
    });

    it('accepts only uuid document file names', () => {
      expect(isValidDocumentFileName(`${FILE}.pdf`)).toBe(true);
      expect(isValidDocumentFileName(`${FILE}.webp`)).toBe(false);
      expect(isValidDocumentFileName('../x.pdf')).toBe(false);
      expect(isValidDocumentFileName(`${FILE}.pdf.html`)).toBe(false);
    });
  });
});
