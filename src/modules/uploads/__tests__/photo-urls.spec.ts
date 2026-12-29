import { lastValueFrom, of } from 'rxjs';
import { StorageService } from '../storage.service';
import { PhotoUrlInterceptor } from '../photo-url.interceptor';

const P = '6d27c507-8aca-4be8-9a8a-7d1aa1bb9d68';
const F = 'c0bbed4a-f3da-4812-8b94-6f86e71b2448.png';

function storage(extra: Record<string, string> = {}) {
  const values: Record<string, string> = {
    S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com/ezyhotels-staging',
    S3_BUCKET: 'ezyhotels-staging',
    S3_ACCESS_KEY_ID: 'k',
    S3_SECRET_ACCESS_KEY: 's',
    API_PUBLIC_URL: 'https://api.example.test',
    ...extra,
  };
  return new StorageService({
    get: (k: string, fallback?: unknown) => values[k] ?? fallback,
    getOrThrow: (k: string) => values[k],
  } as never);
}

describe('hotel photo links', () => {
  it('a private bucket serves new photos through the API', () => {
    expect(storage().photoUrl(`properties/${P}/photo/${F}`)).toBe(`https://api.example.test/media/photos/${P}/${F}`);
    expect(storage({ S3_PUBLIC_BASE_URL: 'https://cdn.example.test' }).photoUrl(`properties/${P}/photo/${F}`)).toBe(
      `https://cdn.example.test/properties/${P}/photo/${F}`,
    );
  });

  it('rewrites only old private-bucket photo links', () => {
    const s = storage();
    expect(s.servedPhotoUrl(`https://acct.r2.cloudflarestorage.com/properties/${P}/photo/${F}`)).toBe(
      `https://api.example.test/media/photos/${P}/${F}`,
    );
    expect(s.servedPhotoUrl(`https://acct.r2.cloudflarestorage.com/ezyhotels-staging/properties/${P}/photo/${F}`)).toBe(
      `https://api.example.test/media/photos/${P}/${F}`,
    );
    // Documents, other hosts and odd paths stay as they are.
    expect(s.servedPhotoUrl(`https://acct.r2.cloudflarestorage.com/properties/${P}/document/${F}`)).toBeNull();
    expect(s.servedPhotoUrl(`https://picsum.photos/seed/x/1200/800.jpg`)).toBeNull();
    expect(s.servedPhotoUrl(`https://evil.example/properties/${P}/photo/${F}`)).toBeNull();
    expect(s.servedPhotoUrl('not a url')).toBeNull();
    // A presigned upload link must reach storage untouched.
    expect(s.servedPhotoUrl(`https://acct.r2.cloudflarestorage.com/ezyhotels-staging/properties/${P}/photo/${F}?X-Amz-Signature=abc`)).toBeNull();
    expect(storage({ S3_PUBLIC_BASE_URL: 'https://cdn.example.test' }).servedPhotoUrl(
      `https://acct.r2.cloudflarestorage.com/properties/${P}/photo/${F}`,
    )).toBeNull();
  });

  it('an R2 S3-API address in S3_PUBLIC_BASE_URL is not public: photos are still served by the API', () => {
    const s = storage({ S3_PUBLIC_BASE_URL: 'https://acct.r2.cloudflarestorage.com' });
    expect(s.photoUrl(`properties/${P}/photo/${F}`)).toBe(`https://api.example.test/media/photos/${P}/${F}`);
    expect(s.servedPhotoUrl(`https://acct.r2.cloudflarestorage.com/properties/${P}/photo/${F}`)).toBe(
      `https://api.example.test/media/photos/${P}/${F}`,
    );
    // Any R2 S3-API host, even another account's address than S3_ENDPOINT's.
    expect(storage({ S3_ENDPOINT: 'https://minio.example.test/b' }).servedPhotoUrl(
      `https://other.r2.cloudflarestorage.com/properties/${P}/photo/${F}`,
    )).toBe(`https://api.example.test/media/photos/${P}/${F}`);
  });

  it('the response interceptor swaps old links anywhere in a JSON body', async () => {
    const interceptor = new PhotoUrlInterceptor(storage());
    const old = `https://acct.r2.cloudflarestorage.com/properties/${P}/photo/${F}`;
    const body = { items: [{ primaryImageUrl: old, name: 'Krishna Hotel', photos: [{ url: old }], when: new Date(0) }], total: 1 };
    const out = (await lastValueFrom(interceptor.intercept({} as never, { handle: () => of(body) }))) as typeof body;
    expect(out.items[0].primaryImageUrl).toBe(`https://api.example.test/media/photos/${P}/${F}`);
    expect(out.items[0].photos[0].url).toBe(`https://api.example.test/media/photos/${P}/${F}`);
    expect(out.items[0].when).toBeInstanceOf(Date);
    const presign = { uploadUrl: `${old}?X-Amz-Signature=abc`, url: `https://api.example.test/media/photos/${P}/${F}` };
    expect(await lastValueFrom(interceptor.intercept({} as never, { handle: () => of(presign) }))).toBe(presign);
    const untouched = { a: 'https://picsum.photos/x.jpg', n: 3 };
    expect(await lastValueFrom(interceptor.intercept({} as never, { handle: () => of(untouched) }))).toBe(untouched);
  });

  it('the public photo route reads only photo keys', async () => {
    await expect(storage().openPhoto(P, '../document/x.pdf')).rejects.toThrow();
    await expect(storage().openPhoto('not-a-uuid', F)).rejects.toThrow();
  });
});
