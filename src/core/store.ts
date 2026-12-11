import type { ReturnEstimate } from './battery';
import { DEFAULT_AUTO_CONFIG, EMPTY_AUTO_STATE, type AutoConfig, type AutoState } from './autoResponse';
import type { DetectionResult, Mission, SourceInfo, TrafficContact, VehicleFrame, VehicleInfo } from './types';
import type { Alert, LogEntry } from './alerts';
import { DEFAULT_AIRSPACE, type AirspaceConfig } from './airspace';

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
  /** 시동이 걸린 시각 (Date.now 기준). 시동이 꺼져 있으면 null */
  armedSinceMs: number | null;
  /**
   * 기체가 알려 주는 해발 고도와 지형 자료의 높이 기준(타원체)의 차이 (m).
   * 이륙 지점이 지면에 있다고 보고 맞춘 값. 지형 자료가 없으면 0
   */
  datumOffsetM: number;
  /** 지금 방향·속도로 계속 갈 때 15초 안에 지면 여유가 가장 작아지는 지점. 문제없으면 null */
  terrainAhead: { clearanceM: number; inS: number } | null;
}

export interface GcsState {
  /** 화면 ↔ 링크 서버 연결 */
  server: 'connecting' | 'ok' | 'lost';
  source: SourceInfo | null;
  vehicles: Record<number, VehicleEntry>;
  selectedSysId: number | null;
  /** 기체에 올리기 전, 화면에서 작성 중인 임무 */
  draftMission: Mission | null;
  alerts: Alert[];
  log: LogEntry[];
  /** 지형 자료: 'world' = Cesium World Terrain, 'none' = 평평한 타원체 */
  terrain: 'loading' | 'world' | 'none';
  muted: boolean;
  /** 지도에서 이동 지점을 고르는 중 (이 창에서만) */
  pickingGoto: boolean;
  /** 명령 대상: false = 선택한 한 대, true = 전체 (이 창에서만) */
  groupAll: boolean;
  /** 지오펜스·금지/제한 구역·랠리 포인트 (모든 창이 같은 값을 쓴다) */
  airspace: AirspaceConfig;
  /** 지도에서 공역 지점을 고르는 중 (이 창에서만) */
  pickingPoint: 'rally' | 'zone' | null;
  /** 주변 비행체 (식별 번호별 최신 보고) */
  traffic: Record<string, TrafficContact>;
  /** 수동 조종 중인 기체와 조종하는 곳. 없으면 null */
  manual: { sysId: number; here: boolean; input: string } | null;
  /** 자동 대응 설정과 실행을 기다리는 것 (모든 창이 같은 설정을 쓴다) */
  auto: { config: AutoConfig; state: AutoState };
  /** 영상에서 찾은 물체 (가장 최근 프레임) */
  detections: DetectionResult | null;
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
    alerts: [],
    log: [],
    terrain: 'loading',
    muted: false,
    pickingGoto: false,
    groupAll: false,
    airspace: { fence: { ...DEFAULT_AIRSPACE.fence }, zones: [], rally: [], friends: [] },
    pickingPoint: null,
    traffic: {},
    manual: null,
    auto: { config: DEFAULT_AUTO_CONFIG, state: EMPTY_AUTO_STATE },
    detections: null,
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

export function vehicleName(sysId: number): string {
  return `기체 ${sysId}`;
}
