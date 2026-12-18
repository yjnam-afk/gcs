/**
 * 운용 구역의 실사 건물 목록을 미리 합쳐 둔다 (브이월드 3차원 입체모형).
 * 원본 목록은 수백 개 파일에 나뉘어 있고 한 구역(반경 8 km)에 조각이 10만 개가 넘는다. 화면을 열 때마다 이것을 다 읽고 푸느라 늦게 떴다.
 *  - 거친 단계(0·1)만 한 파일로 합친다. 고운 단계는 작은 묶음으로 떼어 두고 가까이 갈 때만 읽게 한다
 *  - 구역 밖은 원본 목록을 그대로 가리킨다 → 어디로 옮겨 가도 이어진다
 *  - 화면에는 저장된 것을 바로 주고, 원본이 바뀌었는지는 뒤에서 확인한다. 바뀐 목록의 조각만 주소(?v=)가 달라져 그것만 새로 받는다
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { saveLater } from './cacheFile';

const DATA_DIR = process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data';
const SRC_DIR = join(DATA_DIR, 'cache', 'vworld3d');
const OUT_DIR = join(DATA_DIR, 'cache', 'area2');
/**
 * 먼 건물이 보이게: 가장 거친 건물 조각(B_0, 오차 30~40)을 감싸는 빈 묶음들의 오차를 이만큼 키운다.
 * 원본 값(84~)으로는 약 2.7 km 밖의 묶음이 펼쳐지지 않아, 화면 위쪽(먼 곳)에 건물이 하나도 없었다.
 * B_0 조각은 한 장 평균 8 KB 라 멀리까지 펼쳐도 가볍다. B_0 → 고운 단계로 넘어가는 거리는 그대로다
 */
const FAR_K = 4;
const FAR_FROM = 60;
const CDN = 'https://cdn.vworld.kr/TDServer/services/map4/';
const ROOT = 'LoDALL.json';
const CELL = 0.02;
const RADIUS_M = 8000;
/** 이 안쪽은 고운 단계까지 한 파일에 넣는다 (첫 화면에서 바로 쓴다) */
const FULL_M = 1500;
/** 원본이 바뀌었는지 다시 확인하는 간격 */
const CHECK_MS = 60 * 60_000;
const RAD = Math.PI / 180;

export interface Tile {
  boundingVolume: { region?: number[]; [k: string]: unknown };
  geometricError: number;
  refine?: string;
  content?: { uri?: string; url?: string } | null;
  children?: Tile[];
  transform?: number[];
  viewerRequestVolume?: unknown;
}
interface Pack { rev: string; checkedAt: number; main: string; subs: Record<string, string>; sources: Record<string, string> }

const fileOf = (rel: string): string => join(SRC_DIR, rel.replace(/[^A-Za-z0-9.]+/g, '_'));
const hashOf = (text: string): string => createHash('sha1').update(text).digest('hex').slice(0, 8);
const strip = (text: string): string => text.replace(/^\uFEFF/, '');

/**
 * 브이월드 건물 서버에서 받기. 그 서버가 점검 중이면 답이 아예 오지 않아 요청마다 30초씩 매달렸고,
 * 브라우저는 한 서버에 6개까지만 동시에 청하므로 매달린 건물 요청이 바닥·지형 요청까지 막았다.
 * → 8초만 기다리고, 연달아 4번 실패하면 30초 동안은 청하지 않고 바로 실패로 답한다 (30초마다 한 번 다시 살핀다)
 */
let cdnFails = 0;
let cdnDownUntil = 0;
export async function cdnFetch(url: string): Promise<Response> {
  if (Date.now() < cdnDownUntil) throw new Error('브이월드 건물 서버가 답하지 않음 (점검 중)');
  try {
    const r = await fetch(url, { headers: { Referer: 'https://map.vworld.kr/' }, signal: AbortSignal.timeout(cdnFails ? 8000 : 30_000), redirect: 'manual' });
    if (r.status >= 300 && r.status < 400) throw new Error('브이월드 건물 서버가 점검 중');
    cdnFails = 0;
    return r;
  } catch (err) {
    cdnFails += 1;
    if (cdnFails >= 4) { cdnFails = 3; cdnDownUntil = Date.now() + 30_000; }
    throw err;
  }
}

async function download(rel: string): Promise<string | null> {
  const r = await cdnFetch(CDN + rel.replace(/\$/g, '%24')).catch(() => null);
  if (!r?.ok) return null;
  const text = strip(await r.text());
  try { JSON.parse(text); } catch { return null; }
  return text;
}

async function save(rel: string, text: string): Promise<void> {
  await mkdir(SRC_DIR, { recursive: true });
  const file = fileOf(rel);
  await writeFile(`${file}.tmp`, text);
  await rename(`${file}.tmp`, file);
}

