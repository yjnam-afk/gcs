import type { BatteryState, ReturnEstimate } from './battery';
import type { ReconKind } from '../mission/recon';
import { DEFAULT_AUTO_CONFIG, EMPTY_AUTO_STATE, type AutoConfig, type AutoState } from './autoResponse';
import type { DetectionResult, GeoPoint, Mission, SourceInfo, TrafficContact, VehicleFrame, VehicleInfo } from './types';
import type { Alert, LogEntry } from './alerts';
import { DEFAULT_AIRSPACE, type AirspaceConfig } from './airspace';
import type { NationalZone } from './airspace';
import type { AvoidReport } from './avoid';

export type LinkStatus = 'ok' | 'stale' | 'lost';

/** 기체 한 대에 대해 화면이 아는 모든 것 */
export interface VehicleEntry {
  info: VehicleInfo;
  frame: VehicleFrame | null;
  /** 직전 프레임 (화면 보간용) */
  prevFrame: VehicleFrame | null;
  /** 이 창이 프레임을 받은 시각 (performance.now 기준 ms) */
  frameAtMs: number;
  prevFrameAtMs: number;
  link: LinkStatus;
  /** 기체에 올라가 있는 임무 */
  mission: Mission | null;
  ret: ReturnEstimate | null;
  homeDistanceM: number | null;
  /** 시동이 걸린 시각 (상태에 적힌 시각 기준). 시동이 꺼져 있으면 null */
  armedSinceMs: number | null;
  /**
   * 기체가 알려 주는 해발 고도와 지형 자료의 높이 기준(타원체)의 차이 (m).
   * 이륙 지점이 지면에 있다고 보고 맞춘 값. 지형 자료가 없으면 0
   */
  datumOffsetM: number;
  /** 지금 방향·속도로 계속 갈 때 15초 안에 지면 여유가 가장 작아지는 지점. 문제없으면 null */
  terrainAhead: { clearanceM: number; inS: number; /** 앞 구간에서 가장 높은 장애물 꼭대기 (기체 해발 기준) */ topMslM?: number } | null;
  /** 기체에서 읽은 속도 설정 (core/profiles.ts 의 profileOf 가 쓴다) */
  tuned?: Record<string, number | null> | null;
  /** 전압으로 본 배터리 등급 (잠깐 떨어진 것은 세지 않는다) */
  batt?: BatteryState | null;
  /** 자동 회피가 한 일 (운용자가 확인하거나 하던 일을 이어 가면 지운다) */
  avoid?: AvoidReport | null;
}

/** 군집 임무에서 기체 한 대가 맡은 몫 (아직 기체에 올리지 않은 것) */
export interface FleetDraftItem {
  sysId: number;
  mission: Mission;
  /** 맡은 몫의 이름 (예: 2구역) */
  label: string;
  lengthM: number;
  timeS: number;
}

/** 정찰 중 지도에 찍어 둔 표적 */
export interface ReconTarget {
  id: number;
  latDeg: number;
  lonDeg: number;
  /** 찍은 시각 (Date.now) */
  atMs: number;
  note: string;
}
const TARGETS_KEY = 'gcs-twin-targets';
export function loadTargets(): ReconTarget[] {
  try {
    const list = JSON.parse(globalThis.localStorage?.getItem(TARGETS_KEY) ?? '[]') as ReconTarget[];
    return Array.isArray(list) ? list.filter((t) => Number.isFinite(t.latDeg) && Number.isFinite(t.lonDeg)) : [];
  } catch {
    return [];
  }
}
export function saveTargets(list: ReconTarget[]): void {
  try {
    globalThis.localStorage?.setItem(TARGETS_KEY, JSON.stringify(list));
  } catch { /* 저장소를 못 쓰는 창 */ }
}

