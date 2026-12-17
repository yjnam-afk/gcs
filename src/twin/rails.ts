/**
 * 실제 철도 선로 (오픈스트리트맵, © OpenStreetMap contributors · ODbL). scripts/rail-from-osm.mjs 가 전국 원본에서 뽑아 둔 것을 읽는다.
 * 자료가 없으면 빈 목록이다: 선로를 지어내지 않는다.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface Rail {
  /** 궤간 (m). 자료에 없으면 표준궤 */
  gaugeM: number;
  bridge: boolean;
  /** 터널이거나 덮인 곳: 땅 위에서 보이지 않는다 */
  hidden: boolean;
  /** 측선 · 유치선 */
  siding: boolean;
  path: Array<[number, number]>;
  bbox: [number, number, number, number];
}
const FILE = join(process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data', 'osm', 'rail.json');
const CELL = 0.02;
/** 한국철도(국철·지하철·고속철도)의 표준 궤간 */
const STANDARD_M = 1.435;
type Index = Map<string, Rail[]>;
let loading: Promise<Index> | null = null;

async function load(): Promise<Index> {
  const index: Index = new Map();
  const text = await readFile(FILE, 'utf8').catch(() => null);
  if (!text) { console.warn('[twin] 선로 자료 없음 (scripts/rail-from-osm.mjs 로 만든다)'); return index; }
  for (const w of (JSON.parse(text) as { ways: Array<{ k: string; g?: number; b?: 1; t?: 1; s?: 1; p: number[] }> }).ways) {
    if (w.k === 'monorail') continue; // 두 줄 레일이 아니다
    const path: Array<[number, number]> = [];
    const bbox: Rail['bbox'] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i + 1 < w.p.length; i += 2) {
      path.push([w.p[i], w.p[i + 1]]);
      bbox[0] = Math.min(bbox[0], w.p[i]); bbox[1] = Math.min(bbox[1], w.p[i + 1]);
      bbox[2] = Math.max(bbox[2], w.p[i]); bbox[3] = Math.max(bbox[3], w.p[i + 1]);
    }
    const rail: Rail = { gaugeM: w.g && w.g >= 600 && w.g <= 1700 ? w.g / 1000 : STANDARD_M, bridge: !!w.b, hidden: !!w.t, siding: !!w.s, path, bbox };
    for (let cx = Math.floor(bbox[0] / CELL); cx <= Math.floor(bbox[2] / CELL); cx += 1) for (let cy = Math.floor(bbox[1] / CELL); cy <= Math.floor(bbox[3] / CELL); cy += 1) {
      const key = `${cx}_${cy}`;
      const list = index.get(key);
      if (list) list.push(rail); else index.set(key, [rail]);
    }
  }
  return index;
}

/** 이 네모에 걸치는 선로 */
export async function railsIn(west: number, south: number, east: number, north: number): Promise<Rail[]> {
  const index = await (loading ??= load());
  const found = new Set<Rail>();
  for (let cx = Math.floor(west / CELL); cx <= Math.floor(east / CELL); cx += 1) for (let cy = Math.floor(south / CELL); cy <= Math.floor(north / CELL); cy += 1) {
    for (const r of index.get(`${cx}_${cy}`) ?? []) if (r.bbox[0] <= east && r.bbox[2] >= west && r.bbox[1] <= north && r.bbox[3] >= south) found.add(r);
  }
  return [...found];
}
