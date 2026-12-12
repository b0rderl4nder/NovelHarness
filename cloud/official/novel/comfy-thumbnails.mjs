import { createHash } from 'node:crypto';
import { ILLUSTRATION_MAX_SIDE } from '../../worker/shared/illustrations.mjs';
import { webpSize } from '../../shared/comfy-render.mjs';

// Called only after the current book's asset has been read and authorised.
// Store no filenames or originals. Never let a gallery fan out into one decoder per tile.
const cache = new Map();
const pending = new Map();
const limit = 6 * 1024 * 1024;
let used = 0;
let tail = Promise.resolve();

export function thumbnail(bytes, size) {
  const side = size === 'chat' ? 640 : 320;
  if (Math.max(...webpSize(bytes)) <= side) return Promise.resolve(bytes);
  const key = side + '/' + createHash('sha256').update(bytes).digest('hex');
  if (cache.has(key)) {
    const value = cache.get(key);
    cache.delete(key);
    cache.set(key, value);
    return Promise.resolve(value);
  }
  if (pending.has(key)) return pending.get(key);
  if (pending.size >= 64) throw Object.assign(new Error('缩略图正在处理，请稍后再试。'), { status: 503 });
  const result = tail
    .then(async () => {
      const { default: sharp } = await import('sharp');
      const value = await sharp(bytes, { limitInputPixels: ILLUSTRATION_MAX_SIDE ** 2 })
        .resize(side, side, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 78, effort: 2 })
        .toBuffer();
      while (used + value.length > limit && cache.size) {
        const oldest = cache.keys().next().value;
        used -= cache.get(oldest).length;
        cache.delete(oldest);
      }
      cache.set(key, value);
      used += value.length;
      return value;
    })
    .finally(() => pending.delete(key));
  pending.set(key, result);
  tail = result.then(
    () => {},
    () => {},
  );
  return result;
}
