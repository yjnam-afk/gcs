/**
 * 다른 지상국의 임무 파일 읽기·쓰기.
 *  - QGroundControl `.plan` (JSON)
 *  - Mission Planner / QGC `.waypoints` ("QGC WPL 110" 텍스트)
 *  - KML (읽기만: 경로선이나 지점 표시를 경로점으로)
 *
 * 명령 번호와 순번 규칙은 server/link/VehicleLink.ts 의 missionToWire 와 맞춘다.
 *  - 파일의 0번 자리는 홈이고, 이 모델의 항목 i 는 파일에서 순번 i + 1 이다.
 *  - JUMP·RTL 은 좌표가 없다 (0, 0, 0). LAND 고도는 0 으로 쓴다.
 * 화면·DOM·외부 라이브러리에 기대지 않는 순수 함수만 둔다.
 */
import type { Mission, MissionItem } from '../core/types';

export type MissionFileKind = 'plan' | 'waypoints' | 'kml';

export interface MissionFileHome {
  latDeg: number;
  lonDeg: number;
  altMslM: number;
}

export interface MissionImport {
  mission: Mission;
  /** 그대로 옮기지 못한 부분. 운용자에게 보여 준다 */
  warnings: string[];
}

const CMD = { WAYPOINT: 16, RTL: 20, LAND: 21, TAKEOFF: 22, VTOL_TAKEOFF: 84, VTOL_LAND: 85, DO_JUMP: 177 } as const;
/** MAV_FRAME: 0 해발, 2 MISSION(좌표 없음), 3 홈 기준 상대 고도 */
const FRAME = { GLOBAL: 0, MISSION: 2, RELATIVE: 3 } as const;
/** 해발 고도 프레임 (GLOBAL, GLOBAL_INT) */
const ABSOLUTE_FRAMES = [0, 5];
/** 지형 기준 고도 프레임 (GLOBAL_TERRAIN_ALT, GLOBAL_TERRAIN_ALT_INT) */
const TERRAIN_FRAMES = [10, 11];

/** 파일에서 읽은 항목 하나 (형식과 무관한 중간 표현) */
interface RawItem {
  /** DO_JUMP 가 가리키는 번호: .plan 은 doJumpId, .waypoints 는 순번 */
  id: number;
  command: number;
  frame: number;
  /** param1~4, 위도, 경도, 고도 */
  p: number[];
}

// ───────────────────────── 공통 ─────────────────────────

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 숫자가 아니거나 null(QGC 가 NaN 을 이렇게 적는다)이면 0 */
function toNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function validLatLon(lat: number, lon: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0);
}

function homeKnown(home: MissionFileHome | null): home is MissionFileHome {
  return home !== null && validLatLon(home.latDeg, home.lonDeg);
}

/** 내보낼 때 홈 자리에 적을 값. 홈을 모르면 첫 좌표 항목 위치(고도 0)를 적는다. 기체는 어차피 실제 홈으로 덮어쓴다 */
function exportHome(mission: Mission, home: MissionFileHome | null): MissionFileHome {
  if (homeKnown(home)) return home;
  const first = mission.items.find((it) => it.kind !== 'JUMP' && it.kind !== 'RTL' && validLatLon(it.latDeg, it.lonDeg));
  return first ? { latDeg: first.latDeg, lonDeg: first.lonDeg, altMslM: 0 } : { latDeg: 0, lonDeg: 0, altMslM: 0 };
}

/** 모델 항목 → 파일 항목. id 와 JUMP 대상은 모두 "순번 + 1" (0번이 홈) */
function toRaw(item: MissionItem, index: number): RawItem {
  const id = index + 1;
  switch (item.kind) {
    case 'TAKEOFF':
      return { id, command: CMD.TAKEOFF, frame: FRAME.RELATIVE, p: [0, 0, 0, 0, item.latDeg, item.lonDeg, item.altRelM] };
    case 'WAYPOINT':
      return { id, command: item.raw?.command ?? CMD.WAYPOINT, frame: FRAME.RELATIVE, p: [...(item.raw?.params ?? [0, 0, 0, 0]), item.latDeg, item.lonDeg, item.altRelM] };
    case 'OTHER': {
      const r = item.raw ?? { command: 0, frame: FRAME.MISSION, params: [0, 0, 0, 0], x: 0, y: 0, z: 0 };
      const unit = r.frame === FRAME.MISSION ? 1 : 1e7;
      return { id, command: r.command, frame: r.frame, p: [...r.params, r.x / unit, r.y / unit, r.z] };
    }
    case 'LAND':
      return { id, command: CMD.LAND, frame: FRAME.RELATIVE, p: [0, 0, 0, 0, item.latDeg, item.lonDeg, 0] };
    case 'RTL':
      return { id, command: CMD.RTL, frame: FRAME.RELATIVE, p: [0, 0, 0, 0, 0, 0, 0] };
    case 'JUMP':
      return { id, command: CMD.DO_JUMP, frame: FRAME.MISSION, p: [(item.jumpTo ?? 0) + 1, item.repeat ?? -1, 0, 0, 0, 0, 0] };
  }
}

