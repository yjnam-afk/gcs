/**
 * 정밀도로지도를 화면이 가는 곳마다 알아서 받아 둔다 (전국을 손으로 받지 않아도 되게).
 *
 * 어떤 영역이 처음 요청되면: 지형 서버에 그 영역과 겹치는 원본 ZIP 을 묻고 → ZIP 의 목차만 읽어 구간(SEC…)을 알아내고
 * → 구간마다 작은 A1_NODE.shp 로 범위를 재 두고 → 영역과 겹치는 구간의 필요한 층(shp·dbf)만 Range 요청으로 받는다.
 * 원본 ZIP(수백 MB~수 GB)을 통째로 받지 않는다. 요청은 한 번에 하나씩, 사이를 띄워 보낸다 (지형 서버에 부담을 주지 않게).
 * 한 번 확인한 영역·목차·받은 구간은 TWIN_DATA_DIR/hdmap_auto.json 에 남겨 다시 묻지 않는다.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { tileBounds } from './geo';
import { reloadHdmap, utm52ToLonLat } from './hdmap';

const DATA_DIR = process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data';
const GATEWAY = (process.env.TWIN_GATEWAY_URL ?? 'http://10.0.120.204').replace(/\/$/, '');
const OFF = process.env.TWIN_HDMAP_AUTO === '0';
const STATE_FILE = join(DATA_DIR, 'hdmap_auto.json');
/** 바닥 그림과 지형·건물 조각의 저장 자리. 그리는 규칙이 바뀌면 번호를 올린다 */
export const PAINT_DIR = join(DATA_DIR, 'cache', 'paint13');
export const GLB_DIR = join(DATA_DIR, 'cache', 'v5');
const CELL = 0.04; // 한 번에 묻는 영역 (약 3.5 × 4.4 km)
const GAP_MS = 150;
const LAYERS = /\/(A1_NODE|A2_LINK|A3_DRIVEWAYSECTION|A4_SUBSIDIARYSECTION|B2_SURFACELINEMARK|B3_SURFACEMARK|C3_VEHICLEPROTECTIONSAFETY|C4_SPEEDBUMP)\.(shp|dbf)$/;
const CRS_DIR = 'HDMap_UTM52N_타원체고';

type Box = [number, number, number, number];
interface State {
  /** 확인을 마친 영역 (칸 이름 → 확인한 시각) */
  cells: Record<string, number>;
  /** 원본 ZIP 별 구간 범위 (null = 범위를 재지 못함) */
  archives: Record<string, { name: string; sections: Record<string, Box | null> }>;
}
interface Entry { name: string; method: number; csize: number; off: number }

