/**
 * 내장 시뮬레이션 기체 (ArduCopter 쿼드콥터 흉내).
 *
 * 화면용 가짜 값이 아니라 실제 MAVLink 패킷을 UDP로 주고받는다. GCS 링크 입장에서는
 * 실기체·SITL과 똑같이 보이므로 하트비트, 명령 ACK, 임무 업로드, 페일세이프 경로를
 * 기체 없이 그대로 시험할 수 있다. 비행 역학은 단순한 질점 모델이다.
 */
import dgram from 'node:dgram';
import type { HomePosition, SimInjection } from '../../src/core/types.ts';
import { offsetM, toLocalM } from '../../src/core/geo.ts';
import { decodeAll, encode, type Fields, type MavPacket } from '../mavlink/codec.ts';
import { MAV } from '../mavlink/defs.ts';
import { splitGnss } from '../link/rtcm.ts';

export interface SimOptions {
  sysId: number;
  home: HomePosition;
  gcsHost: string;
  gcsPort: number;
  /** 기체 종류. 속도·체공 시간·하트비트의 기체 형식이 달라진다 */
  kind?: 'quad' | 'hexa' | 'vtol';
}

interface Profile {
  mavType: number;
  cruiseMs: number;
  rtlSpeedMs: number;
  accelMs2: number;
  climbMs: number;
  /** 가득 찬 배터리로 나는 시간 (분) */
  enduranceMin: number;
}

const PROFILES: Record<'quad' | 'hexa' | 'vtol', Profile> = {
  quad: { mavType: 2, cruiseMs: 10, rtlSpeedMs: 8, accelMs2: 3.5, climbMs: 3, enduranceMin: 25 },
  // 헥사콥터: 무겁고 느리지만 오래 난다
  hexa: { mavType: 13, cruiseMs: 7, rtlSpeedMs: 6, accelMs2: 2.5, climbMs: 2.5, enduranceMin: 38 },
  // 수직이착륙 고정익(쿼드플레인): 순항이 빠르고 오래 난다. 이 모형은 제자리 비행 구간만 흉내 낸다
  vtol: { mavType: 20, cruiseMs: 18, rtlSpeedMs: 16, accelMs2: 3, climbMs: 3.5, enduranceMin: 70 },
};

/** 기체에 들어 있는 설정값 (ArduCopter 이름). 페일세이프 동작이 이 값을 따른다 */
const DEFAULT_PARAMS: Record<string, number> = {
  FS_GCS_ENABLE: 1, FS_THR_ENABLE: 1, FS_OPTIONS: 16,
  BATT_LOW_VOLT: 14.56, BATT_CRT_VOLT: 14.22, BATT_FS_LOW_ACT: 2, BATT_FS_CRT_ACT: 1,
  // 기체 설정 창을 시험할 수 있게 실제 ArduCopter 에 있는 이름·기본값 일부를 둔다 (값을 바꿔도 비행 모형에는 반영하지 않는다)
  FRAME_CLASS: 1, FRAME_TYPE: 1, ARMING_CHECK: 1, DISARM_DELAY: 10, PILOT_SPEED_UP: 250, LAND_SPEED: 50, WPNAV_SPEED_UP: 250, WPNAV_SPEED_DN: 150, WPNAV_RADIUS: 200,
  FLTMODE1: 0, FLTMODE2: 5, FLTMODE3: 6, FLTMODE4: 4, FLTMODE5: 3, FLTMODE6: 9, FLTMODE_CH: 5,
  BATT_MONITOR: 4, BATT_CAPACITY: 5200, BATT_VOLT_MULT: 10.1, BATT_AMP_PERVLT: 17, BATT_LOW_MAH: 0, BATT_CRT_MAH: 0,
  SERIAL1_PROTOCOL: 2, SERIAL1_BAUD: 57, SERIAL2_PROTOCOL: 2, SERIAL2_BAUD: 57, SERIAL3_PROTOCOL: 5, SERIAL3_BAUD: 38,
  ATC_RAT_RLL_P: 0.135, ATC_RAT_RLL_I: 0.135, ATC_RAT_RLL_D: 0.0036, ATC_RAT_PIT_P: 0.135, ATC_RAT_PIT_I: 0.135, ATC_RAT_PIT_D: 0.0036, ATC_RAT_YAW_P: 0.18, ATC_RAT_YAW_I: 0.018,
  ATC_ANG_RLL_P: 4.5, ATC_ANG_PIT_P: 4.5, ATC_ANG_YAW_P: 4.5, PSC_POSXY_P: 1, PSC_VELXY_P: 2, PSC_POSZ_P: 1,
  MOT_SPIN_ARM: 0.1, MOT_SPIN_MIN: 0.15, MOT_PWM_MIN: 1000, MOT_PWM_MAX: 2000, MOT_THST_HOVER: 0.35, SERVO1_FUNCTION: 33, SERVO2_FUNCTION: 34, SERVO3_FUNCTION: 35, SERVO4_FUNCTION: 36, SERVO9_FUNCTION: 0,
  RC1_MIN: 1100, RC1_MAX: 1900, RC1_TRIM: 1500, RC2_MIN: 1100, RC2_MAX: 1900, RC2_TRIM: 1500, RC3_MIN: 1100, RC3_MAX: 1900, RC3_TRIM: 1100, RC4_MIN: 1100, RC4_MAX: 1900, RC4_TRIM: 1500,
  RCMAP_ROLL: 1, RCMAP_PITCH: 2, RCMAP_THROTTLE: 3, RCMAP_YAW: 4, COMPASS_USE: 1, COMPASS_AUTODEC: 1, GPS_TYPE: 1, MNT1_TYPE: 0, CAM1_TYPE: 0, RNGFND1_TYPE: 0, FLOW_TYPE: 0, PRX1_TYPE: 0,
  INS_ACCOFFS_X: 0, INS_ACCOFFS_Y: 0, INS_ACCOFFS_Z: 0, COMPASS_OFS_X: 0, COMPASS_OFS_Y: 0, COMPASS_OFS_Z: 0, COMPASS_DEV_ID: 97539,
  ESC_CALIBRATION: 0, INS_GYRO_FILTER: 20, INS_ACCEL_FILTER: 20, LOG_BITMASK: 176126, SYSID_THISMAV: 1, SYSID_MYGCS: 255,
  RTL_ALT: 3000, FENCE_ENABLE: 0, FENCE_TYPE: 3, FENCE_RADIUS: 300, FENCE_ALT_MAX: 100, FENCE_ACTION: 1, FENCE_MARGIN: 2,
};

