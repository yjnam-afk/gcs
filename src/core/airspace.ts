/**
 * 공역: 지오펜스(비행 허용 범위), 금지·제한 구역, 랠리 포인트(대체 복귀·착륙 지점).
 * 여기 있는 것은 전부 순수 계산이다. 높이는 모두 이륙 지점 기준(m).
 *
 * 주의: 이 설정은 GCS 가 감시하는 값이다. 기체(오토파일럿)에 올려 두는 펜스가 아니므로
 * 링크가 끊긴 동안에는 지켜지지 않는다.
 */
import { distanceM } from './geo';
import type { GeoPoint, HomePosition } from './types';

export interface Fence {
  enabled: boolean;
  /** 이륙 지점에서 허용하는 수평 거리 */
  radiusM: number;
  /** 허용하는 최대 높이 */
  maxAltM: number;
}

/** prohibited = 들어가면 안 됨, restricted = 승인·주의가 필요함 */
export type ZoneKind = 'prohibited' | 'restricted';

export interface Zone {
  id: string;
  name: string;
  kind: ZoneKind;
  center: GeoPoint;
  radiusM: number;
  floorM: number;
  ceilingM: number;
}

export interface RallyPoint extends GeoPoint {
  id: string;
  name: string;
}

export interface AirspaceConfig {
  fence: Fence;
  zones: Zone[];
  rally: RallyPoint[];
  /** 아군으로 등록한 비행체의 호출부호·식별 번호 (피아 식별용) */
  friends: string[];
  /** 비행 승인을 받았다고 운용자가 확인한 국가 공역 (구역 id → 확인한 날짜). 그날만 유효하다 */
  approved?: Record<string, string>;
}

const dayOf = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export function approveZone(config: AirspaceConfig, zoneId: string, now = new Date()): AirspaceConfig {
  const today = dayOf(now);
  const kept = Object.fromEntries(Object.entries(config.approved ?? {}).filter(([, day]) => day === today)); // 지난 날의 확인은 지운다
  return { ...config, approved: { ...kept, [zoneId]: today } };
}
export const isApproved = (config: AirspaceConfig, zoneId: string, now = new Date()): boolean => config.approved?.[zoneId] === dayOf(now);

/** 국가 공역 (법으로 정해진 구역. 서버가 국토교통부 항공정보에서 받아 준다) */
export type NationalKind = 'prohibited' | 'restricted' | 'ctr' | 'atz' | 'ua' | 'danger' | 'moa' | 'alert';
export interface NationalZone {
  id: string;
  kind: NationalKind;
  name: string;
  upper: string;
  lower: string;
  rings: number[][][];
}
export const NATIONAL_LABEL: Record<NationalKind, string> = {
  prohibited: '비행금지구역', restricted: '비행제한구역', ctr: '관제권', atz: '비행장교통구역', ua: '초경량비행장치 공역', danger: '위험구역', moa: '군작전구역', alert: '경계구역',
};
/** 드론이 승인 없이 들어가면 안 되는 종류 (지표부터 시작하는 구역만 따진다) */
const BLOCKING: NationalKind[] = ['prohibited', 'restricted', 'ctr', 'atz', 'danger'];
// 관제권 층에는 접근관제구역(TCA)도 섞여 있다. 지표에서 시작하지 않으므로 뺀다
const fromGround = (z: NationalZone): boolean => !/TCA/i.test(z.name) && (/^(SFC|GND|0)/i.test(z.lower.trim()) || z.lower.trim() === '');