/** 파일 항목들 → 모델 항목. 못 옮긴 것은 warnings 에 적는다 */
function rawToItems(raws: RawItem[], home: MissionFileHome | null, warnings: string[]): MissionItem[] {
  const items: MissionItem[] = [];
  /** raws[i] 가 만든 항목의 순번. 건너뛴 항목이면 그 다음에 만들어진 항목의 순번 */
  const startIdx: number[] = [];
  /** JUMP 항목 → 파일에 적힌 대상 번호 */
  const jumpTargets = new Map<MissionItem, number>();
  const noPosTakeoffs: MissionItem[] = [];
  const converted = new Map<number, number>();
  const skipped = new Map<number, number>();
  let absolute = 0;
  let terrain = 0;
  let held = 0;
  let last: { latDeg: number; lonDeg: number } | null = null;
  const bump = (map: Map<number, number>, key: number): void => void map.set(key, (map.get(key) ?? 0) + 1);

  for (const raw of raws) {
    startIdx.push(items.length);
    const lat = raw.p[4];
    const lon = raw.p[5];
    const hasPos = raw.frame !== FRAME.MISSION && validLatLon(lat, lon);
    const relAlt = (): number => {
      const alt = raw.p[6];
      if (ABSOLUTE_FRAMES.includes(raw.frame)) {
        absolute++;
        return homeKnown(home) ? alt - home.altMslM : alt;
      }
      if (TERRAIN_FRAMES.includes(raw.frame)) terrain++;
      return alt;
    };
    const place = (kind: 'WAYPOINT' | 'LAND', altRelM: number): void => {
      items.push({ kind, latDeg: lat, lonDeg: lon, altRelM });
      last = { latDeg: lat, lonDeg: lon };
    };

    switch (raw.command) {
      case CMD.WAYPOINT:
        if (!hasPos) {
          bump(skipped, raw.command);
          break;
        }
        if (raw.p[0] > 0) held++;
        place('WAYPOINT', relAlt());
        break;
      case CMD.TAKEOFF:
      case CMD.VTOL_TAKEOFF: {
        // Mission Planner 는 이륙 항목의 좌표를 0 으로 적는다. 뒤에서 홈이나 첫 경로점으로 채운다
        const item: MissionItem = { kind: 'TAKEOFF', latDeg: hasPos ? lat : 0, lonDeg: hasPos ? lon : 0, altRelM: relAlt() };
        if (hasPos) last = { latDeg: lat, lonDeg: lon };
        else noPosTakeoffs.push(item);
        items.push(item);
        if (raw.command !== CMD.TAKEOFF) bump(converted, raw.command);
        break;
      }
      case CMD.LAND:
      case CMD.VTOL_LAND: {
        if (hasPos) place('LAND', relAlt());
        else {
          // 좌표 0 = 그 자리에 착륙. 바로 앞 항목 위치로 적는다
          const at: { latDeg: number; lonDeg: number } = last ?? (homeKnown(home) ? home : { latDeg: 0, lonDeg: 0 });
          items.push({ kind: 'LAND', latDeg: at.latDeg, lonDeg: at.lonDeg, altRelM: 0 });
        }
        if (raw.command !== CMD.LAND) bump(converted, raw.command);
        break;
      }
      case CMD.RTL:
        items.push({ kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 });
        break;
      case CMD.DO_JUMP: {
        const item: MissionItem = { kind: 'JUMP', latDeg: 0, lonDeg: 0, altRelM: 0, jumpTo: -1, repeat: Math.round(raw.p[1]) };
        jumpTargets.set(item, Math.round(raw.p[0]));
        items.push(item);
        break;
      }
      default:
        // 모르는 명령: 그 지점으로 날아가는 종류(NAV, 100 미만)만 경로점으로 바꾼다.
        // 카메라 조준점(DO_SET_ROI)처럼 좌표가 있어도 가는 곳이 아닌 명령은 건너뛴다
        if (raw.command < 100 && hasPos) {
          place('WAYPOINT', relAlt());
          bump(converted, raw.command);
        } else {
          bump(skipped, raw.command);
        }
    }
  }

  // 좌표 없는 이륙 항목: 홈, 없으면 첫 좌표 항목 위치
  if (noPosTakeoffs.length) {
    const firstPos = items.find((it) => it.kind !== 'JUMP' && it.kind !== 'RTL' && validLatLon(it.latDeg, it.lonDeg));
    const at = homeKnown(home) ? home : firstPos;
    if (at) for (const t of noPosTakeoffs) { t.latDeg = at.latDeg; t.lonDeg = at.lonDeg; }
  }

  // JUMP 대상: 파일 번호 → 이 목록의 순번. 대상이 건너뛴 항목이면 그 다음 항목으로 간다
  const posOfId = new Map<number, number>();
  raws.forEach((r, i) => { if (!posOfId.has(r.id)) posOfId.set(r.id, i); });
  for (const [item, target] of jumpTargets) {
    const pos = posOfId.get(target);
    item.jumpTo = pos === undefined ? -1 : startIdx[pos];
  }
  // 대상을 찾지 못한 JUMP 는 뺀다 (엉뚱한 곳으로 되돌아가면 안 된다)
  let droppedJumps = 0;
  for (;;) {
    const bad = items.findIndex((it) => it.kind === 'JUMP' && (it.jumpTo === undefined || it.jumpTo < 0 || it.jumpTo >= items.length));
    if (bad < 0) break;
    items.splice(bad, 1);
    droppedJumps++;
    for (const it of items) if (it.kind === 'JUMP' && it.jumpTo !== undefined && it.jumpTo > bad) it.jumpTo--;
  }

  for (const [command, n] of converted) {
    const to = command === CMD.VTOL_TAKEOFF ? '이륙' : command === CMD.VTOL_LAND ? '착륙' : '경로점';
    warnings.push(`지원하지 않는 명령 ${command}: ${n}개 항목을 ${to}으로 바꿈`);
  }
  for (const [command, n] of skipped) {
    warnings.push(
      command === CMD.WAYPOINT ? `좌표 없는 경로점 ${n}개 항목을 건너뜀` : `지원하지 않는 명령 ${command}: ${n}개 항목을 건너뜀`,
    );
  }
  if (droppedJumps) warnings.push(`되돌아갈 항목을 찾지 못한 반복(DO_JUMP) ${droppedJumps}개 항목을 뺌`);
  if (held) warnings.push(`경로점 ${held}개의 대기 시간은 옮기지 않음`);
  if (absolute) {
    warnings.push(
      homeKnown(home)
        ? `해발 고도 항목 ${absolute}개를 파일의 홈 고도(${home.altMslM} m) 기준 상대 고도로 바꿈`
        : `해발 고도 항목 ${absolute}개: 홈 고도를 몰라 값을 그대로 상대 고도로 읽음. 고도를 확인할 것`,
    );
  }
  if (terrain) warnings.push(`지형 기준 고도 항목 ${terrain}개: 값을 그대로 상대 고도로 읽음. 고도를 확인할 것`);
  return items;
}

