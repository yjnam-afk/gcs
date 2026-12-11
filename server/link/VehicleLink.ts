/**
 * GCS 쪽 MAVLink 링크.
 *
 * UDP로 기체(실기체·SITL·내장 시뮬레이터)의 MAVLink를 받아 기체별 상태로 모으고,
 * 운용자 명령을 MAVLink 명령·임무 프로토콜로 바꿔 보낸 뒤 기체 응답(ACK)까지 확인한다.
 * 화면과는 LinkEvent / command() / uploadMission() 으로만 이어진다.
 */
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import type {
  CommandResult,
  GpsFix,
  HomePosition,
  LinkEvent,
  Mission,
  MissionItem,
  SourceInfo,
  StatusSeverity,
  TelemetryFrame,
  VehicleCommand,
  VehicleInfo, ParamResult, TrafficContact } from '../../src/core/types.ts';
import { decodeAll, encode, type Fields, type MavPacket } from '../mavlink/codec.ts';
import { MAV } from '../mavlink/defs.ts';
import { autopilotName, modeName, modeNumber, vehicleTypeName } from './modes.ts';

export interface LinkOptions {
  udpPort: number;
  bindAddress: string;
  gcsSysId: number;
  simulated: boolean;
  video?: boolean;
  detector?: boolean;
}

interface Remote {
  address: string;
  port: number;
}

interface Vehicle {
  sysId: number;
  compId: number;
  remote: Remote;
  autopilot: number;
  type: number;
  customMode: number;
  armed: boolean;
  hasPos: boolean;
  hasAtt: boolean;
  hasVfr: boolean;
  latDeg: number;
  lonDeg: number;
  altMslM: number;
  altRelM: number;
  vxMs: number;
  vyMs: number;
  vzMs: number;
  rollDeg: number;
  pitchDeg: number;
  yawDeg: number;
  groundSpeedMs: number;
  climbRateMs: number;
  batteryPct: number | null;
  batteryV: number;
  gpsFix: GpsFix;
  gpsSats: number;
  gpsHdop: number;
  rssiDbm: number | null;
  missionSeq: number;
  home: HomePosition | null;
  homeFromVehicle: boolean;
  mission: Mission | null;
  /** ArduPilot 은 임무 0번이 홈이라 화면 순번과 1 차이가 난다 */
  missionSeqOffset: number;
  dirty: boolean;
  frameSeq: number;
  lastRxSeq: number;
  rxCount: number;
  rxLost: number;
  lossPct: number;
  lastStatusText: { timeMs: number; text: string } | null;
  missionBusy: boolean;
}

interface Waiter {
  sysId: number;
  test: (p: MavPacket) => boolean;
  resolve: (p: MavPacket | null) => void;
  timer: NodeJS.Timeout;
}

const GPS_FIX: GpsFix[] = ['NO_GPS', 'NO_FIX', '2D', '3D', 'DGPS', 'RTK_FLOAT', 'RTK_FIXED'];
const RAD = 180 / Math.PI;

/** ADS-B emitter type */
const EMITTER: Record<number, string> = {
  0: '종류 미상', 1: '경량 항공기', 2: '소형 항공기', 3: '대형 항공기', 5: '대형 항공기', 7: '헬리콥터',
  9: '글라이더', 10: '기구', 11: '낙하산', 12: '초경량', 14: '무인기', 15: '우주선',
};

const RESULT_TEXT: Record<number, string> = {
  1: '기체가 지금은 실행할 수 없다고 응답함',
  2: '기체가 거부함',
  3: '이 기체가 지원하지 않는 명령',
  4: '기체가 실행에 실패함',
};

const MISSION_ACK_TEXT: Record<number, string> = {
  1: '기체 오류',
  2: '지원하지 않는 좌표 기준',
  3: '지원하지 않는 명령',
  4: '기체 저장 공간 부족',
  5: '잘못된 값',
  13: '순번이 맞지 않음',
  14: '기체가 거부함 (비행 중에는 교체를 받지 않을 수 있음)',
  15: '기체가 전송을 취소함',
};

function num(fields: Fields, key: string): number {
  return fields[key] as number;
}

export class VehicleLink extends EventEmitter {
  readonly options: LinkOptions;
  private socket: dgram.Socket | null = null;
  private vehicles = new Map<number, Vehicle>();
  private waiters: Waiter[] = [];
  private txSeq = 0;
  private timers: NodeJS.Timeout[] = [];

  constructor(options: LinkOptions) {
    super();
    this.options = options;
  }

  get source(): SourceInfo {
    return {
      label: `MAVLink UDP ${this.options.udpPort}`,
      simulated: this.options.simulated,
      gcsSysId: this.options.gcsSysId,
      video: this.options.video ?? false,
      detector: this.options.detector ?? false,
    };
  }

