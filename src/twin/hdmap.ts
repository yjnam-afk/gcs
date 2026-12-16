/**
 * 정밀도로지도(벡터)의 실측 노면 표시. 국토지리정보원 정밀도로지도 원본(사내 지형 서버의 hd-road-vector 원본 ZIP)에서
 * 받아 둔 shp 를 읽는다: TWIN_DATA_DIR/hdmap/{이름}/…B2_SURFACELINEMARK.shp (차선·중앙선·정지선 등 선),
 * …B3_SURFACEMARK.shp (횡단보도·화살표 등 면). 좌표는 UTM 52N (EPSG:32652).
 * 자료가 없는 도로에는 아무것도 그리지 않는다 (차로 수로 짐작해 그리지 않는다).
 */
import { closeSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DATA_DIR = process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data';

export interface MarkLine {
  /** [경도, 위도] 꺾은선 */
  path: number[][];
  /** 색: 1 황 · 2 백 · 3 청 */
  color: number;
  /** 겹선 */
  double: boolean;
  /** 점선 */
  dashed: boolean;
  /** 종류 (501 중앙선 · 503 차선 · 505 길가장자리 · 515 주정차금지 · 525 유도선 · 530 정지선 …) */
  kind: number;
  bbox: [number, number, number, number];
}
export interface MarkArea {
  rings: number[][][];
  /** 종류 (5321 횡단보도 · 537x 화살표 · 524 정차금지지대 · 534 자전거횡단도 …) */
  kind: number;
  bbox: [number, number, number, number];
}
export interface HdMarks {
  lines: MarkLine[];
  areas: MarkArea[];
}
/** 차로 하나 (A2_LINK: 차로 중심선) */
export interface Lane {
  id: string;
  path: number[][];
  /** 차로 번호 (중앙선 쪽이 1). 9x 는 원본 값 그대로 */
  laneNo: number;
  /** 원본 LinkType (1 = 교차로 안 주행 경로) */
  linkType: number;
  /** 원본 RoadType */
  roadType: number;
  leftId: string;
  rightId: string;
  lengthM: number;
  /** 실측 차로 폭 (m): 중심선 양옆의 실측 차선(없으면 연석)까지 거리의 합. 양쪽 선을 못 찾으면 null */
  widthM: number | null;
  /** 같은 방향 차도 폭 (m): 좌·우 이웃 차로를 따라 더한 값. 폭을 못 잰 차로가 끼어 있으면 null */
  carriagewayM: number | null;
  /** 같은 방향 차로 수 */
  lanes: number;
  /**
   * 폭 검산: 이웃 차로 중심선까지의 거리로 따로 구한 폭과 비교한 결과.
   * ok = 0.5 m 안에서 일치 · suspect = 0.5 m 넘게 다름(차선이 끊긴 구간·차로가 넓어지는 구간일 수 있다) · unverified = 비교할 이웃 차로가 없음
   */
  widthCheck: 'ok' | 'suspect' | 'unverified';
  /** 양옆 차선 가운데 청색(버스전용) 선이 있다 */
  bus: boolean;
  bbox: [number, number, number, number];
}
/** 보도·자전거도로 면 (A4_SUBSIDIARYSECTION) */
export interface Walk {
  rings: number[][][];
  /** 3 보도 · 4 자전거도로 (원본 SubType) */
  subType: number;
  bbox: [number, number, number, number];
}
/** 연석·방호 시설 선 (C3_VEHICLEPROTECTIONSAFETY) */
export interface Barrier {
  path: number[][];
  /** 원본 Type (4 가 가장 많다: 연석) */
  type: number;
  central: boolean;
  bbox: [number, number, number, number];
}
export interface HdRoads {
  lanes: Lane[];
  walks: Walk[];
  barriers: Barrier[];
}

/** UTM 52N (중앙 경선 129°) → 경도·위도 (WGS84) */
export function utm52ToLonLat(E: number, N: number): [number, number] {
  const a = 6378137;
  const f = 1 / 298.257223563;
  const k0 = 0.9996;
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const mu = N / k0 / (a * (1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 ** 3) / 256));
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const p1 = mu + ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu) + ((21 * e1 * e1) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu) + ((151 * e1 ** 3) / 96) * Math.sin(6 * mu) + ((1097 * e1 ** 4) / 512) * Math.sin(8 * mu);
  const C1 = ep2 * Math.cos(p1) ** 2;
  const T1 = Math.tan(p1) ** 2;
  const N1 = a / Math.sqrt(1 - e2 * Math.sin(p1) ** 2);
  const R1 = (a * (1 - e2)) / (1 - e2 * Math.sin(p1) ** 2) ** 1.5;
  const D = (E - 500000) / (N1 * k0);
  const lat = p1 - ((N1 * Math.tan(p1)) / R1) * ((D * D) / 2 - ((5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ep2) * D ** 4) / 24 + ((61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ep2 - 3 * C1 * C1) * D ** 6) / 720);
  const lon = (129 * Math.PI) / 180 + (D - ((1 + 2 * T1 + C1) * D ** 3) / 6 + ((5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ep2 + 24 * T1 * T1) * D ** 5) / 120) / Math.cos(p1);
  return [(lon * 180) / Math.PI, (lat * 180) / Math.PI];
}

