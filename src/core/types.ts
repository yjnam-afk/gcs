/**
 * GCS 전체가 공유하는 도메인 타입.
 * 단위는 필드 이름 끝에 붙인다: Deg(도), M(미터), Ms(m/s 또는 밀리초는 TimeMs), Pct(%), V(볼트), Dbm.
 */

/** 비행 모드. 펌웨어별 이름은 소스 구현체가 이 값으로 맞춘다. 모르는 모드는 원래 이름 그대로 둔다. */
export type FlightMode =
  | 'STABILIZE'
  | 'ALT_HOLD'
  | 'LOITER'
  | 'GUIDED'
  | 'AUTO'
  | 'RTL'
  | 'LAND'
  | 'BRAKE'
  | (string & {});

export type GpsFix = 'NO_GPS' | 'NO_FIX' | '2D' | '3D' | 'DGPS' | 'RTK_FLOAT' | 'RTK_FIXED';

/** 기체가 보낸 상태 한 묶음 (소스가 20Hz 안팎으로 내보냄) */
export interface TelemetryFrame {
  /** 소스가 매기는 순번. 손실률 계산에 쓴다 */
  seq: number;
  /** 소스 기준 시각 (epoch ms) */
  timeMs: number;
  /** MAVLink System ID */
  sysId: number;

  latDeg: number;
  lonDeg: number;
  /** 해발 고도 (AMSL) */
  altMslM: number;
  /** 이륙 지점 기준 상대 고도 */
  altRelM: number;

  /** NED 오일러각, 도 */
  rollDeg: number;
  pitchDeg: number;
  /** 0 = 북, 시계 방향 */
  yawDeg: number;

  groundSpeedMs: number;
  /** 위로 양수 */
  climbRateMs: number;

  /** 잔량. 기체가 알려 주지 않으면 null */
  batteryPct: number | null;
  batteryV: number;

  mode: FlightMode;
  armed: boolean;
  /** 기체가 스스로 판단한 땅에 있음/떠 있음. 알려 주지 않으면 null (그때만 고도로 짐작한다) */
  landed?: boolean | null;

  gpsFix: GpsFix;
  gpsSats: number;
  gpsHdop: number;
  /** 기체가 알려 준 수평 위치 오차 (m). 알려 주지 않으면 null 또는 없음 */
  gpsHAccM?: number | null;
  /** 기체가 잰 바람 (m/s, 불어오는 방위 도). 알려 주지 않으면 null 또는 없음 */
  windSpeedMs?: number | null;
  windFromDeg?: number | null;
  /** 진동 (m/s², 세 축 중 가장 큰 값)과 가속도계가 한계에 닿은 횟수 */
  vibeMs2?: number | null;
  vibeClips?: number | null;

  /** 수신 신호 세기. 모르면 null */
  rssiDbm: number | null;
  /** 최근 구간의 MAVLink 패킷 손실률 (%) */
  linkLossPct: number;

  /** 지금 수행 중인 임무 항목 번호 (0부터). 임무가 없으면 -1 */
  missionSeq: number;
}

/** GCS가 지형 자료로 보탠 값이 붙은 프레임. 패널은 이것만 본다 */
export interface VehicleFrame extends TelemetryFrame {
  /** 지면 기준 고도. 지형 자료가 없으면 null */
  altAglM: number | null;
  /** 기체 바로 아래 지면의 높이. 지형 자료가 없으면 null */
  terrainM: number | null;
}

export interface GeoPoint {
  latDeg: number;
  lonDeg: number;
}

export interface HomePosition extends GeoPoint {
  altMslM: number;
}

/** OTHER = 이 GCS 가 만들지 않는 항목 (카메라 작동, 속도 변경, 대기 등). 자리가 없고, 원래 내용은 raw 에 그대로 둔다 */
export type MissionItemKind = 'TAKEOFF' | 'WAYPOINT' | 'JUMP' | 'RTL' | 'LAND' | 'OTHER';

export interface MissionItem extends GeoPoint {
  kind: MissionItemKind;
  /** 이륙 지점 기준 상대 고도 */
  altRelM: number;
  /** JUMP 전용: 돌아갈 항목 번호(이 목록의 0부터 세는 순번)와 반복 횟수(-1 = 계속) */
  jumpTo?: number;
  repeat?: number;
  /** 기체에서 읽어 온 원래 명령. 다시 올릴 때 다른 GCS 가 넣은 설정이 사라지지 않게 한다 */
  raw?: { command: number; frame: number; params: [number, number, number, number]; x: number; y: number; z: number };
}