async function source(rel: string): Promise<string | null> {
  const saved = await readFile(fileOf(rel), 'utf8').catch(() => null);
  if (saved) return strip(saved);
  const text = await download(rel);
  if (text) await save(rel, text).catch(() => undefined);
  return text;
}

/** 풀어 둔 목록 (같은 목록을 칸마다 다시 풀지 않게) */
const lists = new Map<string, Promise<{ root: Tile } | null>>();
export function cityList(rel: string): Promise<{ root: Tile } | null> {
  let job = lists.get(rel);
  if (!job) {
    job = source(rel).then((text) => (text ? JSON.parse(text) as { root: Tile } : null)).catch(() => null);
    void job.then((doc) => { if (!doc) lists.delete(rel); });
    lists.set(rel, job);
    if (lists.size > 200) lists.delete(lists.keys().next().value as string);
  }
  return job;
}

/** 건물 조각 하나. 받은 것은 화면이 쓰는 것과 같은 자리에 둔다 */
export async function cityTile(rel: string): Promise<Buffer> {
  const file = fileOf(rel);
  const had = await readFile(file).catch(() => null);
  if (had?.length) return had;
  const r = await cdnFetch(CDN + rel.replace(/\$/g, '%24'));
  const body = Buffer.from(await r.arrayBuffer());
  if (!r.ok || !body.length) throw new Error(`건물 조각 응답 ${r.status}`);
  saveLater(file, body);
  return body;
}

async function build(lon: number, lat: number): Promise<Pack> {
  const kx = 111_320 * Math.cos(lat * RAD), ky = 110_940;
  const distance = (t: Tile): number => {
    const r = t.boundingVolume?.region;
    if (!r) return 0;
    const x = Math.max(r[0] / RAD, Math.min(lon, r[2] / RAD)), y = Math.max(r[1] / RAD, Math.min(lat, r[3] / RAD));
    return Math.hypot((x - lon) * kx, (y - lat) * ky);
  };
  const sources: Record<string, string> = {};
  const subs: Record<string, string> = {};
  const slim = (t: Tile): Tile => {
    const r = t.boundingVolume?.region;
    const out: Tile = { boundingVolume: r ? { region: r.map((v, i) => (i < 4 ? Number(v.toFixed(9)) : Number(v.toFixed(1)))) } : t.boundingVolume, geometricError: t.geometricError >= FAR_FROM ? t.geometricError * FAR_K : t.geometricError };
    if (t.refine) out.refine = t.refine;
    if (t.transform) out.transform = t.transform;
    if (t.viewerRequestVolume) out.viewerRequestVolume = t.viewerRequestVolume;
    return out;
  };
  const level = async (t: Tile, base: string, ver: string, depth: number): Promise<Tile> => {
    const out = slim(t);
    const uri = t.content?.uri ?? t.content?.url;
    const far = distance(t);
    const kids = t.children ?? [];
    if (uri?.endsWith('.json')) {
      const rel = base + uri;
      const text = far <= RADIUS_M && depth < 12 ? await source(rel) : null;
      if (!text) { out.content = { uri: `/twin/vworld3d/${rel}` }; return out; } // 구역 밖(또는 못 받음): 원본 목록을 그대로 가리킨다
      const ver2 = hashOf(text);
      sources[rel] = ver2;
      const doc = JSON.parse(text) as { root: Tile };
      out.children = [await level(doc.root, rel.slice(0, rel.lastIndexOf('/') + 1), ver2, depth + 1)];
      for (const k of kids) out.children.push(await level(k, base, ver, depth));
      return out;
    }
    if (uri) out.content = { uri: `/twin/vworld3d/${base}${uri}?v=${ver}` };
    if (!kids.length) return out;
    const children: Tile[] = [];
    for (const k of kids) children.push(await level(k, base, ver, depth));
    const lod = Number(/(?:^|\/)B_(\d+)_/.exec(uri ?? '')?.[1] ?? -1);
    if (lod >= 1 && far > FULL_M) {
      // 고운 단계는 떼어 둔다. 감싸는 조각의 오차·범위는 부모와 같게: 부모가 펼쳐질 때 바로 이어 펼쳐진다
      const id = `${base}${uri}`.replace(/[^A-Za-z0-9]+/g, '_');
      const bv = out.boundingVolume, ge = out.geometricError, refine = out.refine ?? 'REPLACE';
      subs[id] = JSON.stringify({ asset: { version: '1.0' }, geometricError: ge, root: { boundingVolume: bv, geometricError: ge, refine, children } });
      out.children = [{ boundingVolume: bv, geometricError: ge, refine, content: { uri: `/twin/vworld3d/area-sub/${areaKey(lon, lat)}/${id}.json?v=${ver}` } }];
    } else out.children = children;
    return out;
  };
  const text = await source(ROOT);
  if (!text) throw new Error('건물 목록 원본을 받지 못함');
  sources[ROOT] = hashOf(text);
  const doc = JSON.parse(text) as { geometricError: number; root: Tile };
  const root = await level(doc.root, '', sources[ROOT], 0);
  const main = JSON.stringify({ asset: { version: '1.0' }, geometricError: doc.geometricError, root });
  return { rev: hashOf(main), checkedAt: Date.now(), main, subs, sources };
}

