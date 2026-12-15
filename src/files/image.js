import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';

export const MAX_PREVIEW_BYTES = 8 * 1024 * 1024;

// Send only recognized raster formats through stdin. Never hand ImageMagick
// a Host path (or an untrusted filename as a command-line option).
function toPng(data, format, signal) {
  if (format === 'PNG') return Promise.resolve(data);
  if (!['JPEG', 'WEBP', 'GIF', 'BMP', 'TIFF'].includes(format)) throw new Error('不支持的图片格式');
  return new Promise((resolve, reject) => {
    const args = ['-limit', 'memory', '64MiB', '-limit', 'map', '64MiB', '-limit', 'disk', '0',
      `${format}:-[0]`, '-thumbnail', '1280x960>', 'png:-'];
    const child = execFile('magick', args, { signal, timeout: 5000, maxBuffer: MAX_PREVIEW_BYTES, encoding: 'buffer' },
      (error, png) => {
        if (error || !png?.length) reject(new Error('无法转换图片，请检查 ImageMagick'));
        else resolve(png);
      });
    child.stdin.on('error', reject); // early exit / EPIPE
    child.stdin.end(data);
  });
}

/** Content-keyed cache local to a picker, bounded by both count and bytes. */
export class ImageCache {
  #cache = new Map();
  #size = 0;
  async get(data, dims, signal, convert = toPng) {
    if (!dims?.width || !dims.height || dims.width * dims.height > 64_000_000) throw new Error('图片尺寸无效或过大');
    const key = createHash('sha256').update(data).digest('hex');
    const cached = this.#cache.get(key);
    if (cached) return cached;
    const png = await convert(data, dims.format, signal);
    signal?.throwIfAborted();
    const entry = { key, base64: png.toString('base64') };
    if (this.#cache.has(key)) return this.#cache.get(key);
    this.#size += entry.base64.length;
    this.#cache.set(key, entry);
    while (this.#cache.size > 8 || this.#size > 16 * 1024 * 1024) {
      const first = this.#cache.keys().next().value;
      this.#size -= this.#cache.get(first).base64.length;
      this.#cache.delete(first);
    }
    return entry;
  }
}