export interface GcsState {
  /** 화면 ↔ 링크 서버 연결 */
  server: 'connecting' | 'ok' | 'lost';
  source: SourceInfo | null;
  vehicles: Record<number, VehicleEntry>;
  selectedSysId: number | null;
  /** 기체에 올리기 전, 화면에서 작성 중인 임무 */
  draftMission: Mission | null;
  /** 작성 중인 임무가 누구의 것인가. 만든 뒤 다른 기체를 골라도 바뀌지 않는다 */
  draftSysId?: number | null;
  /** 여러 대에 나눠 맡긴 작성 중인 임무 (군집). 한 대짜리 draftMission 과 함께 있지 않는다 */
  fleetDraft: FleetDraftItem[] | null;
  alerts: Alert[];
  log: LogEntry[];
  /** 지형 자료: 'world' = Cesium World Terrain, 'none' = 평평한 타원체 */
  terrain: 'loading' | 'world' | 'none';
  muted: boolean;
  /** 지도에서 이동 지점을 고르는 중 (이 창에서만) */
  pickingGoto: boolean;
  /** 명령 대상: false = 선택한 한 대, true = 전체 (이 창에서만) */
  groupAll: boolean;
  /** 묶음에 든 기체. 없으면(null) 전체. groupAll 일 때만 뜻이 있다 */
  groupIds?: number[] | null;
  /** 지오펜스·금지/제한 구역·랠리 포인트 (모든 창이 같은 값을 쓴다) */
  airspace: AirspaceConfig;
  /** 국가 공역 (지도가 보는 곳 둘레). 아직 못 받았으면 없음 */
  national?: NationalZone[];
  /** 국가 공역을 받은 칸 (nationalCellOf). 여기 없는 자리는 모르는 것이다 */
  nationalCells?: string[];
  /** 지도에서 공역 지점을 고르는 중 (이 창에서만) */
  pickingPoint: 'rally' | 'zone' | null;
  /** 지도에서 정찰 지점을 고르는 중 (이 창에서만) */
  /** 'delivery' = 수송 목적지를 고르는 중 */
  pickingRecon: ReconKind | 'delivery' | null;
  /** 지도에 경유점을 차례로 찍는 중 (찍은 순서대로). 찍고 있지 않으면 null */
  pickingPath?: GeoPoint[] | null;
  /** 주변 비행체 (식별 번호별 최신 보고) */
  traffic: Record<string, TrafficContact>;
  /** 수동 조종 중인 기체와 조종하는 곳. 없으면 null */
  manual: { sysId: number; here: boolean; input: string } | null;
  /** 자동 대응 설정과 실행을 기다리는 것 (모든 창이 같은 설정을 쓴다) */
  auto: { config: AutoConfig; state: AutoState };
  /** 영상에서 찾은 물체 (가장 최근 프레임) */
  detections: DetectionResult | null;
  /** 표적 목록 (이 브라우저에 저장된다) */
  targets: ReconTarget[];
}

type Listener = (state: GcsState) => void;

/**
 * 중앙 상태 저장소. 패널은 이것만 구독하고, 자기가 어느 창에 있는지 모른다.
 * 20Hz 로 바뀌는 값이 많아 불변 복사 대신 제자리 수정 + 알림 방식을 쓴다.
 */
export class Store {
  readonly state: GcsState = {
    server: 'connecting',
    source: null,
    vehicles: {},
    selectedSysId: null,
    draftMission: null,
    fleetDraft: null,
    alerts: [],
    log: [],
    terrain: 'loading',
    muted: false,
    pickingGoto: false,
    groupAll: false,
    airspace: { fence: { ...DEFAULT_AIRSPACE.fence }, zones: [], rally: [], friends: [] },
    pickingPoint: null,
    pickingRecon: null,
    traffic: {},
    manual: null,
    auto: { config: DEFAULT_AUTO_CONFIG, state: EMPTY_AUTO_STATE },
    detections: null,
    targets: loadTargets(),
  };
  private listeners = new Set<Listener>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  update(mutate: (state: GcsState) => void): void {
    mutate(this.state);
    for (const listener of this.listeners) listener(this.state);
  }

  get selected(): VehicleEntry | null {
    const id = this.state.selectedSysId;
    return id === null ? null : this.state.vehicles[id] ?? null;
  }
}

/** 지금 명령을 받을 묶음: groupAll 이면 묶음(일부 또는 전체), 아니면 빈 목록 */
export function groupMembers(state: GcsState): VehicleEntry[] {
  if (!state.groupAll) return [];
  const live = Object.values(state.vehicles).filter((v) => v.frame);
  const ids = state.groupIds;
  if (!ids?.length) return live;
  // 묶음의 기체가 하나도 없으면 빈 목록이다 (전체로 넓히면 고르지 않은 기체에 명령이 간다)
  return live.filter((v) => ids.includes(v.info.sysId));
}

export function vehicleName(sysId: number): string {
  return `기체 ${sysId}`;
}