/** shp 의 선·면 도형 (조각별 좌표). 다른 도형은 빈 목록 */
function readShp(file: string): number[][][][] {
  const b = readFileSync(file);
  const out: number[][][][] = [];
  let p = 100;
  while (p + 12 <= b.length) {
    const len = b.readUInt32BE(p + 4) * 2;
    const type = b.readInt32LE(p + 8);
    const r = p + 8;
    if ([3, 5, 13, 15, 23, 25].includes(type)) {
      const nParts = b.readInt32LE(r + 36);
      const nPts = b.readInt32LE(r + 40);
      const starts: number[] = [];
      for (let i = 0; i < nParts; i += 1) starts.push(b.readInt32LE(r + 44 + i * 4));
      const o = r + 44 + nParts * 4;
      const pts: number[][] = [];
      for (let i = 0; i < nPts; i += 1) pts.push(utm52ToLonLat(b.readDoubleLE(o + i * 16), b.readDoubleLE(o + i * 16 + 8)));
      out.push(starts.map((s, i) => pts.slice(s, starts[i + 1] ?? nPts)));
    } else out.push([]);
    p += 8 + len;
  }
  return out;
}

/** dbf 에서 고른 칸만 (글자 그대로) */
function readDbfText(file: string, wanted: string[]): Array<Record<string, string>> {
  const b = readFileSync(file);
  const n = b.readUInt32LE(4);
  const headerLen = b.readUInt16LE(8);
  const rowLen = b.readUInt16LE(10);
  const fields: Array<{ name: string; len: number; at: number }> = [];
  let at = 1;
  for (let p = 32; p < headerLen - 1 && b[p] !== 0x0d; p += 32) {
    const name = b.subarray(p, p + 11).toString('latin1').replace(/\0.*$/, '');
    fields.push({ name, len: b[p + 16], at });
    at += b[p + 16];
  }
  const rows: Array<Record<string, string>> = [];
  for (let i = 0; i < n; i += 1) {
    const row: Record<string, string> = {};
    for (const f of fields) if (wanted.includes(f.name)) row[f.name] = b.subarray(headerLen + i * rowLen + f.at, headerLen + i * rowLen + f.at + f.len).toString('latin1').trim();
    rows.push(row);
  }
  return rows;
}

/** dbf 에서 고른 칸만 (숫자 코드) */
function readDbf(file: string, wanted: string[]): Array<Record<string, number>> {
  const b = readFileSync(file);
  const n = b.readUInt32LE(4);
  const headerLen = b.readUInt16LE(8);
  const rowLen = b.readUInt16LE(10);
  const fields: Array<{ name: string; len: number; at: number }> = [];
  let at = 1;
  for (let p = 32; p < headerLen - 1 && b[p] !== 0x0d; p += 32) {
    const name = b.subarray(p, p + 11).toString('latin1').replace(/\0.*$/, '');
    fields.push({ name, len: b[p + 16], at });
    at += b[p + 16];
  }
  const rows: Array<Record<string, number>> = [];
  for (let i = 0; i < n; i += 1) {
    const row: Record<string, number> = {};
    for (const f of fields) if (wanted.includes(f.name)) row[f.name] = Number(b.subarray(headerLen + i * rowLen + f.at, headerLen + i * rowLen + f.at + f.len).toString('latin1').trim()) || 0;
    rows.push(row);
  }
  return rows;
}

