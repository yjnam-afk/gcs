import type { CommandResult, LinkEvent, Mission, ParamResult, SimInjection, VehicleCommand } from '../core/types';

export type Unsubscribe = () => void;

export interface SpatialStatus {
  ok: boolean;
  configured: boolean;
  region?: string;
  regions?: string[];
  message?: string;
}

/** 공간분석 서버의 /drone-viewshed 요청 (지역 이름은 서버 설정이 붙인다) */
export interface ViewshedRequest {
  lng: number;
  lat: number;
  altitude_m: number;
  altitude_ref: 'AGL' | 'MSL';
  radius_m: number;
  /** 0 또는 360 = 전방위 */
  fov_deg: number;
  heading_deg?: number;
  vertical_fov_deg?: number;
  pitch_deg?: number;
}

/**
 * 화면이 기체와 이야기하는 유일한 통로.
 * 구현체를 갈아끼우면 나머지 화면 코드는 그대로다.
 *   - BridgeTelemetrySource: 이 프로젝트의 링크 서버(MAVLink UDP ↔ HTTP)에 붙는다
 *   - (예정) 기존 Go mavlink 서비스의 WebSocket 계약에 붙는 구현체
 */
export interface TelemetrySource {
  connect(): void;
  disconnect(): void;
  /** 기체 상태·임무·기체 메시지 */
  onEvent(listener: (event: LinkEvent) => void): Unsubscribe;
  /** 화면 ↔ 서버 구간의 연결 상태 (기체 무선 구간과 구분) */
  onConnection(listener: (state: 'ok' | 'lost') => void): Unsubscribe;
  /** 명령을 보내고 기체 응답(ACK)까지 기다린 결과를 돌려준다 */
  sendCommand(sysId: number, command: VehicleCommand): Promise<CommandResult>;
  uploadMission(sysId: number, mission: Mission): Promise<CommandResult>;
  /** 내장 시뮬레이션 기체 전용 시험 주입 */
  injectSim(sysId: number, injection: SimInjection): Promise<CommandResult>;
  /** 기체 설정값을 이름으로 읽는다 */
  getParams(sysId: number, names: string[]): Promise<ParamResult>;
  /** 여러 기체의 같은 설정값을 요청 하나로 */
  getParamsMany(sysIds: number[], names: string[]): Promise<CommandResult & { vehicles?: Record<number, ParamResult> }>;
  /** 기체 설정값 전부 */
  listParams(sysId: number): Promise<ParamResult & { count?: number; missing?: number }>;
  /** 기체 설정값 하나를 바꾸고 기체가 돌려준 값을 받는다 */
  setParam(sysId: number, name: string, value: number): Promise<ParamResult>;
  /** 공간분석 서버 연동 상태 */
  spatialStatus(): Promise<SpatialStatus>;
  /** 드론 한 시점의 가시권 (GeoJSON) */
  viewshed(request: ViewshedRequest): Promise<CommandResult & { geojson?: unknown }>;
}
