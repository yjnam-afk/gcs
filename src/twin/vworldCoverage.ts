/**
 * 브이월드 3차원 입체모형이 이미 있는 건물 자리 (타일 경계 상자 목록).
 * 사내 자료로 세우는 건물은 이 자리를 피해서 빈 곳만 채운다 → 겹치지 않는다.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const CACHE_DIR = join(process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data', 'cache', 'vworld3d');
const BASE = 'https://cdn.vworld.kr/TDServer/services/map4/';
const RAD = Math.PI / 180;

type Box = [number, number, number, number]; // west, south, east, north (도)
/** whole: 더 나뉘지 않는 마지막 조각 (가장 고운 모형) */
interface Found { box: Box; whole: boolean }

interface Tile {
  boundingVolume?: { region?: number[] };
  geometricError?: number;
  content?: { uri?: string; url?: string } | null;
  children?: Tile[];
}

async function getJson(url: string): Promise<{ root: Tile } | null> {
  // 화면이 이미 받아 둔 목록이 있으면 디스크에서 읽는다 (서버가 중계하며 저장한 것과 같은 파일)
  const saved = await readFile(join(CACHE_DIR, url.slice(BASE.length).replace(/[^A-Za-z0-9.]+/g, '_')), 'utf8').catch(() => null);
  if (saved) {
    try { return JSON.parse(saved.replace(/^\uFEFF/, '')) as { root: Tile }; } catch { /* 깨진 파일: 아래에서 새로 받는다 */ }
  }
  const r = await fetch(url.replace(/\$/g, '%24'), { signal: AbortSignal.timeout(30_000) });
  if (r.status === 404) return null; // 원본에 없는 목록
  if (!r.ok) throw new Error(`건물 목록 응답 ${r.status}`);
  return JSON.parse((await r.text()).replace(/^\uFEFF/, '')) as { root: Tile };
}

const hits = (region: number[] | undefined, q: Box): boolean =>
  !region || (region[2] / RAD >= q[0] && region[0] / RAD <= q[2] && region[3] / RAD >= q[1] && region[1] / RAD <= q[3]);

async function collect(url: string, q: Box, out: Found[], depth: number): Promise<void> {
  const doc = await getJson(url);
  if (!doc) return;
  const base = url.slice(0, url.lastIndexOf('/') + 1);
  const nested: string[] = [];
  const walk = (t: Tile): void => {
    const region = t.boundingVolume?.region;
    if (!hits(region, q)) return;
    const uri = t.content?.uri ?? t.content?.url;
    if (uri) {
      if (uri.endsWith('.json')) nested.push(base + uri);
      else if (region) out.push({ box: [region[0] / RAD, region[1] / RAD, region[2] / RAD, region[3] / RAD], whole: !t.children?.length && !t.geometricError });
    }
    for (const c of t.children ?? []) walk(c);
  };
  walk(doc.root);
  if (depth < 6) await Promise.all(nested.map((n) => collect(n, q, out, depth + 1)));
}

export interface Coverage {
  /** 건물 하나짜리 작은 상자: 중심이 이 안에 들면 이미 있는 건물이다 */
  small: Box[];
  /** 200 m 가 넘는 상자: 큰 건물 하나(타임스퀘어·코엑스)일 수도, 여러 건물 묶음·긴 교량일 수도 있다 → 외곽이 맞을 때만 같은 건물로 본다 */
  large: Box[];
}

const overlap = (a: Box, b: Box): number => {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  const inter = w * h;
  return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter);
};

/** 이 건물(중심·외곽 상자)이 브이월드에 이미 있는지 */
export function covered(c: Coverage, lon: number, lat: number, bounds: Box): boolean {
  return c.small.some((b) => lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3]) || c.large.some((b) => overlap(b, bounds) > 0.5);
}

const cache = new Map<string, Promise<Coverage>>();

/** 이 범위(도) 안의 브이월드 건물 상자들. 목록을 다 받지 못하면 던진다 (같은 건물이 두 겹으로 서지 않게) */
export function vworldBoxes(q: Box): Promise<Coverage> {
  const key = q.map((v) => v.toFixed(4)).join(',');
  let hit = cache.get(key);
  if (!hit) {
    hit = (async () => {
      const out: Found[] = [];
      await collect(`${BASE}LoDALL.json`, q, out, 0);
      // 큰 묶음 상자는 빈 땅까지 가려 버린다 → 한 변 200 m 이하만 자리로 보고, 큰 것은 마지막 조각만 따로 둔다
      const isSmall = (b: Box): boolean => (b[2] - b[0]) * 88_000 < 200 && (b[3] - b[1]) * 111_000 < 200;
      return { small: out.filter((f) => isSmall(f.box)).map((f) => f.box), large: out.filter((f) => f.whole && !isSmall(f.box)).map((f) => f.box) };
    })();
    hit.catch(() => cache.delete(key));
    cache.set(key, hit);
    if (cache.size > 400) cache.delete(cache.keys().next().value as string);
  }
  return hit;
}
