/**
 * 웹 지도 바닥 한 장 = 항공사진 + 바닥 그림(재질 · 실측 도로) + 계절 숲 색.
 * 전에는 화면이 세 장을 따로 받아 겹쳤다: 요청도, 푸는 일도, 그리는 일도 세 배였다.
 * 이 파일은 별도 일꾼(worker thread)에서도, 그냥 불러서도 돈다.
 */
import jpeg from 'jpeg-js';
import { parentPort } from 'node:worker_threads';
import { decodePng } from './dem';

/** 그림의 한 네모(x·y·w, 0~1)를 결과의 한 네모(tx·ty·tw, 0~1)에 편다 */
export interface Piece { body: Uint8Array; x: number; y: number; w: number; tx: number; ty: number; tw: number }
export interface ComposeJob { size: number; photos: Piece[]; paint: Uint8Array | null; forest: Piece | null }

interface Pixels { width: number; height: number; rgba: Uint8Array }
const open = (body: Uint8Array): Pixels => {
  if (body[0] === 0x89) return decodePng(body);
  const d = jpeg.decode(body, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 256 });
  return { width: d.width, height: d.height, rgba: d.data };
};

/** 부드럽게 늘려 덧칠한다. 투명한 화소의 색이 가장자리에 번지지 않게 투명도를 곱해 섞는다 */
function draw(out: Uint8Array, size: number, p: Piece): void {
  const src = open(p.body);
  const { width: W, height: H, rgba } = src;
  const x0 = Math.round(p.tx * size), y0 = Math.round(p.ty * size), n = Math.round(p.tw * size);
  for (let j = 0; j < n; j += 1) {
    const sy = Math.max(0, Math.min(H - 1, (p.y + ((j + 0.5) / n) * p.w) * H - 0.5));
    const ya = Math.floor(sy), yb = Math.min(H - 1, ya + 1), fy = sy - ya;
    for (let i = 0; i < n; i += 1) {
      const sx = Math.max(0, Math.min(W - 1, (p.x + ((i + 0.5) / n) * p.w) * W - 0.5));
      const xa = Math.floor(sx), xb = Math.min(W - 1, xa + 1), fx = sx - xa;
      const o = ((y0 + j) * size + x0 + i) * 4;
      let r = 0, g = 0, b = 0, a = 0;
      for (let k = 0; k < 4; k += 1) {
        const w = (k & 1 ? fx : 1 - fx) * (k & 2 ? fy : 1 - fy);
        if (!w) continue;
        const s = ((k & 2 ? yb : ya) * W + (k & 1 ? xb : xa)) * 4;
        const wa = w * rgba[s + 3];
        r += rgba[s] * wa; g += rgba[s + 1] * wa; b += rgba[s + 2] * wa; a += wa;
      }
      if (!a) continue;
      const keep = 1 - a / 255;
      out[o] = r / 255 + out[o] * keep;
      out[o + 1] = g / 255 + out[o + 1] * keep;
      out[o + 2] = b / 255 + out[o + 2] * keep;
    }
  }
}

export function compose(job: ComposeJob): Uint8Array {
  const { size } = job;
  const out = new Uint8Array(size * size * 4);
  // 사진이 없는 곳(바다 밖 등)의 바탕: 화면의 땅 바탕색과 같다
  for (let i = 0; i < out.length; i += 4) { out[i] = 0x2b; out[i + 1] = 0x3a; out[i + 2] = 0x34; out[i + 3] = 255; }
  for (const p of job.photos) draw(out, size, p);
  if (job.paint) draw(out, size, { body: job.paint, x: 0, y: 0, w: 1, tx: 0, ty: 0, tw: 1 });
  if (job.forest) draw(out, size, job.forest);
  const made = jpeg.encode({ width: size, height: size, data: out }, 86).data;
  return new Uint8Array(made.buffer, made.byteOffset, made.byteLength);
}

parentPort?.on('message', ({ id, job }: { id: number; job: ComposeJob }) => {
  try { parentPort?.postMessage({ id, body: compose(job) }); } catch (err) { parentPort?.postMessage({ id, error: err instanceof Error ? err.message : String(err) }); }
});