const snap = (v: number): number => Number((Math.round(v / CELL) * CELL).toFixed(2));
export const areaKey = (lon: number, lat: number): string => `${snap(lon).toFixed(2)}_${snap(lat).toFixed(2)}`;

const packs = new Map<string, Pack>();
const building = new Map<string, Promise<Pack | null>>();
const checking = new Set<string>();

async function store(key: string, pack: Pack): Promise<void> {
  await mkdir(OUT_DIR, { recursive: true });
  const file = join(OUT_DIR, `${key}.json`);
  await writeFile(`${file}.tmp`, JSON.stringify(pack));
  await rename(`${file}.tmp`, file);
}

function keep(key: string, pack: Pack): void {
  packs.delete(key);
  packs.set(key, pack);
  if (packs.size > 4) packs.delete(packs.keys().next().value as string);
}

async function load(key: string): Promise<Pack | null> {
  const hit = packs.get(key);
  if (hit) return hit;
  try {
    const pack = JSON.parse(await readFile(join(OUT_DIR, `${key}.json`), 'utf8')) as Pack;
    keep(key, pack);
    return pack;
  } catch {
    return null;
  }
}

/** 구역을 합쳐 둔다 (이미 있으면 그대로). 같은 구역을 동시에 두 번 만들지 않는다 */
export function bakeArea(lon: number, lat: number, force = false): Promise<Pack | null> {
  const key = areaKey(lon, lat);
  let job = building.get(key);
  if (!job) {
    job = (async () => {
      const had = force ? null : await load(key);
      if (had) return had;
      const t0 = Date.now();
      const pack = await build(snap(lon), snap(lat));
      keep(key, pack);
      await store(key, pack);
      console.info(`[twin] 건물 목록 합치기 ${key}: 원본 ${Object.keys(pack.sources).length}개 → 1개 (${(pack.main.length / 1048576).toFixed(1)} MB, ${Math.round((Date.now() - t0) / 100) / 10}초)`);
      return pack;
    })().catch((err: unknown) => {
      console.warn(`[twin] 건물 목록 합치기 실패 ${key}:`, err instanceof Error ? err.message : err);
      return null;
    }).finally(() => building.delete(key));
    building.set(key, job);
  }
  return job;
}

/** 원본이 바뀌었는지 뒤에서 확인한다. 바뀐 목록만 새로 저장하고, 그 목록이 가리키던 조각의 저장본을 지운 뒤 다시 합친다 */
async function check(key: string, lon: number, lat: number): Promise<void> {
  const pack = await load(key);
  if (!pack || checking.has(key) || Date.now() - pack.checkedAt < CHECK_MS) return;
  checking.add(key);
  try {
    const list = Object.entries(pack.sources);
    let changed = 0, failed = 0;
    const worker = async (): Promise<void> => {
      for (let next = list.pop(); next; next = list.pop()) {
        const [rel, old] = next;
        const text = await download(rel);
        if (!text) { failed += 1; continue; }
        if (hashOf(text) === old) continue;
        changed += 1;
        const base = rel.slice(0, rel.lastIndexOf('/') + 1);
        const drop: string[] = [];
        const walk = (t: Tile): void => {
          const uri = t.content?.uri ?? t.content?.url;
          if (uri && !uri.endsWith('.json')) drop.push(base + uri);
          for (const k of t.children ?? []) walk(k);
        };
        walk((JSON.parse(text) as { root: Tile }).root);
        for (const d of drop) await rm(fileOf(d), { force: true }).catch(() => undefined);
        await save(rel, text);
      }
    };
    await Promise.all([worker(), worker(), worker()]); // 한 번에 3개까지만 (원본 서버에 부담을 주지 않게)
    if (changed) {
      await bakeArea(lon, lat, true);
      console.info(`[twin] 건물 원본이 바뀌어 다시 합쳤습니다 ${key}: 목록 ${changed}개`);
    } else {
      pack.checkedAt = failed ? Date.now() - CHECK_MS + 10 * 60_000 : Date.now();
      await store(key, pack);
    }
  } finally {
    checking.delete(key);
  }
}

/** 화면이 쓰는 합친 목록. 아직 없으면 null 을 바로 돌려주고 뒤에서 만든다 (화면은 원본 목록으로 뜬다) */
export async function areaTileset(lon: number, lat: number): Promise<Pack | null> {
  const key = areaKey(lon, lat);
  const pack = await load(key);
  if (!pack) { void bakeArea(lon, lat); return null; }
  void check(key, lon, lat).catch(() => undefined);
  return pack;
}

export async function areaSub(key: string, id: string): Promise<string | null> {
  return (await load(key))?.subs[id] ?? null;
}