function importedMission(ext: string, items: MissionItem[]): Mission {
  return { createdAtMs: Date.now(), name: `불러온 임무 (${ext}, ${items.length}개 항목)`, items };
}

// ───────────────────────── QGroundControl .plan ─────────────────────────

export function toQgcPlan(mission: Mission, home: MissionFileHome | null): string {
  const h = exportHome(mission, home);
  const items = mission.items.map((item, i) => {
    const raw = toRaw(item, i);
    const positional = item.kind === 'TAKEOFF' || item.kind === 'WAYPOINT' || item.kind === 'LAND';
    // QGC 는 "기수 방향 그대로"(NaN)를 null 로 적는다
    const params: Array<number | null> = [...raw.p];
    if (positional) params[3] = null;
    return {
      AMSLAltAboveTerrain: null,
      Altitude: raw.p[6],
      AltitudeMode: 1,
      autoContinue: true,
      command: raw.command,
      doJumpId: raw.id,
      frame: raw.frame,
      params,
      type: 'SimpleItem',
    };
  });
  const plan = {
    fileType: 'Plan',
    geoFence: { circles: [], polygons: [], version: 2 },
    groundStation: 'QGroundControl',
    mission: {
      cruiseSpeed: 15,
      firmwareType: 3,
      globalPlanAltitudeMode: 1,
      hoverSpeed: 5,
      items,
      plannedHomePosition: [h.latDeg, h.lonDeg, h.altMslM],
      vehicleType: 2,
      version: 2,
    },
    rallyPoints: { points: [], version: 2 },
    version: 1,
  };
  return JSON.stringify(plan, null, 4);
}