/** 구역의 네모 범위 [서, 남, 동, 북]: 멀리 있는 구역은 테두리를 다 훑지 않고 건너뛴다 (기체 30대 × 구역 수십 개를 해마다 묻는다) */
const boxes = new WeakMap<number[][], [number, number, number, number]>();
function boxOf(ring: number[][]): [number, number, number, number] {
  let b = boxes.get(ring);
  if (!b) {
    b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of ring) { b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y); }
    boxes.set(ring, b);
  }
  return b;
}
function inRing(point: GeoPoint, ring: number[][]): boolean {
  const [west, south, east, north] = boxOf(ring);
  if (point.lonDeg < west || point.lonDeg > east || point.latDeg < south || point.latDeg > north) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > point.latDeg) !== (yj > point.latDeg) && point.lonDeg < ((xj - xi) * (point.latDeg - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
/** 이 지점을 덮는 국가 공역 */
/** 국가 공역은 이 크기(도)의 칸마다 받는다 */
export const NATIONAL_CELL = 0.5;
export const nationalCellOf = (p: GeoPoint): string => `${Math.floor(p.lonDeg / NATIONAL_CELL)}_${Math.floor(p.latDeg / NATIONAL_CELL)}`;
/** 이 점들 가운데 국가 공역을 아직 받지 못한 곳이 있는가 ("구역 없음"과 "모름"은 다르다) */
export const nationalUnknown = (points: readonly GeoPoint[], loaded: readonly string[] | undefined): boolean => points.some((p) => !loaded?.includes(nationalCellOf(p)));

export function nationalAt(point: GeoPoint, zones: NationalZone[]): NationalZone[] {
  return zones.filter((z) => z.rings.some((ring) => inRing(point, ring)));
}
/** 그중 승인 없이는 날 수 없는 것 */
export function nationalBlocking(point: GeoPoint, zones: NationalZone[]): NationalZone[] {
  return nationalAt(point, zones).filter((z) => BLOCKING.includes(z.kind) && fromGround(z));
}

export const DEFAULT_AIRSPACE: AirspaceConfig = {
  fence: { enabled: true, radiusM: 500, maxAltM: 120 },
  zones: [],
  rally: [],
  friends: [],
};

/** 경계에 이만큼 다가가면 미리 알린다 */
export const AIRSPACE_MARGIN = { horizontalM: 30, verticalM: 10 } as const;

export const ZONE_KIND_LABEL: Record<ZoneKind, string> = { prohibited: '금지 구역', restricted: '제한 구역' };

export interface FenceState {
  /** 수평 경계까지 남은 거리 (음수 = 밖) */
  edgeM: number;
  /** 높이 상한까지 남은 높이 (음수 = 넘음) */
  ceilingM: number;
  breached: boolean;
  near: boolean;
}

export function fenceState(point: GeoPoint, altRelM: number, home: GeoPoint, fence: Fence): FenceState | null {
  if (!fence.enabled) return null;
  const edgeM = fence.radiusM - distanceM(home, point);
  const ceilingM = fence.maxAltM - altRelM;
  const breached = edgeM < 0 || ceilingM < 0;
  return {
    edgeM, ceilingM, breached,
    near: !breached && (edgeM < AIRSPACE_MARGIN.horizontalM || ceilingM < AIRSPACE_MARGIN.verticalM),
  };
}

export interface ZoneState {
  zone: Zone;
  /** 구역 가장자리까지 수평 거리 (음수 = 안쪽) */
  edgeM: number;
  inside: boolean;
}

/** 지금 들어가 있거나 곧 닿을 구역. 가까운 순서 */
export function zoneStates(point: GeoPoint, altRelM: number, zones: Zone[]): ZoneState[] {
  const out: ZoneState[] = [];
  for (const zone of zones) {
    const edgeM = distanceM(zone.center, point) - zone.radiusM;
    const inBand = altRelM >= zone.floorM && altRelM <= zone.ceilingM;
    const nearBand = altRelM >= zone.floorM - AIRSPACE_MARGIN.verticalM && altRelM <= zone.ceilingM + AIRSPACE_MARGIN.verticalM;
    if (edgeM < 0 && inBand) out.push({ zone, edgeM, inside: true });
    else if (edgeM < AIRSPACE_MARGIN.horizontalM && nearBand) out.push({ zone, edgeM, inside: false });
  }
  return out.sort((a, b) => a.edgeM - b.edgeM);
}

export interface PathSample {
  point: GeoPoint;
  altRelM: number;
  /** 사람이 읽는 위치 이름 (예: "구간 3") */
  where: string;
}

/** 두 지점 사이를 간격마다 나눈 표본 (높이는 곧게 변한다고 본다) */
export function sampleLeg(
  from: GeoPoint, fromAltM: number, to: GeoPoint, toAltM: number, where: string, stepM = 10,
): PathSample[] {
  const n = Math.max(1, Math.ceil(distanceM(from, to) / stepM));
  const out: PathSample[] = [];
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    out.push({
      point: { latDeg: from.latDeg + (to.latDeg - from.latDeg) * t, lonDeg: from.lonDeg + (to.lonDeg - from.lonDeg) * t },
      altRelM: fromAltM + (toAltM - fromAltM) * t,
      where,
    });
  }
  return out;
}

/** 경로가 공역 설정을 어기는지. problems = 막아야 하는 것, notes = 알려 줄 것 */
export function checkPath(
  samples: PathSample[], home: GeoPoint, config: AirspaceConfig,
): { problems: string[]; notes: string[] } {
  const problems = new Set<string>();
  const notes = new Set<string>();
  for (const s of samples) {
    const fence = fenceState(s.point, s.altRelM, home, config.fence);
    if (fence?.breached) {
      if (fence.edgeM < 0) problems.add(`${s.where}: 지오펜스 밖 (허용 반경 ${config.fence.radiusM} m)`);
      if (fence.ceilingM < 0) problems.add(`${s.where}: 지오펜스 높이 상한 ${config.fence.maxAltM} m 초과`);
    }
    for (const z of zoneStates(s.point, s.altRelM, config.zones)) {
      if (!z.inside) continue;
      if (z.zone.kind === 'prohibited') problems.add(`${s.where}: ${ZONE_KIND_LABEL.prohibited} "${z.zone.name}" 통과`);
      else notes.add(`${s.where}: ${ZONE_KIND_LABEL.restricted} "${z.zone.name}" 통과 — 승인 여부 확인`);
    }
  }
  return { problems: [...problems], notes: [...notes] };
}

export interface RallyChoice {
  point: GeoPoint;
  name: string;
  distanceM: number;
  /** 랠리 포인트가 아니라 이륙 지점이 가장 가까운 경우 */
  isHome: boolean;
}

/** 지금 위치에서 가장 가까운 대체 지점 (랠리 포인트와 이륙 지점 중) */
export function nearestRally(point: GeoPoint, home: HomePosition | null, rally: RallyPoint[]): RallyChoice | null {
  let best: RallyChoice | null = home
    ? { point: home, name: '이륙 지점', distanceM: distanceM(point, home), isHome: true }
    : null;
  for (const r of rally) {
    const d = distanceM(point, r);
    if (!best || d < best.distanceM) best = { point: r, name: r.name, distanceM: d, isHome: false };
  }
  return best;
}

/** 저장된 값을 읽을 때: 모양이 다르면 기본값 */
export function parseAirspace(raw: unknown): AirspaceConfig {
  const fallback = (): AirspaceConfig => ({ fence: { ...DEFAULT_AIRSPACE.fence }, zones: [], rally: [], friends: [] });
  if (!raw || typeof raw !== 'object') return fallback();
  const r = raw as Partial<AirspaceConfig>;
  const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const point = (p: unknown): p is GeoPoint =>
    !!p && typeof p === 'object' && num((p as GeoPoint).latDeg) && num((p as GeoPoint).lonDeg);
  const f = r.fence;
  if (!f || typeof f.enabled !== 'boolean' || !num(f.radiusM) || !num(f.maxAltM)) return fallback();
  const zones = Array.isArray(r.zones)
    ? r.zones.filter((z) => z && typeof z.id === 'string' && typeof z.name === 'string'
      && (z.kind === 'prohibited' || z.kind === 'restricted') && point(z.center)
      && num(z.radiusM) && num(z.floorM) && num(z.ceilingM))
    : [];
  const rally = Array.isArray(r.rally)
    ? r.rally.filter((p) => point(p) && typeof p.id === 'string' && typeof p.name === 'string')
    : [];
  const friends = Array.isArray(r.friends) ? r.friends.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, 200) : [];
  const approved = r.approved && typeof r.approved === 'object'
    ? Object.fromEntries(Object.entries(r.approved).filter(([, day]) => typeof day === 'string')) : undefined;
  return { fence: { enabled: f.enabled, radiusM: f.radiusM, maxAltM: f.maxAltM }, zones, rally, friends, ...(approved ? { approved } : {}) };
}