export interface Mission {
  /** 작성 시각. 오래된 임무를 올리지 않게 확인하는 데 쓴다 */
  createdAtMs: number;
  name: string;
  items: MissionItem[];
}

/** 기체로 보내는 명령 */
export type VehicleCommand =
  | { type: 'ARM' }
  | { type: 'DISARM' }
  | { type: 'TAKEOFF'; altRelM: number }
  | { type: 'SET_MODE'; mode: FlightMode }
  /** 제자리 정지 (멀티콥터: BRAKE/LOITER) */
  | { type: 'HOLD' }
  /** 올려 둔 임무 시작·재개 */
  | { type: 'START_MISSION' }
  | { type: 'RTL' }
  | { type: 'LAND' }
  | { type: 'GOTO'; latDeg: number; lonDeg: number; altRelM: number }
  /** 수동 조종: 속도 지령 (계속 보내야 유지되고, 끊기면 기체가 멈춘다). 응답을 기다리지 않는다 */
  | { type: 'VELOCITY'; northMs: number; eastMs: number; upMs: number; yawRateDegS: number }
  /** 카메라·기수가 이 지점을 계속 보게 한다 (ROI). altMslM 은 그 지점의 해발 높이 */
  | { type: 'ROI'; latDeg: number; lonDeg: number; altMslM: number }
  | { type: 'ROI_NONE' }
  /** 비행 속도 변경 (m/s, 대지 속도) */
  | { type: 'CHANGE_SPEED'; speedMs: number }
  /** 지금 자리에서 고도만 바꾼다 (이륙 지점 기준 m) */
  | { type: 'CHANGE_ALT'; altRelM: number }
  /** 비상정지: 공중에서도 모터를 즉시 끈다. 기체는 추락한다 */
  | { type: 'EMERGENCY_STOP' }
  /** 착륙 중단 (고정익·VTOL 복행) */
  | { type: 'GO_AROUND' }
  /** VTOL 전환: 멀티콥터 ↔ 고정익 */
  | { type: 'VTOL_TRANSITION'; to: 'mc' | 'fw' }
  | { type: 'SET_SERVO'; channel: number; pwm: number }
  | { type: 'SET_RELAY'; relay: number; on: boolean }
  /** 그리퍼: release = 놓기(투하), 아니면 잡기 */
  | { type: 'GRIPPER'; release: boolean }
  /** 짐벌 각도: pitchDeg 는 아래가 음수 (-90 = 바로 아래), yawDeg 는 기수 기준 */
  | { type: 'GIMBAL'; pitchDeg: number; yawDeg: number }
  | { type: 'CAMERA_PHOTO' }
  | { type: 'CAMERA_VIDEO'; on: boolean }
  /** 카메라 줌 0~100 % */
  | { type: 'CAMERA_ZOOM'; percent: number }
  /** 임무의 이 항목(화면 순번, 0부터)부터 이어서 한다 */
  | { type: 'SET_CURRENT'; index: number }
  /** 모터 시험: 시동이 꺼져 있을 때만. motor 는 1부터 */
  | { type: 'MOTOR_TEST'; motor: number; throttlePct: number; seconds: number }
  /** 센서 보정 (기체를 움직이지 않는 것만: 자이로·기압·수평, 나침반은 기체 내장 보정 시작/취소) */
  /** accel = 6면 가속도계 보정 시작 (기체가 놓을 자세를 차례로 알려 온다), accel-simple = 수평에 둔 채 한 번에, compass-start-auto = 끝나면 기체가 스스로 저장 */
  | { type: 'CALIBRATE'; what: 'gyro' | 'baro' | 'level' | 'accel' | 'accel-simple' | 'compass-start' | 'compass-start-auto' | 'compass-accept' | 'compass-cancel' }
  /** 6면 보정 중: 기체를 그 자세(1 수평 · 2 왼쪽 · 3 오른쪽 · 4 기수 아래 · 5 기수 위 · 6 뒤집기)로 놓았다고 알린다 */
  | { type: 'ACCEL_POS'; position: number }
  | { type: 'REBOOT' };

export interface CommandResult {
  ok: boolean;
  /** 거부·실패 사유 (운용자에게 그대로 보여 줌) */
  message?: string;
}