const MODE = { STABILIZE: 0, AUTO: 3, GUIDED: 4, LOITER: 5, RTL: 6, LAND: 9, BRAKE: 17 } as const;
const KNOWN_MODES = new Set<number>(Object.values(MODE));
/** 수직이착륙 고정익은 ArduPlane 의 모드 번호를 쓴다 (내부 번호 → 전송 번호) */
const VTOL_WIRE: Record<number, number> = { 0: 17, 3: 10, 4: 15, 5: 19, 6: 21, 9: 20 };
const G = 9.81;
const DEG = Math.PI / 180;

const GCS_FAILSAFE_MS = 5000;
/** 속도 지령이 이만큼 끊기면 제자리에 멈춘다 */
const VELOCITY_TIMEOUT_MS = 3000;

function n(fields: Fields, key: string): number {
  return fields[key] as number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export class SimVehicle {
  private readonly opt: SimOptions;
  private socket: dgram.Socket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private txSeq = 0;
  private bootMs = Date.now();
  private lastStepMs = Date.now();

  private home: HomePosition;
  private mode: number = MODE.STABILIZE;
  private armed = false;
  private armedAtMs = 0;
  // 홈 기준 지역 좌표 (m), 고도는 위로 양수
  private north = 0;
  private east = 0;
  private alt = 0;
  private vn = 0;
  private ve = 0;
  private vz = 0;
  private yawDeg = 0;
  private rollDeg = 0;
  private pitchDeg = 0;
  private batteryPct = 100;

  private holdAlt = 0;
  /** 경유점에 머무는 중: 그 항목과 끝나는 때 */
  private waiting: { seq: number; until: number } | null = null;
  private placing: { seq: number; phase: 'go' | 'down' | 'drop' | 'up'; until: number } | null = null;
  /** 관심 지점·짐벌·촬영 수: 명령을 받았는지만 기억한다 (화면에 그리지는 않는다) */
  private roi: { latDeg: number; lonDeg: number } | null = null;
  private gimbal = { pitch: 0, yaw: 0 };
  private photos = 0;
  private maxSpeedMs = 0;
  private guidedTarget: { north: number; east: number; alt: number } | null = null;
  private rtlPhase: 'climb' | 'return' | 'land' = 'climb';
  private rtlAlt = 30;
  private p: Profile;
  private params = new Map<string, number>(Object.entries(DEFAULT_PARAMS));
  private velTarget: { vn: number; ve: number; vz: number; yawRate: number; atMs: number } | null = null;
  private fenceBreached = false;
  private battFs: 'none' | 'low' | 'critical' = 'none';
  private trafficOn = false;
  private trafficStartMs = 0;

  private mission: Fields[] = [];
  private missionIndex = 0;
  private jumpCounts = new Map<number, number>();
  private rxMission: Fields[] | null = null;
  private rxCount = 0;
  private rxRetryTimer: NodeJS.Timeout | null = null;

  private lastGcsHeartbeatMs = 0;
  private radioBlocked = false;
  private altOffsetTarget = 0;
  private altOffset = 0;

  private acc = { fast: 0, hud: 0, slow: 0, hb: 0 };

  constructor(options: SimOptions) {
    this.opt = options;
    this.home = { ...options.home };
    this.p = PROFILES[options.kind ?? 'quad'];
    this.maxSpeedMs = this.p.cruiseMs * 1.5;
    this.params.set('WPNAV_SPEED', this.p.cruiseMs * 100);
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket('udp4');
      socket.once('error', reject);
      socket.on('message', (data) => {
        if (this.radioBlocked) return;
        for (const p of decodeAll(data)) this.onPacket(p);
      });
      socket.bind(0, '127.0.0.1', () => {
        socket.off('error', reject);
        socket.on('error', () => undefined);
        this.socket = socket;
        this.lastStepMs = Date.now();
        this.timer = setInterval(() => this.tick(), 20);
        resolve();
      });
    });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.rxRetryTimer) clearTimeout(this.rxRetryTimer);
    this.timer = null;
    this.socket?.close();
    this.socket = null;
  }

  /** 시험 주입 (GCS의 경고·페일세이프 표시를 확인하는 용도) */
  inject(injection: SimInjection): void {
    switch (injection.type) {
      case 'battery':
        this.batteryPct = clamp(injection.pct, 0, 100);
        break;
      case 'radioBlocked':
        this.radioBlocked = injection.blocked;
        // 복구 직후 곧바로 GCS 페일세이프가 또 걸리지 않게 한다 (이미 걸린 것은 유지)
        if (!injection.blocked) this.lastGcsHeartbeatMs = Date.now();
        break;
      case 'altOffset':
        this.altOffsetTarget = injection.offsetM;
        break;
      case 'traffic':
        this.trafficOn = injection.on;
        this.trafficStartMs = Date.now();
        break;
      case 'rc':
        this.rc = injection.channels.slice(0, 8).map(Number);
        break;
      case 'groundAlt':
        if (!this.armed) this.home.altMslM = injection.altMslM;
        break;
    }
  }

  // ───────────────────────── 송신 ─────────────────────────

  private send(name: string, fields: Fields): void {
    if (!this.socket || this.radioBlocked) return;
    const bytes = encode(name, fields, this.opt.sysId, MAV.COMP.AUTOPILOT1, this.txSeq++);
    this.socket.send(bytes, this.opt.gcsPort, this.opt.gcsHost);
  }

  private toWire(mode: number): number {
    return this.p.mavType === 20 ? VTOL_WIRE[mode] ?? mode : mode;
  }

  private fromWire(mode: number): number {
    if (this.p.mavType !== 20) return mode;
    const hit = Object.entries(VTOL_WIRE).find(([, wire]) => wire === mode);
    return hit ? Number(hit[0]) : -1;
  }

  private param(name: string): number {
    return this.params.get(name) ?? 0;
  }

  private sendParam(name: string): void {
    const names = [...this.params.keys()];
    this.send('PARAM_VALUE', { param_id: name, param_value: this.param(name), param_type: 9, param_count: names.length, param_index: names.indexOf(name) });
  }

  /** 가상의 주변 비행체 세 대 (ADS-B 수신 흉내): 헬리콥터, 경량 항공기, 호출부호 없는 무인기 */
  private sendTraffic(now: number): void {
    const t = (now - this.trafficStartMs) / 1000;
    const list = [
      { icao: 0x71be01, callsign: 'HL9412', emitter: 7, alt: 180, r: 900, w: 0.035, phase: 0.6, flags: 0x1f },
      { icao: 0x71c2a4, callsign: 'HL1187', emitter: 1, alt: 450, r: 2200, w: 0.028, phase: 3.1, flags: 0x1f },
      // 호출부호 없이 다가왔다 멀어지는 무인기
      { icao: 0x000000, callsign: '', emitter: 14, alt: 60, r: 260 + 220 * Math.cos(t * 0.05), w: 0.06, phase: 1.9, flags: 0x0f },
    ];
    for (const c of list) {
      const a = c.phase + t * c.w;
      const pos = offsetM(this.home, Math.cos(a) * c.r, Math.sin(a) * c.r);
      const heading = ((a / DEG) + 90 + 360) % 360;
      this.send('ADSB_VEHICLE', {
        ICAO_address: c.icao || 0xfffff0, lat: Math.round(pos.latDeg * 1e7), lon: Math.round(pos.lonDeg * 1e7),
        altitude: Math.round((this.home.altMslM + c.alt) * 1000), altitude_type: 1, heading: Math.round(heading * 100) % 36000,
        hor_velocity: Math.round(c.r * c.w * 100), ver_velocity: 0, flags: c.flags, squawk: 0, callsign: c.callsign,
        emitter_type: c.emitter, tslc: 0,
      });
    }
  }

  private text(severity: number, text: string): void {
    this.send('STATUSTEXT', { severity, text });
  }

  private ack(command: number, result: number): void {
    this.send('COMMAND_ACK', { command, result });
  }

  private sendHome(): void {
    this.send('HOME_POSITION', {
      latitude: Math.round(this.home.latDeg * 1e7), longitude: Math.round(this.home.lonDeg * 1e7),
      altitude: Math.round(this.home.altMslM * 1000), q: [1, 0, 0, 0],
    });
  }

  // ───────────────────────── 수신 ─────────────────────────

  private rtcm: { seq: number; parts: number[][] } = { seq: -1, parts: [] };
  private rtcmAtMs = 0;
  /** 보정 신호 조각을 모아 검사값까지 맞으면 RTK 로 본다 (실제 수신기가 하듯 조각이 빠지면 버린다) */
  private onRtcm(f: Fields): void {
    const flags = n(f, 'flags');
    const data = (f.data as number[]).slice(0, n(f, 'len'));
    const whole = (bytes: number[]): void => { if (splitGnss(Uint8Array.from(bytes)).parts.some((p) => p.kind === 'rtcm')) this.rtcmAtMs = Date.now(); };
    if (!(flags & 1)) return whole(data);
    const seq = flags >> 3;
    const at = (flags >> 1) & 3;
    if (at === 0) this.rtcm = { seq, parts: [] };
    if (seq !== this.rtcm.seq || at !== this.rtcm.parts.length) { this.rtcm = { seq: -1, parts: [] }; return; }
    this.rtcm.parts.push(data);
    if (data.length < 180 || at === 3) whole(this.rtcm.parts.flat());
  }

  private onPacket(p: MavPacket): void {
    const f = p.fields;
    if (p.name === 'HEARTBEAT') {
      if (n(f, 'type') === MAV.TYPE.GCS) this.lastGcsHeartbeatMs = Date.now();
      return;
    }
    if ('target_system' in f && n(f, 'target_system') !== this.opt.sysId && n(f, 'target_system') !== 0) return;

    switch (p.name) {
      case 'GPS_RTCM_DATA': this.onRtcm(f); break;
      case 'COMMAND_LONG': this.onCommandLong(f); break;
      case 'COMMAND_INT': this.onCommandInt(f); break;
      case 'SET_MODE': this.setMode(this.fromWire(n(f, 'custom_mode'))); break;
      case 'PARAM_REQUEST_READ': {
        const name = String(f.param_id ?? '').trim();
        const at = n(f, 'param_index');
        if (this.params.has(name)) this.sendParam(name);
        else if (at >= 0) {
          const byIndex = [...this.params.keys()][at];
          if (byIndex) this.sendParam(byIndex);
        }
        break;
      }
      case 'PARAM_REQUEST_LIST':
        for (const name of this.params.keys()) this.sendParam(name);
        break;
      case 'PARAM_SET': {
        const name = String(f.param_id ?? '').trim();
        if (!this.params.has(name)) break;
        this.params.set(name, n(f, 'param_value'));
        this.sendParam(name);
        break;
      }
      case 'SET_POSITION_TARGET_LOCAL_NED':
        if (this.mode === MODE.GUIDED && this.armed && this.alt > 1) {
          this.guidedTarget = null;
          this.velTarget = {
            vn: clamp(n(f, 'vx'), -this.p.cruiseMs, this.p.cruiseMs), ve: clamp(n(f, 'vy'), -this.p.cruiseMs, this.p.cruiseMs),
            vz: clamp(-n(f, 'vz'), -2.5, this.p.climbMs), yawRate: n(f, 'yaw_rate') / DEG, atMs: Date.now(),
          };
        }
        break;
      case 'MISSION_COUNT': this.onMissionCount(n(f, 'count')); break;
      case 'MISSION_ITEM_INT': this.onMissionItem(f); break;
      case 'MISSION_REQUEST_LIST':
        this.send('MISSION_COUNT', { count: this.mission.length, target_system: p.sysId, target_component: p.compId });
        break;
      case 'MISSION_REQUEST_INT':
      case 'MISSION_REQUEST': {
        const item = this.mission[n(f, 'seq')];
        if (item) this.send('MISSION_ITEM_INT', { ...item, target_system: p.sysId, target_component: p.compId });
        else this.send('MISSION_ACK', { type: 13, target_system: p.sysId, target_component: p.compId });
        break;
      }
      default: break;
    }
  }

  private onCommandLong(f: Fields): void {
    const command = n(f, 'command');
    const R = MAV.RESULT;
    switch (command) {
      case MAV.CMD.COMPONENT_ARM_DISARM:
        if (n(f, 'param1') >= 0.5) {
          if (!this.armed) {
            if (this.batteryPct < 10) {
              this.text(3, 'Arm: Battery below minimum');
              return this.ack(command, R.FAILED);
            }
            if (this.mode !== MODE.GUIDED && this.mode !== MODE.LOITER && this.mode !== MODE.STABILIZE) {
              this.text(3, 'Arm: Mode not armable');
              return this.ack(command, R.FAILED);
            }
            this.armed = true;
            this.armedAtMs = Date.now();
            // 시동 위치가 홈이 된다
            const here = offsetM(this.home, this.north, this.east);
            this.home = { ...here, altMslM: this.home.altMslM };
            this.north = 0;
            this.east = 0;
            this.sendHome();
            this.text(6, 'Arming motors');
          }
          return this.ack(command, R.ACCEPTED);
        }
        if (this.armed && this.alt > 0.5 && n(f, 'param2') !== 21196) {
          this.text(3, 'Disarm: Not landed');
          return this.ack(command, R.FAILED);
        }
        this.disarm();
        return this.ack(command, R.ACCEPTED);

      case MAV.CMD.NAV_TAKEOFF:
        if (!this.armed || this.mode !== MODE.GUIDED) {
          this.text(3, 'Takeoff: Need GUIDED mode and armed');
          return this.ack(command, R.FAILED);
        }
        this.guidedTarget = { north: this.north, east: this.east, alt: Math.max(2, n(f, 'param7')) };
        return this.ack(command, R.ACCEPTED);

      case MAV.CMD.NAV_RETURN_TO_LAUNCH:
        return this.ack(command, this.setMode(MODE.RTL) ? R.ACCEPTED : R.FAILED);
      case MAV.CMD.NAV_LAND:
        return this.ack(command, this.setMode(MODE.LAND) ? R.ACCEPTED : R.FAILED);
      case MAV.CMD.DO_SET_MODE:
        return this.ack(command, this.setMode(this.fromWire(n(f, 'param2'))) ? R.ACCEPTED : R.FAILED);

      case MAV.CMD.MISSION_START:
        if (!this.armed) {
          this.text(3, 'Mission start: Not armed');
          return this.ack(command, R.FAILED);
        }
        if (this.mission.length < 2) {
          this.text(3, 'Mission start: No mission');
          return this.ack(command, R.FAILED);
        }
        this.missionIndex = 1;
        this.jumpCounts.clear();
        this.mode = MODE.AUTO;
        return this.ack(command, R.ACCEPTED);

      case MAV.CMD.SET_MESSAGE_INTERVAL:
        return this.ack(command, R.ACCEPTED);
      case MAV.CMD.REQUEST_MESSAGE:
        if (n(f, 'param1') === 242) {
          this.sendHome();
          return this.ack(command, R.ACCEPTED);
        }
        return this.ack(command, R.UNSUPPORTED);
      case MAV.CMD.DO_CHANGE_SPEED: {
        const s = n(f, 'param2');
        if (!(s > 0.5 && s <= this.maxSpeedMs)) {
          this.text(3, 'Speed: out of range');
          return this.ack(command, R.FAILED);
        }
        this.p = { ...this.p, cruiseMs: s };
        this.params.set('WPNAV_SPEED', s * 100);
        return this.ack(command, R.ACCEPTED);
      }
      case MAV.CMD.DO_SET_ROI_NONE:
        this.roi = null;
        return this.ack(command, R.ACCEPTED);
      case MAV.CMD.DO_GIMBAL_MANAGER_PITCHYAW:
        this.gimbal = { pitch: n(f, 'param1'), yaw: n(f, 'param2') };
        return this.ack(command, R.ACCEPTED);
      case MAV.CMD.IMAGE_START_CAPTURE:
        this.photos += 1;
        this.text(6, `Camera: photo ${this.photos}`);
        return this.ack(command, R.ACCEPTED);
      case MAV.CMD.VIDEO_START_CAPTURE:
      case MAV.CMD.VIDEO_STOP_CAPTURE:
      case MAV.CMD.SET_CAMERA_ZOOM:
      case MAV.CMD.DO_SET_SERVO:
      case MAV.CMD.DO_SET_RELAY:
      case MAV.CMD.DO_GRIPPER:
        return this.ack(command, R.ACCEPTED);
      case MAV.CMD.DO_VTOL_TRANSITION:
        if (this.p.mavType !== 20) return this.ack(command, R.UNSUPPORTED);
        return this.ack(command, R.ACCEPTED);
      case MAV.CMD.DO_SET_MISSION_CURRENT: {
        const seq = Math.round(n(f, 'param1'));
        if (!(seq >= 1 && seq < this.mission.length)) return this.ack(command, R.FAILED);
        this.missionIndex = seq;
        return this.ack(command, R.ACCEPTED);
      }
      case MAV.CMD.ACCELCAL_VEHICLE_POS: {
        if (!this.accelStep || n(f, 'param1') !== this.accelStep) return;
        if (this.accelStep < 6) {
          this.accelStep += 1;
          return this.send('COMMAND_LONG', { target_system: 255, target_component: 0, command: MAV.CMD.ACCELCAL_VEHICLE_POS, param1: this.accelStep });
        }
        this.accelStep = 0;
        this.params.set('INS_ACCOFFS_X', 0.012); this.params.set('INS_ACCOFFS_Y', -0.02); this.params.set('INS_ACCOFFS_Z', 0.05);
        this.text(6, 'Calibration successful');
        return this.send('COMMAND_LONG', { target_system: 255, target_component: 0, command: MAV.CMD.ACCELCAL_VEHICLE_POS, param1: 16777215 });
      }
      case MAV.CMD.DO_START_MAG_CAL:
        if (this.armed) return this.ack(command, R.FAILED);
        this.magCal = { startMs: Date.now(), autosave: n(f, 'param3') === 1, sentPct: -1, reported: false };
        return this.ack(command, R.ACCEPTED);
      case MAV.CMD.DO_ACCEPT_MAG_CAL:
        if (!this.magCal?.reported) return this.ack(command, R.FAILED);
        this.saveMag();
        return this.ack(command, R.ACCEPTED);
      case MAV.CMD.DO_CANCEL_MAG_CAL:
        this.magCal = null;
        return this.ack(command, R.ACCEPTED);
      case MAV.CMD.DO_MOTOR_TEST:
        if (this.armed) return this.ack(command, R.FAILED);
        this.text(6, `Motor test: ${n(f, 'param1')}`);
        return this.ack(command, R.ACCEPTED);
      case MAV.CMD.PREFLIGHT_CALIBRATION:
        if (this.armed) return this.ack(command, R.FAILED);
        if (n(f, 'param5') === 1) {
          // 6면 보정: 놓을 자세를 차례로 요구한다
          this.accelStep = 1;
          this.ack(command, R.ACCEPTED);
          this.text(6, 'Place vehicle level and press any key.');
          return this.send('COMMAND_LONG', { target_system: 255, target_component: 0, command: MAV.CMD.ACCELCAL_VEHICLE_POS, param1: 1 });
        }
        if (n(f, 'param5') === 4) { for (const a of ['X', 'Y', 'Z']) this.params.set(`INS_ACCOFFS_${a}`, 0.01); }
        this.text(6, 'Calibration successful');
        return this.ack(command, R.ACCEPTED);
      default:
        return this.ack(command, R.UNSUPPORTED);
    }
  }

  /** 받은 임무 장비 명령 (시험에서 확인한다) */
  get payload(): { roi: { latDeg: number; lonDeg: number } | null; gimbal: { pitch: number; yaw: number }; photos: number } {
    return { roi: this.roi, gimbal: this.gimbal, photos: this.photos };
  }

  private rc = [1500, 1500, 1100, 1500, 1800, 1500, 1500, 1500];
  private accelStep = 0;
  private magCal: { startMs: number; autosave: boolean; sentPct: number; reported: boolean } | null = null;
  private saveMag(): void {
    this.params.set('COMPASS_OFS_X', 42); this.params.set('COMPASS_OFS_Y', -17); this.params.set('COMPASS_OFS_Z', 88);
    this.magCal = null;
  }
  /** 나침반 보정 흉내: 4초에 걸쳐 진행률을 올리고 결과를 알린다 */
  private tickMagCal(): void {
    const m = this.magCal;
    if (!m || m.reported) return;
    const pct = Math.min(100, Math.floor((Date.now() - m.startMs) / 40));
    if (pct !== m.sentPct && pct % 5 === 0) {
      m.sentPct = pct;
      this.send('MAG_CAL_PROGRESS', { compass_id: 0, cal_mask: 1, cal_status: 2, attempt: 1, completion_pct: pct, completion_mask: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], direction_x: 0, direction_y: 0, direction_z: 0 });
    }
    if (pct >= 100) {
      m.reported = true;
      this.send('MAG_CAL_REPORT', { compass_id: 0, cal_mask: 1, cal_status: 4, autosaved: m.autosave ? 1 : 0, fitness: 6.2, ofs_x: 42, ofs_y: -17, ofs_z: 88, diag_x: 1, diag_y: 1, diag_z: 1, offdiag_x: 0, offdiag_y: 0, offdiag_z: 0, orientation_confidence: 0, old_orientation: 0, new_orientation: 0, scale_factor: 1 });
      if (m.autosave) this.saveMag();
    }
  }

  private onCommandInt(f: Fields): void {
    const command = n(f, 'command');
    if (command === MAV.CMD.DO_SET_ROI_LOCATION) {
      this.roi = { latDeg: n(f, 'x') / 1e7, lonDeg: n(f, 'y') / 1e7 };
      return this.ack(command, MAV.RESULT.ACCEPTED);
    }
    if (command !== MAV.CMD.DO_REPOSITION) return this.ack(command, MAV.RESULT.UNSUPPORTED);
    if (!this.armed || this.alt < 1) {
      this.text(3, 'Reposition: Not flying');
      return this.ack(command, MAV.RESULT.FAILED);
    }
    const local = toLocalM(this.home, { latDeg: n(f, 'x') / 1e7, lonDeg: n(f, 'y') / 1e7 });
    this.mode = MODE.GUIDED;
    this.guidedTarget = { north: local.northM, east: local.eastM, alt: n(f, 'z') };
    this.ack(command, MAV.RESULT.ACCEPTED);
  }

  private setMode(mode: number): boolean {
    // 수직이착륙 고정익에는 BRAKE 가 없다
    if (!KNOWN_MODES.has(mode) || (mode === MODE.BRAKE && this.opt.kind === 'vtol')) {
      this.text(4, `Flight mode change failed: ${mode}`);
      return false;
    }
    if (mode === this.mode) return true;
    if (mode === MODE.AUTO && this.armed && this.mission.length < 2) {
      this.text(4, 'Flight mode change failed: No mission');
      return false;
    }
    this.mode = mode;
    this.holdAlt = this.alt;
    this.guidedTarget = null;
    this.velTarget = null;
    if (mode === MODE.AUTO && this.missionIndex < 1) this.missionIndex = 1;
    if (mode === MODE.RTL) {
      this.rtlPhase = 'climb';
      this.rtlAlt = Math.max(this.alt, this.param('RTL_ALT') / 100);
    }
    return true;
  }

  private disarm(): void {
    if (!this.armed) return;
    this.armed = false;
    this.vn = this.ve = this.vz = 0;
    this.text(6, 'Disarming motors');
  }

  // ───────────────────────── 임무 수신 ─────────────────────────

  private requestItem(seq: number, attempt = 0): void {
    if (this.rxRetryTimer) clearTimeout(this.rxRetryTimer);
    this.send('MISSION_REQUEST_INT', { seq, target_system: 255, target_component: MAV.COMP.MISSIONPLANNER });
    this.rxRetryTimer = setTimeout(() => {
      if (!this.rxMission || this.rxMission.length !== seq) return;
      if (attempt >= 4) {
        this.rxMission = null;
        return;
      }
      this.requestItem(seq, attempt + 1);
    }, 1000);
  }

  private onMissionCount(count: number): void {
    if (count === 0) {
      this.mission = [];
      this.send('MISSION_ACK', { type: 0 });
      return;
    }
    this.rxMission = [];
    this.rxCount = count;
    this.requestItem(0);
  }

  private onMissionItem(f: Fields): void {
    if (!this.rxMission) return;
    const seq = n(f, 'seq');
    if (seq !== this.rxMission.length) return; // 중복·순서 어긋난 항목은 무시하고 재요청 타이머에 맡긴다
    const command = n(f, 'command');
    const supported: number[] = [MAV.CMD.NAV_WAYPOINT, MAV.CMD.NAV_PAYLOAD_PLACE, MAV.CMD.NAV_TAKEOFF, MAV.CMD.NAV_RETURN_TO_LAUNCH, MAV.CMD.NAV_LAND, MAV.CMD.DO_JUMP];
    let error = -1;
    if (!supported.includes(command)) error = 3;
    else if (seq > 0 && command !== MAV.CMD.DO_JUMP && (n(f, 'z') > 1000 || n(f, 'z') < 0)) error = 12; // 고도 범위 밖
    if (error >= 0) {
      if (this.rxRetryTimer) clearTimeout(this.rxRetryTimer);
      this.rxMission = null;
      this.send('MISSION_ACK', { type: error });
      return;
    }
    this.rxMission.push({ ...f });
    if (this.rxMission.length < this.rxCount) {
      this.requestItem(this.rxMission.length);
      return;
    }
    if (this.rxRetryTimer) clearTimeout(this.rxRetryTimer);
    this.mission = this.rxMission;
    this.rxMission = null;
    if (this.mode !== MODE.AUTO) this.missionIndex = 0;
    else this.missionIndex = clamp(this.missionIndex, 1, this.mission.length - 1);
    this.jumpCounts.clear();
    this.send('MISSION_ACK', { type: 0 });
  }

  // ───────────────────────── 비행 ─────────────────────────

  private tick(): void {
    const now = Date.now();
    let remaining = clamp((now - this.lastStepMs) / 1000, 0, 0.5);
    this.lastStepMs = now;
    while (remaining > 1e-4) {
      const dt = Math.min(0.02, remaining);
      this.step(dt, now);
      remaining -= dt;
    }
    this.telemetry(now);
  }

  /** 목표 지점으로 가기 위한 수평 속도·상승률 */
  private flyTo(tn: number, te: number, talt: number, speed: number, stopAtTarget: boolean): { vn: number; ve: number; vz: number; dist: number } {
    const dn = tn - this.north;
    const de = te - this.east;
    const dist = Math.hypot(dn, de);
    let v = speed;
    if (stopAtTarget) v = Math.min(speed, Math.sqrt(2 * this.p.accelMs2 * 0.6 * dist));
    if (dist < 0.2) v = 0;
    const k = dist > 1e-6 ? v / dist : 0;
    return { vn: dn * k, ve: de * k, vz: clamp((talt - this.alt) * 0.9, -2.5, 3), dist };
  }

  private step(dt: number, now: number): void {
    let want = { vn: 0, ve: 0, vz: 0 };
    const flying = this.armed;

    if (flying) {
      // 페일세이프: GCS 하트비트 두절, 배터리
      const inFailsafeMode = this.mode === MODE.RTL || this.mode === MODE.LAND;
      // 동작은 기체 설정값을 따른다 (GCS 의 페일세이프 창에서 읽고 바꾸는 바로 그 값)
      const gcsFs = this.param('FS_GCS_ENABLE');
      if (gcsFs > 0 && this.alt > 1 && !inFailsafeMode && this.lastGcsHeartbeatMs > 0 && now - this.lastGcsHeartbeatMs > GCS_FAILSAFE_MS) {
        const land = gcsFs === 5;
        this.setMode(land ? MODE.LAND : MODE.RTL);
        this.text(2, `GCS Failsafe: ${land ? 'LAND' : 'RTL'}`);
      }
      const volt = 14.0 + 2.8 * (this.batteryPct / 100);
      const level = volt < this.param('BATT_CRT_VOLT') ? 'critical' : volt < this.param('BATT_LOW_VOLT') ? 'low' : 'none';
      if (level === 'none') this.battFs = 'none';
      else if (level !== this.battFs && !(this.battFs === 'critical' && level === 'low')) {
        this.battFs = level;
        const act = this.param(level === 'critical' ? 'BATT_FS_CRT_ACT' : 'BATT_FS_LOW_ACT'); // 0 없음, 1 착륙, 2 복귀
        const label = level === 'critical' ? 'Battery critical' : 'Battery low';
        // 지상에서는 알리기만 한다
        if (this.alt <= 0.5) this.text(4, label);
        else if (act === 1 && this.mode !== MODE.LAND) { this.setMode(MODE.LAND); this.text(2, `${label} Failsafe: LAND`); }
        else if (act === 2 && !inFailsafeMode) { this.setMode(MODE.RTL); this.text(2, `${label} Failsafe: RTL`); }
        else this.text(4, label);
      }
      // 기체에 올려 둔 지오펜스: 링크가 끊겨도 기체가 스스로 지킨다
      if (this.param('FENCE_ENABLE') >= 1 && this.alt > 1) {
        const out = Math.hypot(this.north, this.east) > this.param('FENCE_RADIUS') || this.alt > this.param('FENCE_ALT_MAX');
        if (out && !this.fenceBreached && !inFailsafeMode) {
          const land = this.param('FENCE_ACTION') === 2;
          this.setMode(land ? MODE.LAND : MODE.RTL);
          this.text(2, `Fence Breached: ${land ? 'LAND' : 'RTL'}`);
        }
        this.fenceBreached = out;
      } else this.fenceBreached = false;

      switch (this.mode) {
        case MODE.GUIDED:
          if (this.guidedTarget) want = this.flyTo(this.guidedTarget.north, this.guidedTarget.east, this.guidedTarget.alt, this.p.cruiseMs, true);
          else if (this.velTarget && now - this.velTarget.atMs < VELOCITY_TIMEOUT_MS) {
            want = { vn: this.velTarget.vn, ve: this.velTarget.ve, vz: this.velTarget.vz };
            this.holdAlt = this.alt;
          } else want.vz = clamp((this.holdAlt - this.alt) * 0.9, -2.5, 3);
          break;
        case MODE.LOITER:
        case MODE.BRAKE:
        case MODE.STABILIZE:
          want.vz = this.alt > 0.3 ? clamp((this.holdAlt - this.alt) * 0.9, -2.5, 3) : 0;
          break;
        case MODE.AUTO:
          want = this.stepMission();
          break;
        case MODE.RTL:
          want = this.stepRtl();
          break;
        case MODE.LAND:
          want.vz = this.alt > 4 ? -1.5 : -0.6;
          break;
      }

      // 지상에서 이륙하지 않으면 자동 시동 해제
      if (this.alt <= 0.05 && now - this.armedAtMs > 15_000 && want.vz <= 0 && Math.hypot(want.vn, want.ve) < 0.1) this.disarm();
    }

    // 가속 제한
    const dvn = want.vn - this.vn;
    const dve = want.ve - this.ve;
    const dv = Math.hypot(dvn, dve);
    const maxDv = this.p.accelMs2 * dt;
    const scale = dv > maxDv ? maxDv / dv : 1;
    const an = (dvn * scale) / dt;
    const ae = (dve * scale) / dt;
    this.vn += dvn * scale;
    this.ve += dve * scale;
    this.vz += clamp(want.vz - this.vz, -3 * dt, 3 * dt);

    this.north += this.vn * dt;
    this.east += this.ve * dt;
    this.alt += this.vz * dt;
    if (this.alt <= 0) {
      this.alt = 0;
      if (this.vz < 0) this.vz = 0;
      this.vn = this.ve = 0;
      if (this.armed && (this.mode === MODE.LAND || (this.mode === MODE.RTL && this.rtlPhase === 'land'))) this.disarm();
    }

    // 기수는 진행 방향으로
    const speed = Math.hypot(this.vn, this.ve);
    const manual = this.mode === MODE.GUIDED && !this.guidedTarget && this.velTarget && now - this.velTarget.atMs < VELOCITY_TIMEOUT_MS;
    if (manual && this.velTarget) {
      this.yawDeg = (this.yawDeg + this.velTarget.yawRate * dt + 360) % 360;
    } else if (speed > 1) {
      const target = Math.atan2(this.ve, this.vn) / DEG;
      const diff = ((target - this.yawDeg + 540) % 360) - 180;
      this.yawDeg = (this.yawDeg + clamp(diff, -90 * dt, 90 * dt) + 360) % 360;
    }

    // 자세: 가속과 공기 저항을 이기려고 기울인 만큼
    const fn = an + 0.12 * this.vn;
    const fe = ae + 0.12 * this.ve;
    const cy = Math.cos(this.yawDeg * DEG);
    const sy = Math.sin(this.yawDeg * DEG);
    const forward = fn * cy + fe * sy;
    const right = -fn * sy + fe * cy;
    const airborne = this.alt > 0.05;
    const targetPitch = airborne ? -Math.atan2(forward, G) / DEG : 0;
    const targetRoll = airborne ? Math.atan2(right, G) / DEG : 0;
    const blend = 1 - Math.exp(-dt / 0.25);
    this.pitchDeg += (targetPitch - this.pitchDeg) * blend;
    this.rollDeg += (targetRoll - this.rollDeg) * blend;

    if (this.armed && airborne) this.batteryPct = Math.max(0, this.batteryPct - (100 / (this.p.enduranceMin * 60)) * dt);
    this.altOffset += clamp(this.altOffsetTarget - this.altOffset, -3 * dt, 3 * dt);
  }

  private stepMission(): { vn: number; ve: number; vz: number } {
    const hover = { vn: 0, ve: 0, vz: clamp((this.holdAlt - this.alt) * 0.9, -2.5, 3) };
    for (let guard = 0; guard < 8; guard++) {
      const item = this.mission[this.missionIndex];
      if (!item) return hover; // 임무 끝: 제자리 대기
      const command = n(item, 'command');
      if (command === MAV.CMD.NAV_TAKEOFF) {
        const target = n(item, 'z');
        if (this.alt >= target - 0.5) {
          this.advance();
          continue;
        }
        return { vn: 0, ve: 0, vz: clamp((target - this.alt) * 0.9, 0.3, 3) };
      }
      if (command === MAV.CMD.NAV_WAYPOINT) {
        const local = toLocalM(this.home, { latDeg: n(item, 'x') / 1e7, lonDeg: n(item, 'y') / 1e7 });
        const nextItem = this.mission[this.missionIndex + 1];
        const nextCommand = nextItem ? n(nextItem, 'command') : -1;
        const waitS = n(item, 'param1'); // 이 자리에 머무는 시간
        const passThrough = waitS <= 0 && (nextCommand === MAV.CMD.NAV_WAYPOINT || nextCommand === MAV.CMD.DO_JUMP);
        const cmd = this.flyTo(local.northM, local.eastM, n(item, 'z'), this.p.cruiseMs, !passThrough);
        if (cmd.dist < (passThrough ? 12 : 1.5)) {
          if (waitS > 0) {
            if (this.waiting?.seq !== this.missionIndex) this.waiting = { seq: this.missionIndex, until: Date.now() + waitS * 1000 };
            if (Date.now() < this.waiting.until) return cmd;
          }
          this.waiting = null;
          this.send('MISSION_ITEM_REACHED', { seq: this.missionIndex });
          this.advance();
          continue;
        }
        return cmd;
      }
      if (command === MAV.CMD.NAV_PAYLOAD_PLACE) {
        // 짐 내려놓기: 그 자리로 가서 내려가 놓고 다시 올라온다 (param1 = 내려갈 수 있는 최대 거리)
        const local = toLocalM(this.home, { latDeg: n(item, 'x') / 1e7, lonDeg: n(item, 'y') / 1e7 });
        const top = n(item, 'z');
        const low = Math.max(1, top - Math.max(0, n(item, 'param1') - 3));
        if (this.placing?.seq !== this.missionIndex) this.placing = { seq: this.missionIndex, phase: 'go', until: 0 };
        const pl = this.placing;
        if (pl.phase === 'go') {
          const cmd = this.flyTo(local.northM, local.eastM, top, this.p.cruiseMs, true);
          if (cmd.dist >= 1.5) return cmd;
          pl.phase = 'down';
        }
        if (pl.phase === 'down') {
          const cmd = this.flyTo(local.northM, local.eastM, low, 2, true);
          if (this.alt > low + 0.5) return { vn: cmd.vn, ve: cmd.ve, vz: clamp((low - this.alt) * 0.9, -1.5, -0.3) };
          pl.phase = 'drop';
          pl.until = Date.now() + 3000;
          this.text(6, 'Payload released');
        }
        if (pl.phase === 'drop') {
          if (Date.now() < pl.until) return { vn: 0, ve: 0, vz: 0 };
          pl.phase = 'up';
        }
        if (this.alt < top - 0.5) return { vn: 0, ve: 0, vz: clamp((top - this.alt) * 0.9, 0.3, 3) };
        this.placing = null;
        this.send('MISSION_ITEM_REACHED', { seq: this.missionIndex });
        this.advance();
        continue;
      }
      if (command === MAV.CMD.DO_JUMP) {
        const repeat = n(item, 'param2');
        const done = this.jumpCounts.get(this.missionIndex) ?? 0;
        if (repeat < 0 || done < repeat) {
          this.jumpCounts.set(this.missionIndex, done + 1);
          this.missionIndex = clamp(Math.round(n(item, 'param1')), 1, this.mission.length - 1);
        } else {
          this.advance();
        }
        continue;
      }
      if (command === MAV.CMD.NAV_RETURN_TO_LAUNCH) {
        this.setMode(MODE.RTL);
        return hover;
      }
      if (command === MAV.CMD.NAV_LAND) {
        this.setMode(MODE.LAND);
        return hover;
      }
      this.advance();
    }
    return hover;
  }

  private advance(): void {
    this.missionIndex++;
    this.holdAlt = this.alt;
  }

  private stepRtl(): { vn: number; ve: number; vz: number } {
    if (this.rtlPhase === 'climb') {
      if (this.alt >= this.rtlAlt - 0.5) this.rtlPhase = 'return';
      return { vn: 0, ve: 0, vz: clamp((this.rtlAlt - this.alt) * 0.9, 0.3, 3) };
    }
    if (this.rtlPhase === 'return') {
      const cmd = this.flyTo(0, 0, this.rtlAlt, this.p.rtlSpeedMs, true);
      if (cmd.dist < 1) this.rtlPhase = 'land';
      return cmd;
    }
    const cmd = this.flyTo(0, 0, this.alt, 2, true);
    return { vn: cmd.vn, ve: cmd.ve, vz: this.alt > 4 ? -1.5 : -0.6 };
  }

  // ───────────────────────── 텔레메트리 ─────────────────────────

  private telemetry(now: number): void {
    const boot = now - this.bootMs;
    const pos = offsetM(this.home, this.north, this.east);
    const rel = Math.max(0, this.alt + this.altOffset);
    const groundSpeed = Math.hypot(this.vn, this.ve);

    if (now - this.acc.fast >= 50) {
      this.acc.fast = now;
      this.send('ATTITUDE', { time_boot_ms: boot, roll: this.rollDeg * DEG, pitch: this.pitchDeg * DEG, yaw: (((this.yawDeg + 180) % 360) - 180) * DEG });
      this.send('GLOBAL_POSITION_INT', {
        time_boot_ms: boot, lat: Math.round(pos.latDeg * 1e7), lon: Math.round(pos.lonDeg * 1e7),
        alt: Math.round((this.home.altMslM + rel) * 1000), relative_alt: Math.round(rel * 1000),
        vx: Math.round(this.vn * 100), vy: Math.round(this.ve * 100), vz: Math.round(-this.vz * 100),
        hdg: Math.round(this.yawDeg * 100) % 36000,
      });
    }
    if (now - this.acc.hud >= 250) {
      this.acc.hud = now;
      this.send('VFR_HUD', { airspeed: groundSpeed, groundspeed: groundSpeed, alt: this.home.altMslM + rel, climb: this.vz, heading: Math.round(this.yawDeg) % 360, throttle: this.armed ? 50 : 0 });
    }
    this.tickMagCal();
    if (now - this.acc.slow >= 500) {
      this.acc.slow = now;
      // 조종기: 스틱을 놓아 둔 상태 (스로틀만 맨 아래)
      this.send('RC_CHANNELS', { time_boot_ms: boot, chan_raw: [...this.rc, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], chancount: 8, rssi: 200 });
      this.send('EXTENDED_SYS_STATE', { vtol_state: 0, landed_state: this.alt > 0.3 ? 2 : 1 });
      this.send('SYS_STATUS', {
        voltage_battery: Math.round((14.0 + 2.8 * (this.batteryPct / 100)) * 1000), current_battery: this.armed ? 1800 : 50,
        battery_remaining: Math.round(this.batteryPct),
      });
      this.send('GPS_RAW_INT', {
        time_usec: boot * 1000, fix_type: now - this.rtcmAtMs < 5000 ? 6 : 3, lat: Math.round(pos.latDeg * 1e7), lon: Math.round(pos.lonDeg * 1e7),
        alt: Math.round((this.home.altMslM + rel) * 1000), eph: 90, epv: 140, vel: Math.round(groundSpeed * 100),
        cog: Math.round(this.yawDeg * 100) % 36000, satellites_visible: 14,
        h_acc: now - this.rtcmAtMs < 5000 ? 20 : 900, v_acc: 1400,
      });
      // 모의 기체의 진동: 모터가 돌 때만 (바람은 모의 기체가 재지 않는다 → 보내지 않는다)
      const shake = this.armed ? 6 + 3 * Math.sin(now / 900) + Math.min(6, groundSpeed * 0.4) : 0.2;
      this.send('VIBRATION', { time_usec: boot * 1000, vibration_x: shake, vibration_y: shake * 0.9, vibration_z: shake * 1.3, clipping_0: 0, clipping_1: 0, clipping_2: 0 });
    }
    if (now - this.acc.hb >= 1000) {
      this.acc.hb = now;
      this.send('HEARTBEAT', {
        type: this.p.mavType, autopilot: MAV.AUTOPILOT.ARDUPILOTMEGA,
        base_mode: MAV.MODE_FLAG.CUSTOM_MODE_ENABLED | (this.armed ? MAV.MODE_FLAG.SAFETY_ARMED : 0),
        custom_mode: this.toWire(this.mode), system_status: this.armed ? MAV.STATE.ACTIVE : MAV.STATE.STANDBY, mavlink_version: 3,
      });
      if (this.trafficOn) this.sendTraffic(now);
      this.send('MISSION_CURRENT', { seq: this.mode === MODE.AUTO ? this.missionIndex : 0, total: this.mission.length });
      // 거리에 따라 약해지는 신호 세기 (SiK 모뎀 단위)
      const dist = Math.max(10, Math.hypot(this.north, this.east, this.alt));
      const dbm = clamp(-45 - 20 * Math.log10(dist / 10), -110, -40);
      this.send('RADIO_STATUS', { rssi: Math.round((dbm + 127) * 1.9), remrssi: Math.round((dbm + 127) * 1.9), noise: 40, remnoise: 40, txbuf: 100 });
    }
  }
}
