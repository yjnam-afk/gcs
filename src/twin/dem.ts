/**
 * 서버(Node)에서 사내 DEM(Terrarium PNG) 읽기. 외부 라이브러리 없이 PNG 를 푼다.
 * 높이는 해발 높이를 그대로 쓴다 (웹 화면과 같은 기준: 지형·건물·나무가 모두 같은 기준이라 서로 맞는다).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { sampleTile, terrariumHeightM, tilePosition, tileUrl } from '../core/terrarium';

/**
 * 사내 서버에 한꺼번에 몰리지 않게: 동시 4개, 실패하면 3번까지 다시.
 * 서버가 죽어 있으면(연달아 실패) 30초 동안은 묻지 않고 바로 실패로 답한다:
 * 죽은 서버를 타일마다 기다리느라 화면이 느려지지 않게, 그리고 살아나려는 서버를 계속 두드리지 않게.
 */
let active = 0;
const waiting: Array<() => void> = [];
const down = new Map<string, { fails: number; until: number }>();
export async function politeFetch(url: string): Promise<Response> {
  const host = new URL(url).host;
  const state = down.get(host) ?? { fails: 0, until: 0 };
  down.set(host, state);
  if (Date.now() < state.until) throw new Error(`${host} 응답 없음 (잠시 뒤 다시 시도)`);
  if (active >= 4) await new Promise<void>((r) => waiting.push(r));
  active += 1;
  try {
    for (let attempt = 0; ; attempt += 1) {
      if (Date.now() < state.until) throw new Error(`${host} 응답 없음 (잠시 뒤 다시 시도)`);
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
        if (res.status >= 500) throw new Error(`응답 ${res.status}`);
        state.fails = 0;
        return res;
      } catch (err) {
        state.fails += 1;
        if (state.fails >= 4) {
          if (Date.now() >= state.until) console.warn(`[twin] ${host} 가 답하지 않아 30초 쉽니다:`, err instanceof Error ? err.message : err);
          state.until = Date.now() + 30_000;
        }
        if (attempt >= 3 || Date.now() < state.until) throw err;
        await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
      }
    }
  } finally {
    active -= 1;
    waiting.shift()?.();
  }
}

export const DEM_URL = (process.env.TWIN_DEM_URL ?? process.env.VITE_DEM_URL ?? 'http://10.0.120.204/basemap/terrain/{z}/{x}/{y}.png').trim();
export const DEM_MAX_ZOOM = Number(process.env.VITE_DEM_MAX_ZOOM ?? 16);
const DEM_MIN_ZOOM = 6;

export interface DemTile {
  size: number;
  heights: Float32Array;
}

/** 8비트 RGB/RGBA PNG → RGBA 바이트 */
export function decodePng(buf: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat: Uint8Array[] = [];
  while (pos < buf.length) {
    const len = view.getUint32(pos);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(pos + 8);
      height = view.getUint32(pos + 12);
      if (buf[pos + 16] !== 8) throw new Error('8비트 PNG 만 읽습니다');
      colorType = buf[pos + 17];
      if (buf[pos + 20] !== 0) throw new Error('인터레이스 PNG 는 읽지 않습니다');
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!channels) throw new Error(`PNG 색 형식 ${colorType} 은 읽지 않습니다`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i += 1) {
      const a = i >= channels ? cur[i - channels] : 0;
      const b = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      let v = line[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[i] = v & 255;
    }
    for (let x = 0; x < width; x += 1) {
      out.set([cur[x * channels], cur[x * channels + 1], cur[x * channels + 2], channels === 4 ? cur[x * channels + 3] : 255], (y * width + x) * 4);
    }
    prev.set(cur);
  }
  return { width, height, rgba: out };
}

const cache = new Map<string, Promise<DemTile | null>>();
const CACHE_LIMIT = 600;

/** 받은 DEM 원본을 디스크에 둔다: 사내 서버가 잠시 죽어도 한 번 본 곳은 그대로 나오고, 같은 타일을 다시 받지 않는다 */
const DEM_DIR = join(process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data', 'cache', 'dem');

async function demBytes(z: number, x: number, y: number): Promise<Uint8Array | null> {
  const file = join(DEM_DIR, `${z}_${x}_${y}.png`);
  try {
    const b = await readFile(file);
    return b.length ? new Uint8Array(b) : null; // 빈 파일 = 그 자리에 자료 없음
  } catch {
    /* 없음 → 받는다 */
  }
  const res = await politeFetch(tileUrl(DEM_URL, z, x, y));
  const none = res.status === 404 || res.status === 204;
  if (!none && !res.ok) throw new Error(`DEM 응답 ${res.status}`);
  const bytes = none ? new Uint8Array() : new Uint8Array(await res.arrayBuffer());
  await mkdir(DEM_DIR, { recursive: true }).then(() => writeFile(file, bytes)).catch(() => undefined);
  return bytes.length ? bytes : null;
}

/** DEM 타일. 그 자리에 자료가 없으면 null, 서버가 답하지 못하면 던진다 (없는 것과 못 받은 것을 섞지 않는다) */
export function demTileStrict(z: number, x: number, y: number): Promise<DemTile | null> {
  const key = `${z}/${x}/${y}`;
  let hit = cache.get(key);
  if (hit) return hit;
  hit = (async () => {
    const bytes = await demBytes(z, x, y);
    if (!bytes) return null;
    const png = decodePng(bytes);
    const heights = new Float32Array(png.width * png.height);
    for (let i = 0; i < heights.length; i += 1) heights[i] = terrariumHeightM(png.rgba[i * 4], png.rgba[i * 4 + 1], png.rgba[i * 4 + 2]);
    return { size: png.width, heights };
  })();
  hit.catch(() => { if (cache.get(key) === hit) cache.delete(key); });
  cache.set(key, hit);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
  return hit;
}

/** DEM 타일. 못 받았으면 알리고 null (높이 한 점을 묻는 쪽처럼, 없어도 이어 가야 하는 곳에서 쓴다) */
export function demTile(z: number, x: number, y: number): Promise<DemTile | null> {
  return demTileStrict(z, x, y).catch((err: unknown) => {
    console.warn('[twin] DEM 타일을 받지 못함:', `${z}/${x}/${y}`, err instanceof Error ? err.message : err);
    return null;
  });
}

/** 한 지점의 지면 높이 (m). 자세한 단계부터 내려가며 있는 타일을 쓴다. 자료가 없으면 0 */
export async function heightAt(lonDeg: number, latDeg: number, zoom = DEM_MAX_ZOOM): Promise<number> {
  for (let z = Math.min(zoom, DEM_MAX_ZOOM); z >= DEM_MIN_ZOOM; z -= 1) {
    const p = tilePosition(lonDeg, latDeg, z);
    const tx = Math.floor(p.x);
    const ty = Math.floor(p.y);
    const tile = await demTile(z, tx, ty);
    if (tile) return sampleTile(tile.heights, tile.size, p.x - tx, p.y - ty);
  }
  return 0;
}

export async function heightsAt(points: ReadonlyArray<{ lonDeg: number; latDeg: number }>, zoom = DEM_MAX_ZOOM): Promise<number[]> {
  return Promise.all(points.map((p) => heightAt(p.lonDeg, p.latDeg, zoom)));
}