export type StatusSeverity = 'emergency' | 'warning' | 'info';

/** 기체가 보낸 문장 메시지 (STATUSTEXT) */
export interface StatusText {
  timeMs: number;
  severity: StatusSeverity;
  text: string;
}

/** 링크 서버가 알려 주는 연결 정보 */
export interface SourceInfo {
  /** 표시용: 'MAVLink UDP 14550' 등 */
  label: string;
  /** 내장 시뮬레이션 기체를 함께 띄웠으면 true (시험 주입 가능) */
  simulated: boolean;
  /** GCS 자신의 MAVLink System ID */
  gcsSysId: number;
  /** 실제 영상(WebRTC)을 볼 수 있게 설정돼 있는가 */
  video?: boolean;
  /** 객체 탐지 결과를 받도록 설정돼 있는가 */
  detector?: boolean;
}

/** 기체 한 대의 식별 정보 (하트비트에서 얻음) */
export interface VehicleInfo {
  sysId: number;
  /** 'ArduPilot' | 'PX4' | 'Generic' */
  autopilot: string;
  /** 'Quadrotor' 등 */
  vehicleType: string;
  home: HomePosition | null;
}

/** 보정 중에 기체가 알려 오는 것 (들어온 것만 채워진다) */
export interface SetupLive {
  /** 조종기 채널 값 (µs). 신호가 없으면 빈 배열 */
  rc?: number[];
  /** 6면 보정에서 기체가 요구하는 자세. 16777215 성공 · 16777216 실패 */
  accelPos?: number;
  /** 나침반 보정 진행 (나침반 번호별) */
  mag?: { compass: number; pct: number; done: boolean; ok: boolean; fitness: number | null; autosaved: boolean };
}

/** 링크 서버 → 브라우저 이벤트 */
export type LinkEvent =
  | { type: 'hello'; source: SourceInfo; vehicles: VehicleInfo[] }
  /** ageMs: 새로 접속한 화면에 주는 마지막 값이 몇 ms 전 것인지 */
  | { type: 'frame'; frame: TelemetryFrame; ageMs?: number }
  | { type: 'vehicle'; vehicle: VehicleInfo }
  | { type: 'statustext'; sysId: number; status: StatusText }
  | { type: 'mission'; sysId: number; mission: Mission }
  | { type: 'traffic'; contact: TrafficContact }
  | { type: 'setup'; sysId: number; live: SetupLive }
  | { type: 'detections'; result: DetectionResult }
  | { type: 'ping'; timeMs: number };

/** 주변 비행체 한 대 (ADS-B 수신기나 외부 탐지 장비가 알려 준 것) */
export interface TrafficContact {
  /** ADS-B 는 ICAO 주소(16진수), 외부 장비는 그 장비가 붙인 이름 */
  id: string;
  callsign: string;
  latDeg: number;
  lonDeg: number;
  altMslM: number;
  headingDeg: number;
  speedMs: number;
  climbMs: number;
  squawk: number | null;
  /** 기체 종류 (ADS-B emitter type 을 풀어 쓴 말) */
  emitter: string;
  source: 'adsb' | 'sensor';
  timeMs: number;
}

/** 영상 한 프레임에서 찾은 물체들 (좌표는 영상 크기에 대한 0~1 비율: x1, y1, x2, y2) */
export interface DetectionResult {
  stream: string;
  timeMs: number;
  /** 영상이 멈춰 오래된 결과일 수 있음 */
  stale: boolean;
  detections: Array<{ label: string; confidence: number; box: [number, number, number, number]; trackId: number | null }>;
}

/** 기체 설정값 읽기·쓰기 결과 */
export interface ParamResult extends CommandResult {
  /** 읽지 못한 항목은 null */
  values?: Record<string, number | null>;
}

/** 내장 시뮬레이션 기체에만 통하는 시험 주입 */
export type SimInjection =
  | { type: 'battery'; pct: number }
  | { type: 'radioBlocked'; blocked: boolean }
  | { type: 'altOffset'; offsetM: number }
  | { type: 'groundAlt'; altMslM: number }
  /** 조종기 채널 값 (µs) */
  | { type: 'rc'; channels: number[] }
  /** 가상의 주변 비행체를 띄운다 (ADS-B 수신 흉내) */
  | { type: 'traffic'; on: boolean };