export function fromQgcPlan(text: string): MissionImport {
  let doc: unknown;
  try {
    doc = JSON.parse(stripBom(text));
  } catch {
    throw new Error('QGroundControl 임무 파일(.plan)이 아닙니다: JSON 형식이 아님');
  }
  if (!isObj(doc) || doc.fileType !== 'Plan') throw new Error('QGroundControl 임무 파일(.plan)이 아닙니다: fileType 이 "Plan" 이 아님');
  const m = doc.mission;
  if (!isObj(m) || !Array.isArray(m.items)) throw new Error('QGroundControl 임무 파일(.plan)에 임무 항목(mission.items)이 없습니다');

  const warnings: string[] = [];
  const hp = m.plannedHomePosition;
  const home: MissionFileHome | null =
    Array.isArray(hp) && hp.length >= 2 ? { latDeg: toNum(hp[0]), lonDeg: toNum(hp[1]), altMslM: toNum(hp[2]) } : null;

  const raws: RawItem[] = [];
  let broken = 0;
  const addSimple = (it: Record<string, unknown>): void => {
    if (typeof it.command !== 'number' || !Array.isArray(it.params)) {
      broken++;
      return;
    }
    const p: number[] = [];
    for (let k = 0; k < 7; k++) p.push(toNum(it.params[k]));
    // doJumpId 가 없으면 순번(홈이 0)으로 본다
    const id = typeof it.doJumpId === 'number' ? it.doJumpId : raws.length + 1;
    raws.push({ id, command: it.command, frame: typeof it.frame === 'number' ? it.frame : FRAME.RELATIVE, p });
  };
  for (const it of m.items as unknown[]) {
    if (!isObj(it)) {
      broken++;
      continue;
    }
    if (it.type === 'ComplexItem') {
      // 측량·회랑 등: QGC 가 미리 풀어 둔 항목 목록이 있으면 그것을 쓴다
      const kind = typeof it.complexItemType === 'string' ? it.complexItemType : '종류 모름';
      const transect = it.TransectStyleComplexItem;
      const inner = isObj(transect) && Array.isArray(transect.Items) ? (transect.Items as unknown[]) : null;
      if (!inner || inner.length === 0) {
        warnings.push(`복합 항목(${kind})에 풀어 쓴 항목이 없어 건너뜀`);
        continue;
      }
      for (const sub of inner) {
        if (isObj(sub)) addSimple(sub);
        else broken++;
      }
      continue;
    }
    addSimple(it);
  }
  if (broken) warnings.push(`형식이 잘못된 항목 ${broken}개를 건너뜀`);

  const items = rawToItems(raws, home, warnings);
  if (items.length === 0) warnings.push('가져온 항목이 없음');
  return { mission: importedMission('.plan', items), warnings };
}

// ───────────────────────── QGC WPL 110 (.waypoints) ─────────────────────────

export function toWaypoints(mission: Mission, home: MissionFileHome | null): string {
  const h = exportHome(mission, home);
  const row = (index: number, current: number, r: Omit<RawItem, 'id'>): string =>
    [
      index, current, r.frame, r.command,
      r.p[0].toFixed(8), r.p[1].toFixed(8), r.p[2].toFixed(8), r.p[3].toFixed(8),
      r.p[4].toFixed(8), r.p[5].toFixed(8), r.p[6].toFixed(6),
      1,
    ].join('\t');
  const lines = ['QGC WPL 110', row(0, 1, { command: CMD.WAYPOINT, frame: FRAME.GLOBAL, p: [0, 0, 0, 0, h.latDeg, h.lonDeg, h.altMslM] })];
  mission.items.forEach((item, i) => {
    const raw = toRaw(item, i);
    lines.push(row(raw.id, 0, raw));
  });
  return lines.join('\r\n') + '\r\n';
}

