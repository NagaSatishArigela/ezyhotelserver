import { CallHandler, ExecutionContext, Injectable, NestInterceptor, StreamableFile } from '@nestjs/common';
import { Observable, map } from 'rxjs';
import { StorageService } from './storage.service';

/**
 * Photo links saved before photos were served by the API point at the
 * private bucket and don't open. This swaps any such link in a JSON response
 * for its /media/photos link, so old hotels show their photos with no data
 * change. Does nothing when S3_PUBLIC_BASE_URL is set.
 */
@Injectable()
export class PhotoUrlInterceptor implements NestInterceptor {
  constructor(private readonly storage: StorageService) {}

  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(map((body) => this.rewrite(body, 0)));
  }

  private rewrite(value: unknown, depth: number): unknown {
    if (depth > 12 || value === null || value === undefined) return value;
    if (typeof value === 'string') return value.startsWith('http') ? (this.storage.servedPhotoUrl(value) ?? value) : value;
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((item) => {
        const next = this.rewrite(item, depth + 1);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? out : value;
    }
    if (typeof value === 'object') {
      if (value instanceof StreamableFile || value instanceof Date || Buffer.isBuffer(value)) return value;
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) return value;
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const next = this.rewrite(v, depth + 1);
        if (next !== v) changed = true;
        out[k] = next;
      }
      return changed ? out : value;
    }
    return value;
  }
}