  /** 새로 접속한 화면에 줄 현재 상태 */
  snapshot(): LinkEvent[] {
    const events: LinkEvent[] = [
      { type: 'hello', source: this.source, vehicles: [...this.vehicles.values()].map((v) => this.info(v)) },
    ];
    for (const v of this.vehicles.values()) {
      if (v.mission) events.push({ type: 'mission', sysId: v.sysId, mission: v.mission });
    }
    return events;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: false });
      socket.once('error', reject);
      socket.on('message', (data, rinfo) => this.onDatagram(data, rinfo));
      socket.bind(this.options.udpPort, this.options.bindAddress, () => {
        socket.off('error', reject);
        socket.on('error', (err) => console.error('[link] UDP 오류:', err.message));
        this.socket = socket;
        this.timers.push(setInterval(() => this.sendGcsHeartbeat(), 1000));
        this.timers.push(setInterval(() => this.emitFrames(), 50));
        this.timers.push(setInterval(() => this.updateLoss(), 2000));
        resolve();
      });
    });
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      w.resolve(null);
    }
    this.waiters = [];
    this.socket?.close();
    this.socket = null;
  }

  // ───────────────────────── 수신 ─────────────────────────

  private onDatagram(data: Buffer, rinfo: dgram.RemoteInfo): void {
    for (const p of decodeAll(data)) {
      if (p.sysId === this.options.gcsSysId) continue;
      this.onPacket(p, { address: rinfo.address, port: rinfo.port });
    }
  }

  private onPacket(p: MavPacket, remote: Remote): void {
    let v = this.vehicles.get(p.sysId);
    if (!v) {
      // 기체는 하트비트로만 등록한다 (GCS·주변 장치의 하트비트는 제외)
      if (p.name !== 'HEARTBEAT') return;
      const type = num(p.fields, 'type');
      const autopilot = num(p.fields, 'autopilot');
      if (type === MAV.TYPE.GCS || autopilot === MAV.AUTOPILOT.INVALID) return;
      v = this.addVehicle(p, remote);
    }
    if (p.compId === v.compId) {
      v.remote = remote;
      this.countLoss(v, p.seq);
    }
    this.apply(v, p);
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      const w = this.waiters[i];
      if (w.sysId === p.sysId && w.test(p)) {
        this.waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(p);
      }
    }
  }

  private addVehicle(p: MavPacket, remote: Remote): Vehicle {
    const autopilot = num(p.fields, 'autopilot');
    const v: Vehicle = {
      sysId: p.sysId, compId: p.compId, remote,
      autopilot, type: num(p.fields, 'type'), customMode: 0, armed: false,
      hasPos: false, hasAtt: false, hasVfr: false,
      latDeg: 0, lonDeg: 0, altMslM: 0, altRelM: 0, vxMs: 0, vyMs: 0, vzMs: 0,
      rollDeg: 0, pitchDeg: 0, yawDeg: 0, groundSpeedMs: 0, climbRateMs: 0,
      batteryPct: null, batteryV: 0, gpsFix: 'NO_GPS', gpsSats: 0, gpsHdop: 99.99, rssiDbm: null,
      missionSeq: -1, home: null, homeFromVehicle: false, mission: null,
      missionSeqOffset: autopilot === MAV.AUTOPILOT.ARDUPILOTMEGA ? 1 : 0,
      dirty: false, frameSeq: 0, lastRxSeq: -1, rxCount: 0, rxLost: 0, lossPct: 0,
      lastStatusText: null, missionBusy: false,
    };
    this.vehicles.set(v.sysId, v);
    console.log(`[link] 기체 ${v.sysId} 연결 (${autopilotName(autopilot)}, ${vehicleTypeName(v.type)}) ← ${remote.address}:${remote.port}`);
    this.emitEvent({ type: 'vehicle', vehicle: this.info(v) });
    void this.onVehicleConnected(v);
    return v;
  }

  /** 연결 직후: 메시지 주기 요청 → 홈 요청 → 기체에 저장된 임무 읽기 */
  private async onVehicleConnected(v: Vehicle): Promise<void> {
    const intervals: Array<[number, number]> = [
      [30, 50_000], // ATTITUDE 20 Hz
      [33, 50_000], // GLOBAL_POSITION_INT 20 Hz
      [74, 250_000], // VFR_HUD 4 Hz
      [1, 500_000], // SYS_STATUS 2 Hz
      [24, 500_000], // GPS_RAW_INT 2 Hz
      [42, 1_000_000], // MISSION_CURRENT 1 Hz
    ];
    for (const [msgId, us] of intervals) {
      this.sendTo(v, 'COMMAND_LONG', {
        target_system: v.sysId, target_component: v.compId,
        command: MAV.CMD.SET_MESSAGE_INTERVAL, param1: msgId, param2: us,
      });
    }
    this.requestHome(v);
    const downloaded = await this.downloadMission(v);
    if (downloaded && downloaded.items.length > 0) {
      v.mission = downloaded;
      this.emitEvent({ type: 'mission', sysId: v.sysId, mission: downloaded });
    }
  }

  private requestHome(v: Vehicle): void {
    this.sendTo(v, 'COMMAND_LONG', {
      target_system: v.sysId, target_component: v.compId,
      command: MAV.CMD.REQUEST_MESSAGE, param1: 242,
    });
  }

  private countLoss(v: Vehicle, seq: number): void {
    if (v.lastRxSeq >= 0) {
      const gap = (seq - v.lastRxSeq - 1) & 0xff;
      // 큰 간격은 재시작·순서 뒤바뀜으로 보고 세지 않는다
      if (gap < 100) v.rxLost += gap;
    }
    v.lastRxSeq = seq;
    v.rxCount++;
  }

  private updateLoss(): void {
    for (const v of this.vehicles.values()) {
      const total = v.rxCount + v.rxLost;
      v.lossPct = total > 0 ? (v.rxLost / total) * 100 : 0;
      v.rxCount = 0;
      v.rxLost = 0;
    }
  }

  private apply(v: Vehicle, p: MavPacket): void {
    const f = p.fields;
    switch (p.name) {
      case 'HEARTBEAT': {
        if (p.compId !== v.compId) return;
        const wasArmed = v.armed;
        v.customMode = num(f, 'custom_mode');
        v.armed = (num(f, 'base_mode') & MAV.MODE_FLAG.SAFETY_ARMED) !== 0;
        v.type = num(f, 'type');
        if (v.armed && !wasArmed) this.requestHome(v);
        v.dirty = true;
        break;
      }
      case 'GLOBAL_POSITION_INT':
        v.latDeg = num(f, 'lat') / 1e7;
        v.lonDeg = num(f, 'lon') / 1e7;
        v.altMslM = num(f, 'alt') / 1000;
        v.altRelM = num(f, 'relative_alt') / 1000;
        v.vxMs = num(f, 'vx') / 100;
        v.vyMs = num(f, 'vy') / 100;
        v.vzMs = num(f, 'vz') / 100;
        v.hasPos = true;
        v.dirty = true;
        // 기체가 홈을 알려 주지 않으면 시동 전 지상 위치를 홈으로 본다
        if (!v.homeFromVehicle && !v.armed && (v.latDeg !== 0 || v.lonDeg !== 0)) {
          const changed = !v.home || Math.abs(v.home.latDeg - v.latDeg) > 1e-6 || Math.abs(v.home.lonDeg - v.lonDeg) > 1e-6;
          if (changed) {
            v.home = { latDeg: v.latDeg, lonDeg: v.lonDeg, altMslM: v.altMslM - v.altRelM };
            this.emitEvent({ type: 'vehicle', vehicle: this.info(v) });
          }
        }
        break;
      case 'ATTITUDE':
        v.rollDeg = num(f, 'roll') * RAD;
        v.pitchDeg = num(f, 'pitch') * RAD;
        v.yawDeg = ((num(f, 'yaw') * RAD) % 360 + 360) % 360;
        v.hasAtt = true;
        v.dirty = true;
        break;
      case 'VFR_HUD':
        v.groundSpeedMs = num(f, 'groundspeed');
        v.climbRateMs = num(f, 'climb');
        v.hasVfr = true;
        break;
      case 'SYS_STATUS': {
        const pct = num(f, 'battery_remaining');
        v.batteryPct = pct < 0 ? null : pct;
        v.batteryV = num(f, 'voltage_battery') / 1000;
        break;
      }
      case 'GPS_RAW_INT': {
        v.gpsFix = GPS_FIX[Math.min(num(f, 'fix_type'), 6)] ?? 'NO_FIX';
        const sats = num(f, 'satellites_visible');
        v.gpsSats = sats === 255 ? 0 : sats;
        const eph = num(f, 'eph');
        v.gpsHdop = eph === 65535 ? 99.99 : eph / 100;
        break;
      }
      case 'RADIO_STATUS': {
        const rssi = num(f, 'rssi');
        // SiK 계열 모뎀 환산식
        v.rssiDbm = rssi === 255 ? null : Math.round(rssi / 1.9 - 127);
        break;
      }
      case 'MISSION_CURRENT':
        v.missionSeq = num(f, 'seq') - v.missionSeqOffset;
        break;
      case 'HOME_POSITION':
        v.home = { latDeg: num(f, 'latitude') / 1e7, lonDeg: num(f, 'longitude') / 1e7, altMslM: num(f, 'altitude') / 1000 };
        v.homeFromVehicle = true;
        this.emitEvent({ type: 'vehicle', vehicle: this.info(v) });
        break;
      case 'ADSB_VEHICLE': {
        const flags = num(f, 'flags');
        if (!(flags & 1)) break; // 좌표가 없는 보고는 쓸 수 없다
        const callsign = flags & 16 ? String(f.callsign ?? '').trim() : '';
        this.emitEvent({
          type: 'traffic',
          contact: {
            id: num(f, 'ICAO_address').toString(16).toUpperCase().padStart(6, '0'), callsign,
            latDeg: num(f, 'lat') / 1e7, lonDeg: num(f, 'lon') / 1e7, altMslM: num(f, 'altitude') / 1000,
            headingDeg: num(f, 'heading') / 100, speedMs: num(f, 'hor_velocity') / 100, climbMs: num(f, 'ver_velocity') / 100,
            squawk: flags & 32 ? num(f, 'squawk') : null, emitter: EMITTER[num(f, 'emitter_type')] ?? '종류 미상',
            source: 'adsb', timeMs: Date.now(),
          },
        });
        break;
      }
      case 'STATUSTEXT': {
        const sev = num(f, 'severity');
        const severity: StatusSeverity = sev <= 2 ? 'emergency' : sev <= 4 ? 'warning' : 'info';
        const text = String(f.text);
        v.lastStatusText = { timeMs: Date.now(), text };
        this.emitEvent({ type: 'statustext', sysId: v.sysId, status: { timeMs: Date.now(), severity, text } });
        break;
      }
      default:
        break;
    }
  }

  private emitFrames(): void {
    const now = Date.now();
    for (const v of this.vehicles.values()) {
      if (!v.dirty || !v.hasPos || !v.hasAtt) continue;
      v.dirty = false;
      const frame: TelemetryFrame = {
        seq: v.frameSeq++, timeMs: now, sysId: v.sysId,
        latDeg: v.latDeg, lonDeg: v.lonDeg, altMslM: v.altMslM, altRelM: v.altRelM,
        rollDeg: v.rollDeg, pitchDeg: v.pitchDeg, yawDeg: v.yawDeg,
        groundSpeedMs: v.hasVfr ? v.groundSpeedMs : Math.hypot(v.vxMs, v.vyMs),
        climbRateMs: v.hasVfr ? v.climbRateMs : -v.vzMs,
        batteryPct: v.batteryPct, batteryV: v.batteryV,
        mode: modeName(v.autopilot, v.type, v.customMode), armed: v.armed,
        gpsFix: v.gpsFix, gpsSats: v.gpsSats, gpsHdop: v.gpsHdop,
        rssiDbm: v.rssiDbm, linkLossPct: v.lossPct,
        missionSeq: v.missionSeq,
      };
      this.emitEvent({ type: 'frame', frame });
    }
  }

  private info(v: Vehicle): VehicleInfo {
    return { sysId: v.sysId, autopilot: autopilotName(v.autopilot), vehicleType: vehicleTypeName(v.type), home: v.home };
  }

  private emitEvent(event: LinkEvent): void {
    this.emit('event', event);
  }

  // ───────────────────────── 송신 ─────────────────────────

  private sendTo(v: Vehicle, name: string, fields: Fields): void {
    if (!this.socket) return;
    const bytes = encode(name, fields, this.options.gcsSysId, MAV.COMP.MISSIONPLANNER, this.txSeq++);
    this.socket.send(bytes, v.remote.port, v.remote.address);
  }

  private sendGcsHeartbeat(): void {
    for (const v of this.vehicles.values()) {
      this.sendTo(v, 'HEARTBEAT', {
        type: MAV.TYPE.GCS, autopilot: MAV.AUTOPILOT.INVALID, base_mode: 0, custom_mode: 0,
        system_status: MAV.STATE.ACTIVE, mavlink_version: 3,
      });
    }
  }

  private waitFor(sysId: number, test: (p: MavPacket) => boolean, timeoutMs: number): Promise<MavPacket | null> {
    return new Promise((resolve) => {
      const waiter: Waiter = {
        sysId, test, resolve,
        timer: setTimeout(() => {
          const i = this.waiters.indexOf(waiter);
          if (i >= 0) this.waiters.splice(i, 1);
          resolve(null);
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  /** COMMAND_LONG 을 보내고 COMMAND_ACK 를 기다린다. 응답이 없으면 confirmation 을 올려 재전송한다 */
  private async commandLong(v: Vehicle, command: number, params: number[]): Promise<number | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const ack = this.waitFor(v.sysId, (p) => p.name === 'COMMAND_ACK' && num(p.fields, 'command') === command, 1200);
      this.sendTo(v, 'COMMAND_LONG', {
        target_system: v.sysId, target_component: v.compId, command, confirmation: attempt,
        param1: params[0] ?? 0, param2: params[1] ?? 0, param3: params[2] ?? 0, param4: params[3] ?? 0,
        param5: params[4] ?? 0, param6: params[5] ?? 0, param7: params[6] ?? 0,
      });
      let p = await ack;
      while (p && num(p.fields, 'result') === MAV.RESULT.IN_PROGRESS) {
        p = await this.waitFor(v.sysId, (q) => q.name === 'COMMAND_ACK' && num(q.fields, 'command') === command, 5000);
      }
      if (p) return num(p.fields, 'result');
    }
    return null;
  }

  private toResult(v: Vehicle, label: string, result: number | null, sentAtMs: number): CommandResult {
    if (result === MAV.RESULT.ACCEPTED) return { ok: true };
    const base = result === null ? '기체 응답 없음 (3회 전송)' : RESULT_TEXT[result] ?? `결과 코드 ${result}`;
    // 거부 사유는 보통 STATUSTEXT 로 함께 온다 (예: 시동 전 점검 실패 항목)
    const reason = v.lastStatusText && v.lastStatusText.timeMs >= sentAtMs ? ` — ${v.lastStatusText.text}` : '';
    return { ok: false, message: `${label}: ${base}${reason}` };
  }

  private async setMode(v: Vehicle, name: string): Promise<CommandResult> {
    const mode = modeNumber(v.autopilot, v.type, name);
    if (mode === null) return { ok: false, message: `모드 변경: 이 기체에 ${name} 모드가 없음` };
    if (v.customMode === mode) return { ok: true };
    const reached = (): Promise<MavPacket | null> =>
      this.waitFor(v.sysId, (p) => p.name === 'HEARTBEAT' && p.compId === v.compId && num(p.fields, 'custom_mode') === mode, 2500);

    const result = await this.commandLong(v, MAV.CMD.DO_SET_MODE, [MAV.MODE_FLAG.CUSTOM_MODE_ENABLED, mode]);
    if (result === MAV.RESULT.ACCEPTED) {
      await reached();
      return { ok: true };
    }
    if (result !== null && result !== MAV.RESULT.UNSUPPORTED) {
      return { ok: false, message: `모드 변경(${name}): ${RESULT_TEXT[result] ?? result}` };
    }
    // 명령 방식을 모르는 기체는 SET_MODE 메시지로 다시 시도하고 하트비트로 확인한다
    for (let attempt = 0; attempt < 2; attempt++) {
      const wait = reached();
      this.sendTo(v, 'SET_MODE', { target_system: v.sysId, base_mode: MAV.MODE_FLAG.CUSTOM_MODE_ENABLED, custom_mode: mode });
      if (await wait) return { ok: true };
    }
    return { ok: false, message: `모드 변경(${name}): 기체 모드가 바뀌지 않음` };
  }

  private async arm(v: Vehicle, arm: boolean): Promise<CommandResult> {
    const sent = Date.now();
    const result = await this.commandLong(v, MAV.CMD.COMPONENT_ARM_DISARM, [arm ? 1 : 0]);
    return this.toResult(v, arm ? '시동' : '시동 해제', result, sent);
  }

  /** 운용자 명령 하나를 실행하고 기체 응답까지 확인해 돌려준다 */
  async command(sysId: number, cmd: VehicleCommand): Promise<CommandResult> {
    const v = this.vehicles.get(sysId);
    if (!v) return { ok: false, message: `기체 ${sysId} 가 연결되어 있지 않음` };
    const ardupilot = v.autopilot === MAV.AUTOPILOT.ARDUPILOTMEGA;
    const sent = Date.now();
    const inAir = v.armed && v.altRelM > 1;

    switch (cmd.type) {
      case 'ARM':
        return this.arm(v, true);
      case 'DISARM':
        return this.arm(v, false);
      case 'SET_MODE':
        return this.setMode(v, cmd.mode);
      case 'HOLD':
        return this.setMode(v, ardupilot ? 'LOITER' : 'HOLD');
      case 'TAKEOFF': {
        if (ardupilot) {
          const m = await this.setMode(v, 'GUIDED');
          if (!m.ok) return m;
        }
        if (!v.armed) {
          const a = await this.arm(v, true);
          if (!a.ok) return a;
        }
        const r = await this.commandLong(v, MAV.CMD.NAV_TAKEOFF, [0, 0, 0, NaN, NaN, NaN, cmd.altRelM]);
        return this.toResult(v, '이륙', r, sent);
      }
      case 'START_MISSION': {
        if (inAir) return this.setMode(v, 'AUTO');
        if (ardupilot) {
          const m = await this.setMode(v, 'GUIDED');
          if (!m.ok) return m;
        }
        if (!v.armed) {
          const a = await this.arm(v, true);
          if (!a.ok) return a;
        }
        const r = await this.commandLong(v, MAV.CMD.MISSION_START, [0, 0]);
        return this.toResult(v, '임무 시작', r, sent);
      }
      case 'RTL': {
        const r = await this.commandLong(v, MAV.CMD.NAV_RETURN_TO_LAUNCH, []);
        if (r === MAV.RESULT.UNSUPPORTED || r === null) return this.setMode(v, 'RTL');
        return this.toResult(v, '복귀', r, sent);
      }
      case 'LAND': {
        const r = await this.commandLong(v, MAV.CMD.NAV_LAND, []);
        if (r === MAV.RESULT.UNSUPPORTED || r === null) return this.setMode(v, 'LAND');
        return this.toResult(v, '착륙', r, sent);
      }
      case 'GOTO': {
        if (ardupilot) {
          const m = await this.setMode(v, 'GUIDED');
          if (!m.ok) return m;
        }
        const ack = this.waitFor(v.sysId, (p) => p.name === 'COMMAND_ACK' && num(p.fields, 'command') === MAV.CMD.DO_REPOSITION, 1500);
        this.sendTo(v, 'COMMAND_INT', {
          target_system: v.sysId, target_component: v.compId, command: MAV.CMD.DO_REPOSITION,
          frame: MAV.FRAME.GLOBAL_RELATIVE_ALT_INT, param1: -1, param2: 1, param3: 0, param4: NaN,
          x: Math.round(cmd.latDeg * 1e7), y: Math.round(cmd.lonDeg * 1e7), z: cmd.altRelM,
        });
        const p = await ack;
        return this.toResult(v, '지점 이동', p ? num(p.fields, 'result') : null, sent);
      }
      case 'VELOCITY': {
        const guided = modeNumber(v.autopilot, v.type, ardupilot ? 'GUIDED' : 'OFFBOARD');
        if (ardupilot && v.customMode !== guided) return { ok: false, message: '수동 조종: GUIDED 모드가 아님' };
        if (!inAir) return { ok: false, message: '수동 조종: 비행 중이 아님' };
        const finite = [cmd.northMs, cmd.eastMs, cmd.upMs, cmd.yawRateDegS].every((x) => Number.isFinite(x));
        if (!finite) return { ok: false, message: '수동 조종: 잘못된 값' };
        const limit = (x: number, max: number): number => Math.max(-max, Math.min(max, x));
        // 속도와 기수 회전 속도만 쓴다 (위치·가속·기수 각도는 무시). NED 라 아래가 양수
        this.sendTo(v, 'SET_POSITION_TARGET_LOCAL_NED', {
          time_boot_ms: 0, target_system: v.sysId, target_component: v.compId, coordinate_frame: 1, type_mask: 0x05c7,
          vx: limit(cmd.northMs, 15), vy: limit(cmd.eastMs, 15), vz: -limit(cmd.upMs, 4),
          yaw_rate: limit(cmd.yawRateDegS, 90) / RAD,
        });
        return { ok: true };
      }
      default:
        return { ok: false, message: '알 수 없는 명령' };
    }
  }

  // ───────────────────────── 설정값 ─────────────────────────

  private paramValue(v: Vehicle, name: string): Promise<MavPacket | null> {
    return this.waitFor(v.sysId, (p) => p.name === 'PARAM_VALUE' && String(p.fields.param_id ?? '').trim() === name, 900);
  }

  /** 기체 설정값 여러 개를 이름으로 읽는다. 기체에 없는 이름은 null */
  async getParams(sysId: number, names: string[]): Promise<ParamResult> {
    const v = this.vehicles.get(sysId);
    if (!v) return { ok: false, message: `기체 ${sysId} 가 연결되어 있지 않음` };
    const values: Record<string, number | null> = {};
    for (const name of names.slice(0, 64)) {
      if (!/^[A-Z0-9_]{1,16}$/.test(name)) { values[name] = null; continue; }
      let got: MavPacket | null = null;
      for (let attempt = 0; attempt < 2 && !got; attempt++) {
        const wait = this.paramValue(v, name);
        this.sendTo(v, 'PARAM_REQUEST_READ', { target_system: v.sysId, target_component: v.compId, param_id: name, param_index: -1 });
        got = await wait;
      }
      values[name] = got ? num(got.fields, 'param_value') : null;
    }
    return { ok: true, values };
  }

  /** 설정값 하나를 바꾸고, 기체가 돌려준 값으로 확인한다 */
  async setParam(sysId: number, name: string, value: number): Promise<ParamResult> {
    const v = this.vehicles.get(sysId);
    if (!v) return { ok: false, message: `기체 ${sysId} 가 연결되어 있지 않음` };
    if (!/^[A-Z0-9_]{1,16}$/.test(name) || !Number.isFinite(value)) return { ok: false, message: '잘못된 설정 이름이나 값' };
    for (let attempt = 0; attempt < 3; attempt++) {
      const wait = this.paramValue(v, name);
      this.sendTo(v, 'PARAM_SET', { target_system: v.sysId, target_component: v.compId, param_id: name, param_value: value, param_type: 9 });
      const got = await wait;
      if (!got) continue;
      const now = num(got.fields, 'param_value');
      if (Math.abs(now - value) <= Math.max(1e-4, Math.abs(value) * 1e-5)) return { ok: true, values: { [name]: now } };
      return { ok: false, message: `${name}: 기체가 ${now} 로 응답함 (요청 ${value}). 허용 범위 밖일 수 있음`, values: { [name]: now } };
    }
    return { ok: false, message: `${name}: 기체 응답 없음 (3회 전송)` };
  }

  /** 외부 탐지 장비가 알려 준 주변 비행체를 화면에 전달한다 */
  reportTraffic(contact: TrafficContact): void {
    this.emitEvent({ type: 'traffic', contact });
  }

  // ───────────────────────── 임무 ─────────────────────────

  private missionToWire(v: Vehicle, mission: Mission): Fields[] {
    const wire: Fields[] = [];
    const off = v.missionSeqOffset;
    if (off === 1) {
      // ArduPilot: 0번은 홈 자리 (기체가 실제 홈으로 덮어씀)
      wire.push({
        command: MAV.CMD.NAV_WAYPOINT, frame: MAV.FRAME.GLOBAL,
        x: Math.round((v.home?.latDeg ?? 0) * 1e7), y: Math.round((v.home?.lonDeg ?? 0) * 1e7), z: v.home?.altMslM ?? 0,
      });
    }
    for (const item of mission.items) {
      const pos = { x: Math.round(item.latDeg * 1e7), y: Math.round(item.lonDeg * 1e7), z: item.altRelM };
      switch (item.kind) {
        case 'TAKEOFF':
          wire.push({ command: MAV.CMD.NAV_TAKEOFF, frame: MAV.FRAME.GLOBAL_RELATIVE_ALT, x: 0, y: 0, z: item.altRelM });
          break;
        case 'WAYPOINT':
          wire.push({ command: MAV.CMD.NAV_WAYPOINT, frame: MAV.FRAME.GLOBAL_RELATIVE_ALT, ...pos });
          break;
        case 'JUMP':
          wire.push({ command: MAV.CMD.DO_JUMP, frame: MAV.FRAME.MISSION, param1: (item.jumpTo ?? 0) + off, param2: item.repeat ?? -1 });
          break;
        case 'RTL':
          wire.push({ command: MAV.CMD.NAV_RETURN_TO_LAUNCH, frame: MAV.FRAME.GLOBAL_RELATIVE_ALT });
          break;
        case 'LAND':
          wire.push({ command: MAV.CMD.NAV_LAND, frame: MAV.FRAME.GLOBAL_RELATIVE_ALT, x: pos.x, y: pos.y, z: 0 });
          break;
      }
    }
    return wire;
  }

  /** 임무 업로드. 항목마다 기체 요청에 응답하고, 거부되면 어느 항목에서 왜인지 돌려준다 */
  async uploadMission(sysId: number, mission: Mission): Promise<CommandResult> {
    const v = this.vehicles.get(sysId);
    if (!v) return { ok: false, message: `기체 ${sysId} 가 연결되어 있지 않음` };
    if (mission.items.length === 0) return { ok: false, message: '임무 업로드: 항목이 없음' };
    if (v.missionBusy) return { ok: false, message: '임무 업로드: 다른 임무 전송이 진행 중' };
    v.missionBusy = true;
    try {
      const wire = this.missionToWire(v, mission);
      const target = { target_system: v.sysId, target_component: v.compId, mission_type: 0 };
      const isReply = (p: MavPacket): boolean =>
        p.name === 'MISSION_REQUEST_INT' || p.name === 'MISSION_REQUEST' || p.name === 'MISSION_ACK';
      let lastSeq = -1;
      let timeouts = 0;
      let next = this.waitFor(v.sysId, isReply, 1500);
      this.sendTo(v, 'MISSION_COUNT', { ...target, count: wire.length });

      for (;;) {
        const p = await next;
        if (!p) {
          if (++timeouts >= 5) {
            const shown = Math.max(0, lastSeq + 1 - v.missionSeqOffset);
            return { ok: false, message: `임무 업로드 안 됨: 기체 응답 없음 (${shown}/${mission.items.length} 항목까지 전송)` };
          }
          next = this.waitFor(v.sysId, isReply, 1500);
          if (lastSeq < 0) this.sendTo(v, 'MISSION_COUNT', { ...target, count: wire.length });
          else this.sendTo(v, 'MISSION_ITEM_INT', { ...target, seq: lastSeq, current: 0, autocontinue: 1, ...wire[lastSeq] });
          continue;
        }
        timeouts = 0;
        if (p.name === 'MISSION_ACK') {
          const type = num(p.fields, 'type');
          if (type === 0) break;
          const shown = Math.max(1, lastSeq + 1 - v.missionSeqOffset);
          const why = MISSION_ACK_TEXT[type] ?? (type >= 6 && type <= 12 ? '항목 값이 허용 범위를 벗어남' : `사유 코드 ${type}`);
          return { ok: false, message: `임무 업로드 실패 · 항목 ${shown}/${mission.items.length}: ${why}` };
        }
        const seq = num(p.fields, 'seq');
        if (seq >= wire.length) return { ok: false, message: `임무 업로드 실패: 기체가 없는 항목(${seq})을 요청함` };
        lastSeq = seq;
        next = this.waitFor(v.sysId, isReply, 1500);
        this.sendTo(v, 'MISSION_ITEM_INT', { ...target, seq, current: 0, autocontinue: 1, ...wire[seq] });
      }
      v.mission = mission;
      this.emitEvent({ type: 'mission', sysId: v.sysId, mission });
      return { ok: true };
    } finally {
      v.missionBusy = false;
    }
  }

  /** 기체에 저장된 임무를 읽는다. 실패하면 null */
  private async downloadMission(v: Vehicle): Promise<Mission | null> {
    if (v.missionBusy) return null;
    v.missionBusy = true;
    try {
      const target = { target_system: v.sysId, target_component: v.compId, mission_type: 0 };
      let countPacket: MavPacket | null = null;
      for (let attempt = 0; attempt < 3 && !countPacket; attempt++) {
        const wait = this.waitFor(v.sysId, (p) => p.name === 'MISSION_COUNT', 1500);
        this.sendTo(v, 'MISSION_REQUEST_LIST', target);
        countPacket = await wait;
      }
      if (!countPacket) return null;
      const count = num(countPacket.fields, 'count');
      const off = v.missionSeqOffset;
      const items: MissionItem[] = [];
      for (let seq = 0; seq < count; seq++) {
        let item: MavPacket | null = null;
        for (let attempt = 0; attempt < 3 && !item; attempt++) {
          const wait = this.waitFor(v.sysId, (p) => p.name === 'MISSION_ITEM_INT' && num(p.fields, 'seq') === seq, 1500);
          this.sendTo(v, 'MISSION_REQUEST_INT', { ...target, seq });
          item = await wait;
        }
        if (!item) return null;
        if (seq < off) continue;
        const f = item.fields;
        const geo = { latDeg: num(f, 'x') / 1e7, lonDeg: num(f, 'y') / 1e7, altRelM: num(f, 'z') };
        switch (num(f, 'command')) {
          case MAV.CMD.NAV_TAKEOFF: items.push({ kind: 'TAKEOFF', ...geo }); break;
          case MAV.CMD.NAV_RETURN_TO_LAUNCH: items.push({ kind: 'RTL', ...geo }); break;
          case MAV.CMD.NAV_LAND: items.push({ kind: 'LAND', ...geo }); break;
          case MAV.CMD.DO_JUMP:
            items.push({ kind: 'JUMP', latDeg: 0, lonDeg: 0, altRelM: 0, jumpTo: num(f, 'param1') - off, repeat: num(f, 'param2') });
            break;
          default: items.push({ kind: 'WAYPOINT', ...geo }); break;
        }
      }
      this.sendTo(v, 'MISSION_ACK', { ...target, type: 0 });
      return { name: '기체에 저장된 임무', createdAtMs: Date.now(), items };
    } finally {
      v.missionBusy = false;
    }
  }
}