function bboxOf(parts: number[][][]): [number, number, number, number] {
  const bb: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const part of parts) for (const [lon, lat] of part) {
    if (lon < bb[0]) bb[0] = lon;
    if (lat < bb[1]) bb[1] = lat;
    if (lon > bb[2]) bb[2] = lon;
    if (lat > bb[3]) bb[3] = lat;
  }
  return bb;
}

// 구간(원본의 SECxxx 폴더 하나) 단위로 다룬다. 한 번 읽은 구간은 다시 읽지 않고, 화면이 닿은 구간만 읽는다.
// 전국을 받아 두어도 서버가 통째로 읽느라 멈추지 않게 하려는 것이다.
interface UnitData { lines: MarkLine[]; areas: MarkArea[]; lanes: Lane[]; walks: Walk[]; barriers: Barrier[] }
interface Unit { dir: string; files: string[]; bbox: [number, number, number, number]; name: string; data: UnitData | null; cells: Set<string> | null; usedAt?: number }
const units = new Map<string, Unit>();
let scanned = false;

/** 받아 둔 파일이 늘었을 때: 다음 요청에서 목록만 다시 훑는다 (이미 읽은 구간은 그대로 둔다) */
export function reloadHdmap(): void {
  scanned = false;
}

/** shp 머리말의 범위 (파일 전체를 읽지 않는다) */
function shpBounds(file: string): [number, number, number, number] | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const h = Buffer.alloc(100);
    if (readSync(fd, h, 0, 100, 0) < 100) return null;
    const x0 = h.readDoubleLE(36), y0 = h.readDoubleLE(44), x1 = h.readDoubleLE(52), y1 = h.readDoubleLE(60);
    if (![x0, y0, x1, y1].every(Number.isFinite) || x1 < x0 || y1 < y0 || (x0 === 0 && x1 === 0)) return null;
    const c = [utm52ToLonLat(x0, y0), utm52ToLonLat(x1, y0), utm52ToLonLat(x0, y1), utm52ToLonLat(x1, y1)];
    return [Math.min(...c.map((p) => p[0])), Math.min(...c.map((p) => p[1])), Math.max(...c.map((p) => p[0])), Math.max(...c.map((p) => p[1]))];
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function scan(): void {
  if (scanned) return;
  scanned = true;
  const root = join(DATA_DIR, 'hdmap');
  let sets: string[] = [];
  try {
    sets = readdirSync(root);
  } catch {
    /* 받아 둔 것이 없음 */
  }
  const names = new Map<string, string>(); // 구간 이름+범위 → 이미 있는 구간 (묶음끼리 같은 구간이 겹치면 하나만)
  for (const [key, u] of units) names.set(u.name, key);
  let added = 0;
  for (const set of sets) {
    let files: string[] = [];
    try {
      files = readdirSync(join(root, set));
    } catch {
      continue;
    }
    const groups = new Map<string, string[]>();
    for (const f of files) {
      if (!f.endsWith('.shp')) continue;
      const cut = f.lastIndexOf('__');
      const prefix = cut < 0 ? '' : f.slice(0, cut + 2);
      let g = groups.get(prefix);
      if (!g) groups.set(prefix, (g = []));
      g.push(f);
    }
    for (const [prefix, list] of groups) {
      const key = set + '/' + prefix;
      const old = units.get(key);
      if (old && old.files.length === list.length) continue;
      // 자동으로 받는 묶음은 차로 파일을 맨 끝에 쓴다: 그것이 있어야 다 받은 구간이다
      if (set.startsWith('auto_') && !list.some((f) => f.includes('A2_LINK'))) continue;
      const bb: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
      let laneBox: [number, number, number, number] | null = null;
      for (const f of list) {
        const one = shpBounds(join(root, set, f));
        if (!one) continue;
        if (f.includes('A2_LINK')) laneBox = one;
        bb[0] = Math.min(bb[0], one[0]); bb[1] = Math.min(bb[1], one[1]); bb[2] = Math.max(bb[2], one[2]); bb[3] = Math.max(bb[3], one[3]);
      }
      if (!Number.isFinite(bb[0])) continue;
      const name = nameOf(key, laneBox ?? bb);
      const twin = names.get(name);
      if (twin && twin !== key) continue;
      names.set(name, key);
      const known = footprints()[key];
      units.set(key, { dir: join(root, set), files: list, bbox: bb, name, data: null, cells: known && known.n === list.length ? new Set(known.cells) : null });
      added += 1;
    }
  }
  warm();
  if (added) console.info(`[twin] 정밀도로지도 구간 ${units.size}개 (새로 ${added}개) · 화면이 닿는 구간만 읽는다`);
}