let state: State | null = null;
function load(): State {
  if (!state) {
    try { state = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as State; } catch { state = { cells: {}, archives: {} }; }
    state.cells ??= {};
    state.archives ??= {};
  }
  return state;
}
const save = (): void => { try { writeFileSync(STATE_FILE, JSON.stringify(load())); } catch { /* 다음에 다시 쓴다 */ } };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function range(url: string, a: number, b: number): Promise<Buffer> {
  await sleep(GAP_MS);
  const r = await fetch(url, { headers: { Range: `bytes=${a}-${b}` }, signal: AbortSignal.timeout(60_000) });
  if (r.status !== 206) throw new Error(`Range 응답 ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

/** ZIP 목차 (이번 실행 동안만 기억) */
const directories = new Map<string, Entry[]>();
async function directory(url: string): Promise<Entry[]> {
  const hit = directories.get(url);
  if (hit) return hit;
  const head = await fetch(url, { headers: { Range: 'bytes=0-0' }, signal: AbortSignal.timeout(30_000) });
  const total = Number((head.headers.get('content-range') ?? '').split('/')[1]);
  await head.arrayBuffer();
  if (!(total > 0)) throw new Error('원본 크기를 알 수 없음');
  const tailFrom = Math.max(0, total - 70_000);
  const tail = await range(url, tailFrom, total - 1);
  const e = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (e < 0) throw new Error('ZIP 끝 표시가 없음');
  let cdSize = tail.readUInt32LE(e + 12);
  let cdOff = tail.readUInt32LE(e + 16);
  const loc = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x07]));
  if (loc >= 0) {
    const z64 = Number(tail.readBigUInt64LE(loc + 8));
    const rec = z64 >= tailFrom ? tail.subarray(z64 - tailFrom) : await range(url, z64, z64 + 60);
    cdSize = Number(rec.readBigUInt64LE(40));
    cdOff = Number(rec.readBigUInt64LE(48));
  }
  const cd = await range(url, cdOff, cdOff + cdSize - 1);
  const euckr = new TextDecoder('euc-kr');
  const utf = new TextDecoder('utf-8');
  const entries: Entry[] = [];
  let p = 0;
  while (p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50) {
    const flags = cd.readUInt16LE(p + 8);
    const method = cd.readUInt16LE(p + 10);
    let csize = cd.readUInt32LE(p + 20);
    let usize = cd.readUInt32LE(p + 24);
    const n = cd.readUInt16LE(p + 28);
    const x = cd.readUInt16LE(p + 30);
    const c = cd.readUInt16LE(p + 32);
    let off = cd.readUInt32LE(p + 42);
    const name = (flags & 0x800 ? utf : euckr).decode(cd.subarray(p + 46, p + 46 + n));
    let q = p + 46 + n;
    const xe = q + x;
    while (q + 4 <= xe) {
      const id = cd.readUInt16LE(q);
      const sz = cd.readUInt16LE(q + 2);
      if (id === 1) {
        let o = q + 4;
        if (usize === 0xffffffff) { usize = Number(cd.readBigUInt64LE(o)); o += 8; }
        if (csize === 0xffffffff) { csize = Number(cd.readBigUInt64LE(o)); o += 8; }
        if (off === 0xffffffff) off = Number(cd.readBigUInt64LE(o));
      }
      q += 4 + sz;
    }
    if (name.includes(`${CRS_DIR}/`) && LAYERS.test(name)) entries.push({ name, method, csize, off });
    p += 46 + n + x + c;
  }
  directories.set(url, entries);
  return entries;
}
async function extract(url: string, en: Entry): Promise<Buffer> {
  const lh = await range(url, en.off, en.off + 29);
  const skip = 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
  if (!en.csize) return Buffer.alloc(0);
  const data = await range(url, en.off + skip, en.off + skip + en.csize - 1);
  return en.method === 0 ? data : inflateRawSync(data);
}

/** 이미 받아 둔 파일 이름 (손으로 받은 것 포함). 같은 구간을 두 번 받지 않는다 */
function localFiles(): Set<string> {
  const out = new Set<string>();
  const root = join(DATA_DIR, 'hdmap');
  let sets: string[] = [];
  try { sets = readdirSync(root); } catch { return out; }
  for (const s of sets) { try { for (const f of readdirSync(join(root, s))) out.add(f); } catch { /* 폴더가 아님 */ } }
  return out;
}
const flat = (name: string): string => name.replace(/[\\/:*?"<>|]+/g, '__');
/** 구간 이름: …/SEC001_가_나/HDMap_UTM52N_타원체고/A2_LINK.shp → SEC001_가_나 까지의 경로 */
const sectionOf = (name: string): string => name.slice(0, name.indexOf(`/${CRS_DIR}/`));
const lastPart = (path: string): string => path.split('/').pop() ?? path;

const cellKey = (i: number, j: number): string => `${i}_${j}`;
const queue: Array<{ i: number; j: number }> = [];
const queued = new Set<string>();
let running = false;
let lastError = '';
let fetchedSections = 0;
const pending: Box[] = [];

/** 자동 받기를 맡지 않은 프로세스: 맡은 프로세스가 적어 둔 기록을 따라 읽는다 (새 구간이 들어오면 목록도 다시 훑는다) */
let seenMtime = 0;
let seenAt = 0;
function follow(): void {
  if (Date.now() - seenAt < 5000) return;
  seenAt = Date.now();
  const m = statSync(STATE_FILE, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (m === seenMtime) return;
  if (seenMtime) reloadHdmap();
  seenMtime = m;
  state = null;
}

/** 새 자료가 들어와 바닥 그림을 지운 횟수. 그리는 사이에 늘었으면 그 그림에는 새 차선이 빠져 있다 */
let dropped = 0;
export const paintEpoch = (): number => dropped;

/** 그 영역의 실측 자료 확인이 끝났는가 (끝나기 전에 만든 바닥 그림은 오래 두지 않는다) */
export function hdmapSettled(west: number, south: number, east: number, north: number): boolean {
  if (OFF) follow();
  const s = load();
  for (let i = Math.floor(west / CELL); i <= Math.floor(east / CELL); i += 1) for (let j = Math.floor(south / CELL); j <= Math.floor(north / CELL); j += 1) if (!s.cells[cellKey(i, j)]) return false;
  return true;
}

/** 그 영역의 실측 자료가 필요하다고 알린다. 바로 돌아오고, 받는 일은 뒤에서 차례로 한다 */
export function wantHdmap(west: number, south: number, east: number, north: number): void {
  if (OFF || !(east > 124 && west < 132 && north > 33 && south < 39)) return;
  if (east - west > 0.09 || north - south > 0.09) return; // 너무 넓은 요청 (멀리서 본 화면) 은 받지 않는다
  const s = load();
  for (let i = Math.floor(west / CELL); i <= Math.floor(east / CELL); i += 1) for (let j = Math.floor(south / CELL); j <= Math.floor(north / CELL); j += 1) {
    const k = cellKey(i, j);
    if (s.cells[k] || queued.has(k)) continue;
    queued.add(k);
    queue.push({ i, j });
  }
  if (!running && queue.length) { running = true; void work(); }
}

export function hdmapAutoStatus(): { enabled: boolean; waiting: number; working: boolean; checkedCells: number; archives: number; fetchedSections: number; lastError: string } {
  const s = load();
  return { enabled: !OFF, waiting: queue.length, working: running, checkedCells: Object.keys(s.cells).length, archives: Object.keys(s.archives).length, fetchedSections, lastError };
}

async function work(): Promise<void> {
  while (queue.length) {
    const { i, j } = queue[queue.length - 1]; // 가장 최근에 본 곳부터
    queue.pop();
    const k = cellKey(i, j);
    try {
      const got = await cell([i * CELL, j * CELL, (i + 1) * CELL, (j + 1) * CELL]);
      load().cells[k] = Date.now();
      save();
      if (got) {
        fetchedSections += got;
        pending.push([i * CELL, j * CELL, (i + 1) * CELL, (j + 1) * CELL]);
        console.log(`[twin] 정밀도로지도 자동 받기: ${got}개 구간 추가 (칸 ${k})`);
      }
      lastError = '';
    } catch (err) {
      lastError = (err as Error).message;
      console.error(`[twin] 정밀도로지도 자동 받기 실패 (칸 ${k}): ${lastError}`);
      await sleep(20_000); // 서버가 힘들어할 수 있으니 한참 쉰다. 이 칸은 다음에 다시 요청되면 시도한다
    }
    queued.delete(k);
    // 새 구간은 목록에만 올린다 (읽는 것은 화면이 닿을 때, 그 구간만). 이미 읽은 구간은 건드리지 않는다
    if (pending.length) {
      reloadHdmap();
      for (const b of pending.splice(0)) dropPaint(b);
    }
  }
  running = false;
}

/** 구간의 범위 (노드 파일 머리말). 파일에 범위가 없으면 null, 통신 실패는 던진다 */
async function measure(url: string, en: Entry): Promise<Box | null> {
  const shp = await extract(url, en);
  if (shp.length < 100) return null;
  const [w, so] = utm52ToLonLat(shp.readDoubleLE(36), shp.readDoubleLE(44));
  const [e, n] = utm52ToLonLat(shp.readDoubleLE(52), shp.readDoubleLE(60));
  return Number.isFinite(w) && Number.isFinite(n) && e >= w ? [w, so, e, n] : null;
}
/** 받아 보았지만 범위가 없는 구간 (이번 실행 동안 다시 받지 않는다) */
const unmeasurable = new Set<string>();

/** 한 칸: 겹치는 원본을 묻고, 겹치는 구간 가운데 없는 것을 받는다. 새로 받은 구간 수 */
async function cell(box: Box): Promise<number> {
  await sleep(GAP_MS);
  const r = await fetch(`${GATEWAY}/internal/hd-road-vector/sources`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bbox: box, crs: 4326 }), signal: AbortSignal.timeout(30_000),
  });
  if (!r.ok) throw new Error(`원본 목록 응답 ${r.status}`);
  const list = ((await r.json()) as { sources?: Array<{ id: string; name: string; download_url: string }> }).sources ?? [];
  const s = load();
  let added = 0;
  const M = 0.004; // 구간 범위는 노드로만 재므로 400 m 쯤 넉넉히 본다
  for (const src of list) {
    const url = `${GATEWAY}${src.download_url}`;
    let known = s.archives[src.id];
    let entries: Entry[] | null = null;
    if (!known) {
      entries = await directory(url);
      known = { name: src.name, sections: {} };
      for (const en of entries) {
        if (!en.name.endsWith('/A1_NODE.shp')) continue;
        // 통신이 끊겨 못 잰 구간은 범위를 모르는 채(null)로 두고, 아래에서 다시 잰다
        known.sections[sectionOf(en.name)] = await measure(url, en).catch(() => null);
      }
      s.archives[src.id] = known;
      save();
      console.log(`[twin] 정밀도로지도 원본 목차 읽음: ${src.name} (${Object.keys(known.sections).length}개 구간)`);
    }
    const have = localFiles();
    for (const [section, saved] of Object.entries(known.sections)) {
      let bb = saved;
      if (!bb && !unmeasurable.has(`${src.id}/${section}`)) {
        entries ??= await directory(url);
        const en = entries.find((x) => x.name.endsWith('/A1_NODE.shp') && sectionOf(x.name) === section);
        bb = en ? await measure(url, en) : null; // 통신 실패는 던진다: 이 칸을 '확인 끝'으로 적지 않고 다음에 다시 본다
        if (bb) { known.sections[section] = bb; save(); } else unmeasurable.add(`${src.id}/${section}`);
      }
      if (!bb || bb[2] < box[0] - M || bb[0] > box[2] + M || bb[3] < box[1] - M || bb[1] > box[3] + M) continue;
      if ([...have].some((f) => f.endsWith(`${lastPart(section)}__${CRS_DIR}__A2_LINK.shp`))) continue;
      entries ??= await directory(url);
      const dir = join(DATA_DIR, 'hdmap', `auto_${src.id.slice(0, 8)}`);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      // A2_LINK.shp 를 맨 마지막에 쓴다: 그 파일이 있으면 그 구간은 다 받은 것으로 본다
      const mine = entries.filter((en) => sectionOf(en.name) === section).sort((a, b2) => Number(a.name.endsWith('/A2_LINK.shp')) - Number(b2.name.endsWith('/A2_LINK.shp')));
      for (const en of mine) writeFileSync(join(dir, flat(en.name)), await extract(url, en));
      added += 1;
    }
  }
  return added;
}

/** 새 자료가 들어온 칸의 웹 바닥 그림을 지운다 (다음 요청 때 차선이 들어간 그림으로 다시 만든다) */
function dropPaint(box: Box): void {
  dropped += 1;
  // 웹 지도 바닥 그림과, 같은 그림을 입힌 지형 조각 (Unity)
  for (const [dir, name] of [[PAINT_DIR, /^(\d+)_(\d+)_(\d+)\.png$/], [GLB_DIR, /^t_(\d+)_(\d+)_(\d+)\.glb$/]] as const) {
    let files: string[] = [];
    try { files = readdirSync(dir); } catch { continue; }
    for (const f of files) {
      const m = name.exec(f);
      if (!m) continue;
      const b = tileBounds(Number(m[1]), Number(m[2]), Number(m[3]));
      if (b.east < box[0] - 0.01 || b.west > box[2] + 0.01 || b.north < box[1] - 0.01 || b.south > box[3] + 0.01) continue;
      try { unlinkSync(join(dir, f)); } catch { /* 이미 없음 */ }
    }
  }
}