export function fromWaypoints(text: string): MissionImport {
  const lines = stripBom(text).split(/\r\n|\r|\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length === 0 || !/^QGC\s+WPL\s+(110|120)$/i.test(lines[0])) {
    throw new Error('경로점 파일(.waypoints)이 아닙니다: 첫 줄에 "QGC WPL 110" 이 없음');
  }
  const warnings: string[] = [];
  const raws: RawItem[] = [];
  let home: MissionFileHome | null = null;
  let broken = 0;
  let first = true;
  for (const line of lines.slice(1)) {
    const f = line.split(/\s+/).map(Number);
    if (f.length < 11 || f.slice(0, 11).some((x) => !Number.isFinite(x))) {
      broken++;
      continue;
    }
    const raw: RawItem = { id: f[0], command: f[3], frame: f[2], p: f.slice(4, 11) };
    const isHome = first && raw.id === 0;
    first = false;
    if (isHome) {
      // 0번 줄은 홈 자리. 임무 항목이 아니다
      home = { latDeg: raw.p[4], lonDeg: raw.p[5], altMslM: raw.p[6] };
      continue;
    }
    raws.push(raw);
  }
  if (broken) warnings.push(`형식이 잘못된 줄 ${broken}개를 건너뜀`);

  const items = rawToItems(raws, home, warnings);
  if (items.length === 0) warnings.push('가져온 항목이 없음');
  return { mission: importedMission('.waypoints', items), warnings };
}

// ───────────────────────── KML ─────────────────────────

/** KML: 첫 경로선(LineString), 없으면 지점 표시(Point)들을 경로점으로. 앞에 이륙, 뒤에 복귀를 붙인다 */
export function fromKml(text: string, defaultAltRelM = 50): MissionImport {
  const src = stripBom(text).replace(/<!--[\s\S]*?-->/g, '');
  const warnings: string[] = [];
  const coordsIn = (tag: string): string[] => {
    const re = new RegExp(`<(?:\\w+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${tag}>`, 'gi');
    const out: string[] = [];
    for (const m of src.matchAll(re)) {
      const c = /<(?:\w+:)?coordinates\b[^>]*>([\s\S]*?)<\/(?:\w+:)?coordinates>/i.exec(m[1]);
      if (c) out.push(c[1]);
    }
    return out;
  };
  const lineStrings = coordsIn('LineString');
  const blocks = lineStrings.length ? [lineStrings[0]] : coordsIn('Point');
  if (lineStrings.length > 1) warnings.push(`경로선 ${lineStrings.length}개 중 첫 번째만 가져옴`);

  const points: MissionItem[] = [];
  let broken = 0;
  let withAlt = 0;
  for (const block of blocks) {
    for (const tuple of block.trim().split(/\s+/)) {
      if (!tuple) continue;
      const [lon, lat, alt] = tuple.split(',').map(Number);
      if (!validLatLon(lat, lon)) {
        broken++;
        continue;
      }
      const useAlt = Number.isFinite(alt) && alt > 0;
      if (useAlt) withAlt++;
      points.push({ kind: 'WAYPOINT', latDeg: lat, lonDeg: lon, altRelM: useAlt ? alt : defaultAltRelM });
    }
  }
  if (points.length === 0) throw new Error('KML 파일에서 좌표를 찾지 못했습니다 (LineString 이나 Point 가 없음)');
  if (broken) warnings.push(`잘못된 좌표 ${broken}개를 건너뜀`);
  if (withAlt && /<(?:\w+:)?altitudeMode\b[^>]*>\s*absolute\s*</i.test(src)) {
    warnings.push(`좌표 ${withAlt}개의 고도는 해발 고도로 적혀 있을 수 있음. 값을 그대로 상대 고도로 읽었으니 확인할 것`);
  }

  const items: MissionItem[] = [
    { kind: 'TAKEOFF', latDeg: points[0].latDeg, lonDeg: points[0].lonDeg, altRelM: points[0].altRelM },
    ...points,
    { kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 },
  ];
  return { mission: importedMission('.kml', items), warnings };
}

// ───────────────────────── 형식 판별 ─────────────────────────

/** 확장자로 먼저, 모르는 확장자면 내용으로 판별한다 */
export function detectMissionFile(name: string, text: string): MissionFileKind | null {
  const ext = /\.([a-z0-9]+)$/i.exec(name.trim())?.[1].toLowerCase();
  if (ext === 'plan') return 'plan';
  if (ext === 'waypoints') return 'waypoints';
  if (ext === 'kml') return 'kml';

  const head = stripBom(text).trimStart();
  if (/^QGC\s+WPL\s+\d+/i.test(head)) return 'waypoints';
  if (head.startsWith('{')) {
    try {
      const doc: unknown = JSON.parse(head);
      return isObj(doc) && doc.fileType === 'Plan' ? 'plan' : null;
    } catch {
      return null;
    }
  }
  if (/<(?:\w+:)?kml\b/i.test(head) || (head.startsWith('<') && /<(?:\w+:)?coordinates\b/i.test(head))) return 'kml';
  return null;
}