function nameOf(key: string, bb: [number, number, number, number]): string {
  const sec = key.replace(/__$/, '').split(/__|\//).filter((p) => p.startsWith('SEC')).pop() ?? key;
  return sec + '@' + bb.map((v) => v.toFixed(4)).join();
}

/**
 * 펼친 구간은 40개까지만 쥐고 있는다. 버리지 않으면 지도를 여기저기 볼수록 쌓여 서버 메모리가 4 GB 까지 불어났다.
 * 방금(1분 안에) 쓴 것은 남긴다. 버린 구간은 다음에 닿을 때 파일에서 다시 읽는다
 */
const UNITS_KEPT = 40;
function dropOldUnits(): void {
  const open = [...units.values()].filter((v) => v.data);
  if (open.length <= UNITS_KEPT) return;
  open.sort((a, b) => (a.usedAt ?? 0) - (b.usedAt ?? 0));
  for (const v of open.slice(0, open.length - UNITS_KEPT)) if (Date.now() - (v.usedAt ?? 0) > 60_000) v.data = null;
}
function loadUnit(u: Unit): UnitData {
  u.usedAt = Date.now();
  if (u.data) return u.data;
  dropOldUnits();
  const lines: MarkLine[] = [];
  const areas: MarkArea[] = [];
  const lanes: Lane[] = [];
  const walks: Walk[] = [];
  const barriers: Barrier[] = [];
  for (const f of u.files) {
    try {
      const dbf = join(u.dir, f.replace(/\.shp$/, '.dbf'));
      if (f.includes('A2_LINK')) {
        const shapes = readShp(join(u.dir, f));
        const t = readDbfText(dbf, ['ID', 'LinkType', 'LaneNo', 'RoadType', 'R_LinkID', 'L_LinKID', 'L_LinkID', 'Length']);
        shapes.forEach((parts, i) => {
          const r = t[i];
          const path = parts[0];
          if (!r || !path || path.length < 2) return;
          lanes.push({ id: r.ID, path, laneNo: Number(r.LaneNo) || 0, linkType: Number(r.LinkType) || 0, roadType: Number(r.RoadType) || 0, leftId: r.L_LinKID ?? r.L_LinkID ?? '', rightId: r.R_LinkID ?? '', lengthM: Number(r.Length) || 0, widthM: null, widthCheck: 'unverified', carriagewayM: null, lanes: 1, bus: false, bbox: bboxOf([path]) });
        });
      } else if (f.includes('A4_SUBSIDIARYSECTION')) {
        const shapes = readShp(join(u.dir, f));
        const t = readDbf(dbf, ['SubType']);
        shapes.forEach((parts, i) => { if (parts.length) walks.push({ rings: parts, subType: t[i]?.SubType ?? 0, bbox: bboxOf(parts) }); });
      } else if (f.includes('C3_VEHICLEPROTECTIONSAFETY')) {
        const shapes = readShp(join(u.dir, f));
        const t = readDbf(dbf, ['Type', 'IsCentral']);
        shapes.forEach((parts, i) => { for (const path of parts) if (path.length >= 2) barriers.push({ path, type: t[i]?.Type ?? 0, central: t[i]?.IsCentral === 1, bbox: bboxOf([path]) }); });
      } else if (f.includes('B2_SURFACELINEMARK') || f.includes('B3_SURFACEMARK')) {
        const shapes = readShp(join(u.dir, f));
        const rows = readDbf(dbf, ['Type', 'Kind']);
        shapes.forEach((parts, i) => {
          if (!parts.length) return;
          const row = rows[i] ?? { Type: 0, Kind: 0 };
          if (f.includes('B2_SURFACELINEMARK')) {
            const t = String(row.Type).padStart(3, '0');
            for (const path of parts) if (path.length >= 2) lines.push({ path, color: Number(t[0]), double: t[1] === '2', dashed: t[2] === '2', kind: row.Kind, bbox: bboxOf([path]) });
          } else areas.push({ rings: parts, kind: row.Kind, bbox: bboxOf(parts) });
        });
      }
    } catch (err) {
      console.warn('[twin] 정밀도로지도 파일을 읽지 못함:', f, err instanceof Error ? err.message : err);
    }
  }
  // 한 구간 안에서 좌표가 같은 것은 하나만 남긴다
  const seen = new Set<string>();
  const once = (pts: number[][], kind: number): boolean => {
    const a = pts[0], z = pts[pts.length - 1], m = pts[pts.length >> 1];
    const key = [kind, pts.length, a[0].toFixed(7), a[1].toFixed(7), m[0].toFixed(7), m[1].toFixed(7), z[0].toFixed(7), z[1].toFixed(7)].join();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  const data: UnitData = {
    lines: lines.filter((l) => once(l.path, l.kind)),
    areas: areas.filter((r) => !r.rings[0]?.length || once(r.rings[0], r.kind)),
    lanes: lanes.filter((l) => once(l.path, -1)),
    walks: walks.filter((w) => !w.rings[0]?.length || once(w.rings[0], -2 - w.subType)),
    barriers: barriers.filter((c) => once(c.path, -10 - c.type)),
  };
  measureLanes(data.lanes, data.lines, data.barriers);
  u.data = data;
  if (!u.cells) {
    // 이 구간이 실제로 지나는 칸을 적어 둔다: 길게 뻗은 도로는 범위(네모)만 겹치고 실제로는 멀리 있는 일이 많다
    const cells = new Set<string>();
    for (const list of [data.lines, data.areas, data.lanes, data.walks, data.barriers]) for (const it of list) {
      for (let i = Math.floor(it.bbox[0] / FOOT); i <= Math.floor(it.bbox[2] / FOOT); i += 1) for (let j = Math.floor(it.bbox[1] / FOOT); j <= Math.floor(it.bbox[3] / FOOT); j += 1) cells.add(i + '_' + j);
    }
    u.cells = cells;
    for (const [key, v] of units) if (v === u) footprints()[key] = { n: u.files.length, cells: [...cells] };
    if (!footTimer) footTimer = setTimeout(saveFootprints, 5000);
  }
  return data;
}

// 구간별 '지나는 칸' 기록 (약 500 m 칸). 파일로 남겨 서버를 다시 켜도 쓴다
const FOOT = 0.005;
const FOOT_FILE = join(DATA_DIR, 'hdmap_units.json');
let foot: Record<string, { n: number; cells: string[] }> | null = null;
let footTimer: ReturnType<typeof setTimeout> | null = null;
function footprints(): Record<string, { n: number; cells: string[] }> {
  if (foot) return foot;
  try {
    foot = JSON.parse(readFileSync(FOOT_FILE, 'utf8')) as Record<string, { n: number; cells: string[] }>;
  } catch {
    foot = {};
  }
  return foot;
}
function saveFootprints(): void {
  footTimer = null;
  try {
    writeFileSync(FOOT_FILE, JSON.stringify(footprints()));
  } catch (err) {
    console.warn('[twin] 정밀도로지도 구간 기록을 쓰지 못함:', err instanceof Error ? err.message : err);
  }
}

/** 구간이 영역에 닿는가: 범위가 겹치고, 지나는 칸을 알면 그 칸까지 맞아야 한다 */
function touches(u: Unit, west: number, south: number, east: number, north: number): boolean {
  if (!(u.bbox[2] >= west && u.bbox[0] <= east && u.bbox[3] >= south && u.bbox[1] <= north)) return false;
  if (!u.cells) return true;
  const i0 = Math.floor(west / FOOT), i1 = Math.floor(east / FOOT), j0 = Math.floor(south / FOOT), j1 = Math.floor(north / FOOT);
  if ((i1 - i0 + 1) * (j1 - j0 + 1) > 4000) return true;
  for (let i = i0; i <= i1; i += 1) for (let j = j0; j <= j1; j += 1) if (u.cells.has(i + '_' + j)) return true;
  return false;
}

/** 아직 '지나는 칸'을 모르는 구간을 한가할 때 하나씩 읽어 기록한다 (처음 한 번만 든다. 읽은 자료는 버린다) */
let warming = false;
function warm(): void {
  if (warming) return;
  warming = true;
  const step = (): void => {
    const u = [...units.values()].find((v) => !v.cells);
    if (!u) { warming = false; return; }
    const had = u.data !== null;
    loadUnit(u);
    if (!had) u.data = null;
    setTimeout(step, 150);
  };
  setTimeout(step, 3000);
}

/** 영역과 겹치는 구간들 (필요하면 그때 읽는다) */
function unitsIn(west: number, south: number, east: number, north: number): UnitData[] {
  scan();
  const out: UnitData[] = [];
  for (const u of units.values()) if (touches(u, west, south, east, north)) out.push(loadUnit(u));
  return out;
}

/**
 * 영역과 겹치는 구간을 미리 읽어 둔다. 구간 하나를 읽을 때마다 쉬어서, 그 사이 다른 요청(이미 만든 바닥 그림 등)이 나간다.
 * 이것을 먼저 기다리면 hdMarksIn·hdRoadsIn 은 서버를 붙잡지 않는다.
 */
export async function hdReady(west: number, south: number, east: number, north: number): Promise<void> {
  scan();
  const t0 = performance.now();
  let n = 0;
  for (const u of [...units.values()]) {
    if (u.data || !touches(u, west, south, east, north)) continue;
    loadUnit(u);
    n += 1;
    await new Promise<void>((r) => setImmediate(r));
  }
  if (performance.now() - t0 > 1000) console.info(`[twin] 정밀도로지도 구간 ${n}개 읽음 (${Math.round(performance.now() - t0)} ms)`);
}

/** 받아 온 묶음끼리 같은 도로가 겹쳐 있으면 같은 선이 두 번 나온다: 좌표가 같은 것은 하나만 */
function onceAcross(): (pts: number[][] | undefined, kind: number) => boolean {
  const seen = new Set<string>();
  return (pts, kind) => {
    if (!pts?.length) return true;
    const p = pts[0], z = pts[pts.length - 1], m = pts[pts.length >> 1];
    const key = kind + ',' + pts.length + ',' + p[0] + ',' + p[1] + ',' + m[0] + ',' + m[1] + ',' + z[0] + ',' + z[1];
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
}

/** 영역(서·남·동·북)과 겹치는 실측 노면 표시 */
export function hdMarksIn(west: number, south: number, east: number, north: number): HdMarks {
  const hit = (bb: [number, number, number, number]): boolean => bb[2] >= west && bb[0] <= east && bb[3] >= south && bb[1] <= north;
  const out: HdMarks = { lines: [], areas: [] };
  const us = unitsIn(west, south, east, north);
  const once = us.length > 1 ? onceAcross() : () => true;
  for (const d of us) {
    for (const l of d.lines) if (hit(l.bbox) && once(l.path, l.kind)) out.lines.push(l);
    for (const r of d.areas) if (hit(r.bbox) && once(r.rings[0], r.kind)) out.areas.push(r);
  }
  return out;
}

/** 영역과 겹치는 실측 차로·보도·연석 */
export function hdRoadsIn(west: number, south: number, east: number, north: number): HdRoads {
  const hit = (bb: [number, number, number, number]): boolean => bb[2] >= west && bb[0] <= east && bb[3] >= south && bb[1] <= north;
  const out: HdRoads = { lanes: [], walks: [], barriers: [] };
  const us = unitsIn(west, south, east, north);
  const once = us.length > 1 ? onceAcross() : () => true;
  for (const d of us) {
    for (const l of d.lanes) if (hit(l.bbox) && once(l.path, -1)) out.lanes.push(l);
    for (const w of d.walks) if (hit(w.bbox) && once(w.rings[0], -2 - w.subType)) out.walks.push(w);
    for (const c of d.barriers) if (hit(c.bbox) && once(c.path, -10 - c.type)) out.barriers.push(c);
  }
  return out;
}

// ---------------------------------------------------------------- 차로 폭 재기

/** 차선으로 치는 선: 가로지르는 선(정지선 530·유도선 525 등)은 뺀다 */
const LANE_EDGE = new Set([501, 502, 503, 504, 505, 506, 515]);
const REACH_M = 6;

/**
 * 차로 중심선에서 직각으로 좌·우를 훑어 가장 가까운 실측 차선(없으면 연석)까지의 거리를 재고 더한다.
 * 한 차로를 약 8 m 마다 재어 가운데값을 쓴다. 양쪽을 다 찾은 곳이 없으면 폭은 null (짐작하지 않는다).
 */
function measureLanes(lanes: Lane[], lines: MarkLine[], barriers: Barrier[]): void {
  if (!lanes.length) return;
  const lat0 = lanes[0].path[0][1];
  // 위도 1°·경도 1° 의 실제 길이 (WGS84 타원체 급수식). 구형 근사(111.32 km)는 남북 거리가 0.3 % 길게 나온다
  const phi = (lat0 * Math.PI) / 180;
  const mLat = 111_132.92 - 559.82 * Math.cos(2 * phi) + 1.175 * Math.cos(4 * phi);
  const mLon = 111_412.84 * Math.cos(phi) - 93.5 * Math.cos(3 * phi) + 0.118 * Math.cos(5 * phi);
  const lon0 = lanes[0].path[0][0];
  const X = (lon: number): number => (lon - lon0) * mLon;
  const Y = (lat: number): number => (lat - lat0) * mLat;
  // 선분 격자 (20 m 칸)
  const CELL = 20;
  interface Seg { ax: number; ay: number; bx: number; by: number; blue: boolean; curb: boolean }
  const grid = new Map<number, Seg[]>();
  const cellKey = (gx: number, gy: number): number => gx * 1_000_003 + gy;
  const put = (path: number[][], blue: boolean, curb: boolean): void => {
    for (let i = 1; i < path.length; i += 1) {
      const seg: Seg = { ax: X(path[i - 1][0]), ay: Y(path[i - 1][1]), bx: X(path[i][0]), by: Y(path[i][1]), blue, curb };
      const x0 = Math.floor(Math.min(seg.ax, seg.bx) / CELL), x1 = Math.floor(Math.max(seg.ax, seg.bx) / CELL);
      const y0 = Math.floor(Math.min(seg.ay, seg.by) / CELL), y1 = Math.floor(Math.max(seg.ay, seg.by) / CELL);
      for (let gx = x0; gx <= x1; gx += 1) for (let gy = y0; gy <= y1; gy += 1) {
        const k = cellKey(gx, gy);
        let cell = grid.get(k);
        if (!cell) grid.set(k, (cell = []));
        cell.push(seg);
      }
    }
  };
  for (const l of lines) if (LANE_EDGE.has(l.kind)) put(l.path, l.color === 3, false);
  for (const c of barriers) put(c.path, false, true);
  /** (px,py) 에서 (dx,dy) 쪽으로 REACH_M 안에서 처음 만나는 선까지 거리. 차선이 연석보다 먼저 */
  const cast = (px: number, py: number, dx: number, dy: number): { d: number; blue: boolean } | null => {
    let best: { d: number; blue: boolean } | null = null;
    let bestCurb: { d: number; blue: boolean } | null = null;
    // 여러 칸에 걸친 선은 두 번 볼 수 있지만, 가장 가까운 것만 남기므로 결과는 같다 (본 것을 적어 두는 일이 재는 일보다 오래 걸렸다)
    for (let gx = Math.floor((px - REACH_M) / CELL); gx <= Math.floor((px + REACH_M) / CELL); gx += 1) for (let gy = Math.floor((py - REACH_M) / CELL); gy <= Math.floor((py + REACH_M) / CELL); gy += 1) {
      const cell = grid.get(cellKey(gx, gy));
      if (!cell) continue;
      for (const s of cell) {
        if ((s.ax < px - REACH_M && s.bx < px - REACH_M) || (s.ax > px + REACH_M && s.bx > px + REACH_M) || (s.ay < py - REACH_M && s.by < py - REACH_M) || (s.ay > py + REACH_M && s.by > py + REACH_M)) continue;
        const ex = s.bx - s.ax, ey = s.by - s.ay;
        const den = dx * ey - dy * ex;
        if (Math.abs(den) < 1e-9) continue;
        const t = ((s.ax - px) * ey - (s.ay - py) * ex) / den;
        const u = ((s.ax - px) * dy - (s.ay - py) * dx) / den;
        if (t <= 0.3 || t > REACH_M || u < 0 || u > 1) continue;
        // 거의 나란한 선만 (차로를 가로지르는 선은 폭이 아니다)
        const along = Math.abs(ex * -dy + ey * dx) / Math.hypot(ex, ey);
        if (along < 0.8) continue;
        if (s.curb) { if (!bestCurb || t < bestCurb.d) bestCurb = { d: t, blue: false }; }
        else if (!best || t < best.d) best = { d: t, blue: s.blue };
      }
    }
    return best ?? bestCurb;
  };
  const byId = new Map<string, Lane>();
  for (const lane of lanes) {
    byId.set(lane.id, lane);
    if (lane.linkType === 1) continue; // 교차로 안 주행 경로: 차선이 없다
    const widths: number[] = [];
    let blue = 0;
    let acc = 4; // 처음 4 m 는 건너뛴다 (끝점은 정지선·교차로와 붙어 있다)
    for (let i = 1; i < lane.path.length; i += 1) {
      const ax = X(lane.path[i - 1][0]), ay = Y(lane.path[i - 1][1]), bx = X(lane.path[i][0]), by = Y(lane.path[i][1]);
      const len = Math.hypot(bx - ax, by - ay);
      if (len < 1e-6) continue;
      const ux = (bx - ax) / len, uy = (by - ay) / len;
      while (acc <= len) {
        const px = ax + ux * acc, py = ay + uy * acc;
        const L = cast(px, py, -uy, ux);
        const R = cast(px, py, uy, -ux);
        if (L && R) {
          widths.push(L.d + R.d);
          if (L.blue || R.blue) blue += 1;
        }
        acc += 8;
      }
      acc -= len;
    }
    if (widths.length) {
      widths.sort((a, b) => a - b);
      lane.widthM = Math.round(widths[widths.length >> 1] * 100) / 100;
      lane.bus = blue * 2 > widths.length;
    }
  }
  // 검산: 이웃 차로 중심선까지 거리 = (내 폭 + 이웃 폭) / 2 이어야 한다
  const midOf = (lane: Lane): [number, number] | null => {
    let total = 0;
    for (let i = 1; i < lane.path.length; i += 1) total += Math.hypot(X(lane.path[i][0]) - X(lane.path[i - 1][0]), Y(lane.path[i][1]) - Y(lane.path[i - 1][1]));
    if (total < 15) return null;
    let run = 0;
    for (let i = 1; i < lane.path.length; i += 1) {
      const ax = X(lane.path[i - 1][0]), ay = Y(lane.path[i - 1][1]), bx = X(lane.path[i][0]), by = Y(lane.path[i][1]);
      const len = Math.hypot(bx - ax, by - ay);
      if (run + len >= total / 2 && len > 0) {
        const t = (total / 2 - run) / len;
        return [ax + (bx - ax) * t, ay + (by - ay) * t];
      }
      run += len;
    }
    return null;
  };
  const gapTo = (pt: [number, number], other: Lane): number => {
    let best = Infinity;
    for (let i = 1; i < other.path.length; i += 1) {
      const ax = X(other.path[i - 1][0]), ay = Y(other.path[i - 1][1]), ex = X(other.path[i][0]) - ax, ey = Y(other.path[i][1]) - ay;
      const ll = ex * ex + ey * ey;
      const t = ll ? Math.max(0, Math.min(1, ((pt[0] - ax) * ex + (pt[1] - ay) * ey) / ll)) : 0;
      best = Math.min(best, Math.hypot(ax + ex * t - pt[0], ay + ey * t - pt[1]));
    }
    return best;
  };
  for (const lane of lanes) {
    if (lane.widthM === null) continue;
    const m = midOf(lane);
    if (!m) continue;
    let checked = 0;
    let bad = 0;
    for (const id of [lane.leftId, lane.rightId]) {
      const other = byId.get(id);
      if (!other || other.widthM === null) continue;
      const gap = gapTo(m, other);
      if (gap > 12) continue; // 그 지점에서는 나란하지 않다 (갈라지는 차로)
      checked += 1;
      if (Math.abs(gap - (lane.widthM + other.widthM) / 2) > 0.5) bad += 1;
    }
    if (checked) lane.widthCheck = bad ? 'suspect' : 'ok';
  }
  // 같은 방향 차도 폭: 좌·우 이웃을 따라 더한다
  for (const lane of lanes) {
    if (lane.linkType === 1) continue;
    let sum: number | null = lane.widthCheck === 'suspect' ? null : lane.widthM;
    let count = 1;
    const walk = (next: (l: Lane) => string): void => {
      const seen = new Set<string>([lane.id]);
      let cur = byId.get(next(lane));
      while (cur && !seen.has(cur.id) && count < 16) {
        seen.add(cur.id);
        count += 1;
        sum = sum === null || cur.widthM === null || cur.widthCheck === 'suspect' ? null : sum + cur.widthM;
        cur = byId.get(next(cur));
      }
    };
    walk((l) => l.leftId);
    walk((l) => l.rightId);
    lane.lanes = count;
    lane.carriagewayM = sum === null ? null : Math.round(sum * 100) / 100;
  }
}
