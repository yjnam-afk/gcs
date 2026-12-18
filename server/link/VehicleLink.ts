/**
 * GCS 쪽 MAVLink 링크.
 *
 * UDP로 기체(실기체·SITL·내장 시뮬레이터)의 MAVLink를 받아 기체별 상태로 모으고,
 * 운용자 명령을 MAVLink 명령·임무 프로토콜로 바꿔 보낸 뒤 기체 응답(ACK)까지 확인한다.
 * 화면과는 LinkEvent / command() / uploadMission() 으로만 이어진다.
 */
import dgram from 'node:dgram';
import net from 'node:net';
import { createWriteStream, existsSync, mkdirSync, readdirSync, statSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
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
import { decodeFrame, encode, readFrames, type Fields, type MavPacket, type RawFrame } from '../mavlink/codec.ts';
import { MAV } from '../mavlink/defs.ts';
import { rtcmFragments } from './rtcm.ts';
import { isFlying } from '../../src/core/flight.ts';
import { autopilotName, holdModes, modeName, modeNumber, vehicleTypeName } from './modes.ts';

export interface LinkOptions {
  udpPort: number;
  bindAddress: string;
  gcsSysId: number;
  simulated: boolean;
  video?: boolean;
  detector?: boolean;
  /** UDP 말고 이쪽에서 접속해 들어갈 MAVLink TCP 주소 (SITL tcp:5760, 텔레메트리 브리지 등) */
  tcp?: Array<{ host: string; port: number }>;
  /** 주고받은 MAVLink 를 그대로 남길 폴더 (.tlog — Mission Planner·QGroundControl·MAVExplorer 로 열 수 있다). 없으면 남기지 않는다 */
  tlogDir?: string;
}

/** 이어져 있는 길 (TCP 소켓, 시리얼 포트). 없으면 UDP */
interface Pipe {
  write(bytes: Uint8Array): void;
  /** 텔레메트리 모뎀처럼 좁은 길이면 자료를 덜 자주 달라고 한다 */
  slow: boolean;
}

interface Remote {
  address: string;
  port: number;
  pipe?: Pipe;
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
  /** 마지막으로 받은 시각들: 오래된 값을 새것처럼 내보내지 않기 위해 본다 */
  posAtMs: number;
  attAtMs: number;
  heartbeatAtMs: number;
  rxAtMs: number;
  /** 기체가 켜진 뒤 지난 시간 (기체 기준). 되돌아가면 다시 켜진 것이다 */
  bootMs: number;
  askedAtMs: number;
  duplicateWarnedMs: number;
  landed: boolean | null;
  lastFrame: TelemetryFrame | null;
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
  /** 기체가 알려 준 수평 위치 오차 (m). 알려 주지 않으면 null */
  gpsHAccM: number | null;
  /** 기체가 잰 바람 (m/s, 불어오는 방위 도). 알려 주지 않으면 null */
  windSpeedMs: number | null;
  windFromDeg: number | null;
  /** 진동 (m/s², 세 축 중 가장 큰 값)과 가속도계가 한계에 닿은 횟수. 알려 주지 않으면 null */
  vibeMs2: number | null;
  vibeClips: number | null;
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
  rcKey: string;
}

interface Waiter {
  sysId: number;
  test: (p: MavPacket) => boolean;
  resolve: (p: MavPacket | null) => void;
  timer: NodeJS.Timeout;
}

/** 이보다 오래된 위치·자세는 화면에 새 값으로 내보내지 않는다 */
const FRESH_MS = 2500;
/** 하트비트가 이만큼 끊겼다 돌아오면 메시지 주기를 다시 요청한다 */
const GAP_MS = 5000;
/** 원래 주소에서 이 시간 안에 받은 것이 있는데 다른 주소에서도 같은 번호가 오면 다른 기체로 본다 */
const DUPLICATE_MS = 3000;
const TLOG_MAX_BYTES = 200 * 1024 * 1024;
const TLOG_MAX_MS = 12 * 3600_000;

/** 연결 직후와 기체가 다시 켜졌을 때 요청하는 메시지 주기 [번호, 마이크로초] */
const INTERVALS: Array<[number, number]> = [
  [30, 50_000], // ATTITUDE 20 Hz
  [33, 50_000], // GLOBAL_POSITION_INT 20 Hz
  [74, 250_000], // VFR_HUD 4 Hz
  [1, 500_000], // SYS_STATUS 2 Hz
  [24, 500_000], // GPS_RAW_INT 2 Hz
  [168, 1_000_000], // WIND 1 Hz (기체가 잰 바람)
  [241, 1_000_000], // VIBRATION 1 Hz
  [245, 500_000], // EXTENDED_SYS_STATE 2 Hz (땅에 있음/떠 있음)
  [42, 1_000_000], // MISSION_CURRENT 1 Hz
  [65, 200_000], // RC_CHANNELS 5 Hz (조종기 보정 · 입력 확인)
];

/** 숫자가 꼭 있어야 하는 명령의 항목 */
const NUMERIC: Partial<Record<VehicleCommand['type'], string[]>> = {
  TAKEOFF: ['altRelM'], GOTO: ['latDeg', 'lonDeg', 'altRelM'], CHANGE_ALT: ['altRelM'], ROI: ['latDeg', 'lonDeg', 'altMslM'],
  CHANGE_SPEED: ['speedMs'], VELOCITY: ['northMs', 'eastMs', 'upMs', 'yawRateDegS'], GIMBAL: ['pitchDeg', 'yawDeg'], CAMERA_ZOOM: ['percent'],
  SET_SERVO: ['channel', 'pwm'], SET_RELAY: ['relay'], SET_CURRENT: ['index'], MOTOR_TEST: ['motor', 'throttlePct', 'seconds'], ACCEL_POS: ['position'],
};

/** 자리(좌표)가 있는 이동 항목: 경유점, 대기(계속·횟수·시간), 곡선 경유점 */
const PLACED = new Set([16, 17, 18, 19, 82, 94]);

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

function sameRemote(a: Remote, b: Remote): boolean {
  return a.pipe || b.pipe ? a.pipe === b.pipe : a.address === b.address && a.port === b.port;
}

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
  private tcpSockets = new Set<net.Socket>();
  private stopped = false;
  private tlog: WriteStream | null = null;
  private tlogName = '';
  private tlogBytes = 0;
  private tlogAtMs = 0;
  private paramLists = new Map<number, Promise<ParamResult & { count?: number; missing?: number }>>();
  /** 나뉘어 오는 긴 문장(STATUSTEXT)을 모으는 곳 */
  private chunks = new Map<string, { parts: string[]; severity: number; timer: NodeJS.Timeout }>();

  constructor(options: LinkOptions) {
    super();
    this.options = options;
  }

  get source(): SourceInfo {
    return {
      label: `MAVLink UDP ${this.options.udpPort}${this.options.tcp?.length ? ` · TCP ${this.options.tcp.map((t) => `${t.host}:${t.port}`).join(', ')}` : ''}`,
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
      // 마지막으로 받은 상태도 준다: 끊긴 기체가 새로고침 뒤에도 '끊김'으로 보여야 한다
      if (v.lastFrame) events.push({ type: 'frame', frame: v.lastFrame, ageMs: Date.now() - v.lastFrame.timeMs });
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
        this.timers.push(setInterval(() => this.upkeep(), 2000));
        for (const t of this.options.tcp ?? []) this.connectTcp(t.host, t.port);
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
    for (const c of this.chunks.values()) clearTimeout(c.timer);
    this.chunks.clear();
    this.socket?.close();
    this.socket = null;
    this.stopped = true;
    for (const s of this.tcpSockets) s.destroy();
    this.tcpSockets.clear();
    this.tlog?.end();
    this.tlog = null;
  }

  /** TCP 로 기체 쪽에 접속한다. 끊기면 3초 뒤 다시 건다 */
  private connectTcp(host: string, port: number): void {
    if (this.stopped) return;
    const sock = net.connect({ host, port });
    sock.setNoDelay(true);
    this.tcpSockets.add(sock);
    const stream = this.openStream({ address: host, port }, (b) => { if (!sock.destroyed) sock.write(b); });
    let up = false;
    sock.on('connect', () => { up = true; console.log(`[link] TCP ${host}:${port} 연결됨`); });
    sock.on('data', (chunk: Buffer) => stream(chunk));
    sock.on('error', (err) => { if (up) console.error(`[link] TCP ${host}:${port} 오류: ${err.message}`); });
    sock.on('close', () => {
      this.tcpSockets.delete(sock);
      if (up) console.log(`[link] TCP ${host}:${port} 끊김 · 다시 연결 시도`);
      if (!this.stopped) setTimeout(() => this.connectTcp(host, port), 3000).unref();
    });
  }

  /** 끊김 없이 이어지는 길(TCP·시리얼)을 연다. 돌려준 함수에 받은 바이트를 넣으면 프레임으로 잘라 해석한다 */
  openStream(from: { address: string; port: number }, write: (bytes: Uint8Array) => void, slow = false): (chunk: Uint8Array) => void {
    const remote: Remote = { ...from, pipe: { write, slow } };
    let rest: Uint8Array = new Uint8Array(0);
    return (chunk) => {
      const joined = new Uint8Array(rest.length + chunk.length);
      joined.set(rest, 0);
      joined.set(chunk, rest.length);
      const cut = readFrames(joined, true);
      rest = cut.rest;
      this.receive(cut.frames, remote);
    };
  }

  // ───────────────────────── RTK 보정 신호 ─────────────────────────

  private rtcmSeq = 0;
  /** RTCM3 한 개를 모든 기체에 보낸다. 받는 이를 적지 않는 메시지라 같은 길의 기체들(모뎀 하나에 여러 대)에는 한 번만 보낸다 */
  sendRtcm(bytes: Uint8Array): boolean {
    const parts = rtcmFragments(bytes, this.rtcmSeq++);
    if (!parts) return false;
    const done: Remote[] = [];
    const now = Date.now();
    for (const v of this.vehicles.values()) {
      if (now - v.rxAtMs > GAP_MS || done.some((r) => sameRemote(r, v.remote))) continue;
      done.push(v.remote);
      for (const p of parts) this.sendTo(v, 'GPS_RTCM_DATA', { flags: p.flags, len: p.len, data: p.data });
    }
    return true;
  }

  /** 지금 자리를 아는 기체 하나의 위치 (가상 기준점 서비스에 알려 줄 것) */
  somewhere(): { latDeg: number; lonDeg: number; altMslM: number; sats: number } | null {
    const now = Date.now();
    for (const v of this.vehicles.values()) {
      if (v.hasPos && now - v.posAtMs < 10_000 && (v.latDeg !== 0 || v.lonDeg !== 0) && v.gpsFix !== 'NO_GPS' && v.gpsFix !== 'NO_FIX') {
        return { latDeg: v.latDeg, lonDeg: v.lonDeg, altMslM: v.altMslM, sats: v.gpsSats };
      }
    }
    return null;
  }

  // ───────────────────────── 기록 (tlog) ─────────────────────────

  /** 프레임 하나를 기록 파일에 남긴다: 8바이트 시각(1970년부터 마이크로초, 큰 끝) + 프레임 그대로 */
  private record(frame: Uint8Array): void {
    if (!this.tlog) return;
    const head = Buffer.alloc(8);
    head.writeBigUInt64BE(BigInt(Date.now()) * 1000n);
    this.tlog.write(head);
    this.tlog.write(frame);
    this.tlogBytes += 8 + frame.length;
  }

  /** 첫 기체가 붙을 때 기록 파일을 연다 (기체가 없으면 빈 파일을 만들지 않는다) */
  private openTlog(): void {
    const dir = this.options.tlogDir;
    if (!dir || this.tlog) return;
    this.tlogAtMs = Date.now();
    this.tlogBytes = 0;
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const d = new Date();
      const two = (n: number): string => String(n).padStart(2, '0');
      this.tlogName = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}.tlog`;
      const stream = createWriteStream(join(dir, this.tlogName), { flags: 'a' });
      this.tlog = stream;
      // 쓰지 못하면 잠시 뒤 새 파일로 다시 연다 (upkeep)
      stream.on('error', (err) => { console.error('[link] 비행 기록을 쓰지 못함:', err.message); if (this.tlog === stream) this.tlog = null; });
      console.log(`[link] 비행 기록: ${join(dir, this.tlogName)}`);
    } catch (err) {
      console.error('[link] 비행 기록 폴더를 만들지 못함:', (err as Error).message);
    }
  }

  /** 남아 있는 기록 파일 목록 (새것부터) */
  logs(): { recording: string | null; dir: string | null; files: Array<{ name: string; bytes: number; modifiedMs: number }> } {
    const dir = this.options.tlogDir ?? null;
    if (!dir || !existsSync(dir)) return { recording: null, dir, files: [] };
    const files = readdirSync(dir).filter((n) => /^[\w.-]+\.tlog$/.test(n)).map((name) => {
      const s = statSync(join(dir, name));
      return { name, bytes: s.size, modifiedMs: s.mtimeMs };
    }).sort((a, b) => b.modifiedMs - a.modifiedMs);
    return { recording: this.tlog ? this.tlogName : null, dir, files };
  }

  // ───────────────────────── 재생 (지난 기록) ─────────────────────────

  /** 기록을 다시 푸는 중이면 그 기록의 시각, 아니면 null (지금 시각을 쓴다) */
  private clockMs: number | null = null;
  private now(): number { return this.clockMs ?? Date.now(); }
  /** 기록에서 꺼낸 프레임을 그때 받은 것처럼 해석한다. 이 링크는 start() 하지 않은 것이어야 한다 (기체로 아무것도 나가지 않는다) */
  replay(atMs: number, frames: RawFrame[]): void {
    this.clockMs = atMs;
    for (const f of frames) this.replayMission(f);
    this.receive(frames, { address: '기록', port: 0 });
    if (atMs - this.replayUpkeepMs > 2000 || atMs < this.replayUpkeepMs) { this.replayUpkeepMs = atMs; this.upkeep(); }
  }
  private replayUpkeepMs = 0;
  replayFrames(atMs: number): void {
    this.clockMs = atMs;
    this.emitFrames();
  }
  /** 오간 임무 항목을 모아 그때의 임무를 되살린다 (올린 것은 GCS 가, 읽은 것은 기체가 보낸 항목이다) */
  private replayItems = new Map<number, { count: number; items: Fields[] }>();
  private replayMission(f: RawFrame): void {
    if (f.def?.name !== 'MISSION_COUNT' && f.def?.name !== 'MISSION_ITEM_INT') return;
    const p = decodeFrame(f);
    if (!p || num(p.fields, 'mission_type') !== 0) return;
    const v = this.vehicles.get(p.sysId) ?? this.vehicles.get(num(p.fields, 'target_system'));
    if (!v) return;
    if (p.name === 'MISSION_COUNT') { this.replayItems.set(v.sysId, { count: num(p.fields, 'count'), items: [] }); return; }
    const got = this.replayItems.get(v.sysId);
    if (!got || num(p.fields, 'seq') !== got.items.length) return;
    got.items.push(p.fields);
    if (got.items.length < got.count) return;
    this.replayItems.delete(v.sysId);
    this.setMission(v, { name: '기록된 임무', createdAtMs: this.now(), items: this.itemsFrom(v, got.items) });
  }

  // ───────────────────────── 수신 ─────────────────────────

  private onDatagram(data: Buffer, rinfo: dgram.RemoteInfo): void {
    this.receive(readFrames(data).frames, { address: rinfo.address, port: rinfo.port });
  }

  private receive(frames: RawFrame[], remote: Remote): void {
    for (const f of frames) {
      this.record(f.bytes);
      if (f.sysId === this.options.gcsSysId) continue;
      const v = this.vehicles.get(f.sysId);
      if (v && f.compId === v.compId) {
        if (this.isDuplicate(v, remote)) continue;
        // 이 GCS 가 모르는 메시지도 순번은 차지하므로 여기서 센다 (안 세면 손실로 잘못 나온다)
        this.countLoss(v, f.seq);
      }
      const p = decodeFrame(f);
      if (p) this.onPacket(p, remote);
    }
  }

  /** 다른 주소에서 같은 번호의 기체가 또 들어오는가. 먼저 붙어 있던 쪽만 쓰고 운용자에게 알린다 (두 기체를 오가며 명령하면 위험하다) */
  private isDuplicate(v: Vehicle, remote: Remote): boolean {
    const now = this.now();
    if (sameRemote(v.remote, remote)) { v.rxAtMs = now; return false; }
    if (now - v.rxAtMs > DUPLICATE_MS) {
      v.remote = remote;
      v.rxAtMs = now;
      v.lastRxSeq = -1;
      return false;
    }
    if (now - v.duplicateWarnedMs > 10_000) {
      v.duplicateWarnedMs = now;
      this.emitEvent({ type: 'statustext', sysId: v.sysId, status: { timeMs: now, severity: 'emergency', text: `같은 번호(${v.sysId})의 기체가 다른 곳(${remote.address}:${remote.port})에서도 들어옴 — 그쪽은 무시함. 기체 번호를 다르게 하세요` } });
    }
    return true;
  }

  private onPacket(p: MavPacket, remote: Remote): void {
    let v = this.vehicles.get(p.sysId);
    if (p.name === 'RADIO_STATUS') {
      // 모뎀은 기체와 다른 번호(51)로 보낸다 → 같은 주소로 들어온 기체들의 신호 세기로 본다
      const rssi = num(p.fields, 'rssi');
      const dbm = rssi === 255 ? null : Math.round(rssi / 1.9 - 127); // SiK 계열 환산식
      for (const o of v ? [v] : [...this.vehicles.values()].filter((x) => sameRemote(x.remote, remote))) o.rssiDbm = dbm;
      return;
    }
    if (!v) {
      // 기체는 하트비트로만 등록한다 (GCS·주변 장치의 하트비트는 제외)
      if (p.name !== 'HEARTBEAT') return;
      const type = num(p.fields, 'type');
      const autopilot = num(p.fields, 'autopilot');
      if (type === MAV.TYPE.GCS || autopilot === MAV.AUTOPILOT.INVALID) return;
      v = this.addVehicle(p, remote);
    }
    this.apply(v, p);
    for (const tap of this.taps) tap(p);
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
      posAtMs: 0, attAtMs: 0, heartbeatAtMs: 0, rxAtMs: this.now(), bootMs: 0, askedAtMs: 0, duplicateWarnedMs: 0, landed: null, lastFrame: null,
      latDeg: 0, lonDeg: 0, altMslM: 0, altRelM: 0, vxMs: 0, vyMs: 0, vzMs: 0,
      rollDeg: 0, pitchDeg: 0, yawDeg: 0, groundSpeedMs: 0, climbRateMs: 0,
      batteryPct: null, batteryV: 0, gpsFix: 'NO_GPS', gpsSats: 0, gpsHdop: 99.99, gpsHAccM: null, windSpeedMs: null, windFromDeg: null, vibeMs2: null, vibeClips: null, rssiDbm: null,
      missionSeq: -1, home: null, homeFromVehicle: false, mission: null,
      missionSeqOffset: autopilot === MAV.AUTOPILOT.ARDUPILOTMEGA ? 1 : 0,
      dirty: false, frameSeq: 0, lastRxSeq: -1, rxCount: 0, rxLost: 0, lossPct: 0,
      lastStatusText: null, missionBusy: false, rcKey: '',
    };
    this.vehicles.set(v.sysId, v);
    this.openTlog();
    if (this.clockMs === null) console.log(`[link] 기체 ${v.sysId} 연결 (${autopilotName(autopilot)}, ${vehicleTypeName(v.type)}) ← ${remote.address}:${remote.port}`);
    this.emitEvent({ type: 'vehicle', vehicle: this.info(v) });
    void this.onVehicleConnected(v);
    return v;
  }

  /** 연결 직후: 메시지 주기 요청 → 홈 요청 → 기체에 저장된 임무 읽기 */
  private async onVehicleConnected(v: Vehicle): Promise<void> {
    if (this.clockMs !== null) return; // 지난 기록: 물어볼 기체가 없다
    this.requestIntervals(v);
    // 좁은 길을 나눠 쓰는 기체가 늘었다 → 먼저 붙은 기체도 덜 자주 보내게 한다
    if (v.remote.pipe?.slow) for (const o of this.vehicles.values()) if (o !== v && sameRemote(o.remote, v.remote)) this.requestIntervals(o);
    this.requestHome(v);
    const downloaded = await this.downloadMission(v);
    if (downloaded && downloaded.items.length > 0) this.setMission(v, downloaded);
  }

  private setMission(v: Vehicle, mission: Mission): void {
    v.mission = mission;
    this.emitEvent({ type: 'mission', sysId: v.sysId, mission });
  }

  private requestIntervals(v: Vehicle): void {
    v.askedAtMs = this.now();
    const sharing = v.remote.pipe?.slow ? [...this.vehicles.values()].filter((o) => sameRemote(o.remote, v.remote)).length : 0;
    for (const [msgId, fast] of INTERVALS) {
      // 모뎀(57600)은 초당 2~4 KB 뿐이다: 자세·위치 4 Hz, 나머지 1 Hz, 여러 대면 그만큼 나눈다
      // 위치·자세는 0.6초보다 늦추지 않는다 (1초가 넘으면 화면이 "수신 지연" 으로 본다)
      const us = !sharing ? fast : fast <= 50_000 ? Math.min(600_000, 250_000 * sharing) : msgId === 65 ? Math.min(1_000_000, fast * sharing) : Math.min(2_000_000, 1_000_000 * sharing);
      this.sendTo(v, 'COMMAND_LONG', {
        target_system: v.sysId, target_component: v.compId,
        command: MAV.CMD.SET_MESSAGE_INTERVAL, param1: msgId, param2: us,
      });
    }
  }

  /** 기체가 다시 켜졌는지 본다. 다시 켜지면 요청해 둔 메시지 주기가 사라진다 */
  private checkReboot(v: Vehicle, bootMs: number): void {
    const back = v.bootMs - bootMs;
    v.bootMs = bootMs;
    // 50일마다 0 으로 돌아가는 것(뒤로 2^32)은 다시 켜진 것이 아니다
    if (back < 5000 || back > 4_000_000_000) return;
    if (this.clockMs === null) console.log(`[link] 기체 ${v.sysId} 이(가) 다시 켜짐 → 메시지 주기를 다시 요청`);
    v.homeFromVehicle = false;
    v.landed = null;
    void this.onVehicleConnected(v);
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

  /** 2초마다 하는 관리: 끊긴 위치 자료 다시 요청, 기록 파일 나누기, 손실률 */
  private upkeep(): void {
    const now = this.now();
    for (const v of this.vehicles.values()) {
      if (now - v.heartbeatAtMs < 2500 && now - v.posAtMs > 3000 && now - v.askedAtMs > 5000) this.requestIntervals(v);
    }
    if (this.tlog) {
      const idle = [...this.vehicles.values()].every((v) => !v.armed);
      if (idle && (this.tlogBytes > TLOG_MAX_BYTES || now - this.tlogAtMs > TLOG_MAX_MS)) {
        this.tlog.end();
        this.tlog = null;
        this.openTlog();
      }
    } else if (this.vehicles.size > 0 && now - this.tlogAtMs > 30_000) this.openTlog();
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
        const now = this.now();
        if (v.heartbeatAtMs > 0 && now - v.heartbeatAtMs > GAP_MS) { this.requestIntervals(v); this.requestHome(v); }
        v.heartbeatAtMs = now;
        v.customMode = num(f, 'custom_mode');
        v.armed = (num(f, 'base_mode') & MAV.MODE_FLAG.SAFETY_ARMED) !== 0;
        v.type = num(f, 'type');
        if (v.armed && !wasArmed) this.requestHome(v);
        v.dirty = true;
        break;
      }
      case 'RC_CHANNELS': {
        const count = Math.min(18, num(f, 'chancount'));
        const rc = (f.chan_raw as number[]).slice(0, count);
        const key = rc.join(',');
        // 값이 그대로면 보내지 않는다 (가만히 둔 조종기로 화면 쪽 통신을 채우지 않게)
        if (key !== v.rcKey) { v.rcKey = key; this.emitEvent({ type: 'setup', sysId: v.sysId, live: { rc } }); }
        break;
      }
      case 'COMMAND_LONG':
        // 6면 보정: 기체가 다음에 놓을 자세를 알려 온다
        if (num(f, 'command') === MAV.CMD.ACCELCAL_VEHICLE_POS) this.emitEvent({ type: 'setup', sysId: v.sysId, live: { accelPos: Math.round(num(f, 'param1')) } });
        break;
      case 'MAG_CAL_PROGRESS':
        this.emitEvent({ type: 'setup', sysId: v.sysId, live: { mag: { compass: num(f, 'compass_id'), pct: num(f, 'completion_pct'), done: false, ok: false, fitness: null, autosaved: false } } });
        break;
      case 'MAG_CAL_REPORT': {
        const status = num(f, 'cal_status'); // 4 = 성공, 5 이상 = 실패
        this.emitEvent({ type: 'setup', sysId: v.sysId, live: { mag: { compass: num(f, 'compass_id'), pct: 100, done: true, ok: status === 4, fitness: num(f, 'fitness'), autosaved: num(f, 'autosaved') === 1 } } });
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
        v.posAtMs = this.now();
        v.dirty = true;
        this.checkReboot(v, num(f, 'time_boot_ms'));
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
        v.attAtMs = this.now();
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
        const hAcc = Number(f.h_acc); // mm. 옛 형식(확장 칸 없음)이면 0 또는 없음
        v.gpsHAccM = Number.isFinite(hAcc) && hAcc > 0 ? hAcc / 1000 : null;
        break;
      }
      case 'WIND': {
        const speed = num(f, 'speed');
        v.windSpeedMs = Number.isFinite(speed) ? speed : null;
        v.windFromDeg = ((num(f, 'direction') % 360) + 360) % 360;
        break;
      }
      case 'VIBRATION': {
        v.vibeMs2 = Math.max(num(f, 'vibration_x'), num(f, 'vibration_y'), num(f, 'vibration_z'));
        v.vibeClips = num(f, 'clipping_0') + num(f, 'clipping_1') + num(f, 'clipping_2');
        break;
      }
      case 'EXTENDED_SYS_STATE': {
        const s = num(f, 'landed_state'); // 1 땅, 2 공중, 3 이륙 중, 4 착륙 중, 0 모름
        v.landed = s === 0 ? null : s === 1;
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
            source: 'adsb', timeMs: this.now(),
          },
        });
        break;
      }
      case 'STATUSTEXT': {
        const sev = num(f, 'severity');
        const text = String(f.text);
        const id = num(f, 'id');
        if (id === 0) { this.statusText(v, sev, text); break; }
        // 50자가 넘는 문장은 나뉘어 온다 → 이어 붙여 한 줄로 알린다
        const key = `${v.sysId}:${p.compId}:${id}`;
        const done = (): void => {
          const got = this.chunks.get(key);
          if (!got) return;
          clearTimeout(got.timer);
          this.chunks.delete(key);
          this.statusText(v, got.severity, Array.from(got.parts, (x) => x ?? '…').join(''));
        };
        const c = this.chunks.get(key) ?? { parts: [], severity: sev, timer: setTimeout(done, 1500) };
        this.chunks.set(key, c);
        c.parts[num(f, 'chunk_seq')] = text;
        if (text.length < 50) done();
        break;
      }
      default:
        break;
    }
  }

  private statusText(v: Vehicle, sev: number, text: string): void {
    let severity: StatusSeverity = sev <= 2 ? 'emergency' : sev <= 4 ? 'warning' : 'info';
    // 시동 전 점검 문구는 기체가 '위급'으로 보내지만, 땅에서 시동이 꺼져 있으면 위급한 일이 아니다
    if (severity === 'emergency' && !v.armed && /^(PreArm|Arm):/i.test(text)) severity = 'warning';
    const timeMs = this.now();
    v.lastStatusText = { timeMs, text };
    this.emitEvent({ type: 'statustext', sysId: v.sysId, status: { timeMs, severity, text } });
  }

  private emitFrames(): void {
    const now = this.now();
    for (const v of this.vehicles.values()) {
      if (!v.dirty || !v.hasPos || !v.hasAtt) continue;
      // 하트비트만 오고 위치·자세가 끊겼으면 옛 값을 새것처럼 보내지 않는다 → 화면은 '끊김'으로 본다
      if (now - v.posAtMs > FRESH_MS || now - v.attAtMs > FRESH_MS) continue;
      v.dirty = false;
      const frame: TelemetryFrame = {
        seq: v.frameSeq++, timeMs: now, sysId: v.sysId,
        latDeg: v.latDeg, lonDeg: v.lonDeg, altMslM: v.altMslM, altRelM: v.altRelM,
        rollDeg: v.rollDeg, pitchDeg: v.pitchDeg, yawDeg: v.yawDeg,
        groundSpeedMs: v.hasVfr ? v.groundSpeedMs : Math.hypot(v.vxMs, v.vyMs),
        climbRateMs: v.hasVfr ? v.climbRateMs : -v.vzMs,
        batteryPct: v.batteryPct, batteryV: v.batteryV,
        mode: modeName(v.autopilot, v.type, v.customMode), armed: v.armed, landed: v.landed,
        gpsFix: v.gpsFix, gpsSats: v.gpsSats, gpsHdop: v.gpsHdop, gpsHAccM: v.gpsHAccM,
        windSpeedMs: v.windSpeedMs, windFromDeg: v.windFromDeg, vibeMs2: v.vibeMs2, vibeClips: v.vibeClips,
        rssiDbm: v.rssiDbm, linkLossPct: v.lossPct,
        missionSeq: v.missionSeq,
      };
      v.lastFrame = frame;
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
    this.record(bytes);
    if (v.remote.pipe) v.remote.pipe.write(bytes);
    else this.socket.send(bytes, v.remote.port, v.remote.address);
  }

  private sendGcsHeartbeat(): void {
    for (const v of this.vehicles.values()) {
      this.sendTo(v, 'HEARTBEAT', {
        type: MAV.TYPE.GCS, autopilot: MAV.AUTOPILOT.INVALID, base_mode: 0, custom_mode: 0,
        system_status: MAV.STATE.ACTIVE, mavlink_version: 3,
      });
    }
  }

  /** 들어오는 패킷을 모두 지켜보는 임시 청취자 (전체 설정값 받기처럼 여러 개가 몰려오는 응답에 쓴다) */
  private taps = new Set<(p: MavPacket) => void>();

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

  /**
   * COMMAND_LONG 을 보내고 COMMAND_ACK 를 기다린다. 응답이 없으면 confirmation 을 올려 재전송한다.
   * 두 번 실행되면 안 되는 것(촬영·모터 시험·보정)은 onceMs 를 주어 한 번만 보내고 그만큼 기다린다.
   */
  private async commandLong(v: Vehicle, command: number, params: number[], onceMs = 0): Promise<number | null> {
    for (let attempt = 0; attempt < (onceMs ? 1 : 3); attempt++) {
      const ack = this.waitFor(v.sysId, (p) => p.name === 'COMMAND_ACK' && num(p.fields, 'command') === command, onceMs || 1200);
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
    const base = result === null ? '기체 응답 없음' : RESULT_TEXT[result] ?? `결과 코드 ${result}`;
    // 거부 사유는 보통 STATUSTEXT 로 함께 온다 (예: 시동 전 점검 실패 항목)
    const reason = v.lastStatusText && v.lastStatusText.timeMs >= sentAtMs ? ` — ${v.lastStatusText.text}` : '';
    return { ok: false, message: `${label}: ${base}${reason}` };
  }

  private async setMode(v: Vehicle, name: string): Promise<CommandResult> {
    const mode = modeNumber(v.autopilot, v.type, name);
    if (mode === null) return { ok: false, message: `모드 변경: 이 기체에 ${name} 모드가 없음` };
    // 이미 그 모드로 보여도 보낸다: 마지막 하트비트 뒤에 모드가 바뀌었을 수 있다 (조종기·페일세이프)
    const already = v.customMode === mode;
    const reached = (): Promise<MavPacket | null> =>
      this.waitFor(v.sysId, (p) => p.name === 'HEARTBEAT' && p.compId === v.compId && num(p.fields, 'custom_mode') === mode, 2500);

    const result = await this.commandLong(v, MAV.CMD.DO_SET_MODE, [MAV.MODE_FLAG.CUSTOM_MODE_ENABLED, mode]);
    if (result === MAV.RESULT.ACCEPTED) {
      if (already || v.customMode === mode || await reached()) return { ok: true };
      return { ok: true, message: `${name} 명령은 받아들여졌지만 모드가 바뀐 것은 아직 확인 못함` };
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
    const inAir = isFlying(v);
    const values = cmd as unknown as Record<string, unknown>;
    if ((NUMERIC[cmd?.type] ?? []).some((k) => typeof values[k] !== 'number' || !Number.isFinite(values[k]))) return { ok: false, message: '명령에 잘못된 숫자가 있음' };

    switch (cmd.type) {
      case 'ARM':
        return this.arm(v, true);
      case 'DISARM':
        return this.arm(v, false);
      case 'SET_MODE':
        return this.setMode(v, cmd.mode);
      case 'HOLD': {
        let r: CommandResult = { ok: false };
        for (const mode of holdModes(v.autopilot, v.type)) {
          r = await this.setMode(v, mode);
          if (r.ok) break;
        }
        return r;
      }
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
        const limit = (x: number, max: number): number => Math.max(-max, Math.min(max, x));
        // 속도와 기수 회전 속도만 쓴다 (위치·가속·기수 각도는 무시). NED 라 아래가 양수
        this.sendTo(v, 'SET_POSITION_TARGET_LOCAL_NED', {
          time_boot_ms: 0, target_system: v.sysId, target_component: v.compId, coordinate_frame: 1, type_mask: 0x05c7,
          vx: limit(cmd.northMs, 15), vy: limit(cmd.eastMs, 15), vz: -limit(cmd.upMs, 4),
          yaw_rate: limit(cmd.yawRateDegS, 90) / RAD,
        });
        return { ok: true };
      }
      case 'ROI': {
        const ack = this.waitFor(v.sysId, (p) => p.name === 'COMMAND_ACK' && num(p.fields, 'command') === MAV.CMD.DO_SET_ROI_LOCATION, 1500);
        this.sendTo(v, 'COMMAND_INT', {
          target_system: v.sysId, target_component: v.compId, command: MAV.CMD.DO_SET_ROI_LOCATION,
          frame: MAV.FRAME.GLOBAL, param1: 0, param2: 0, param3: 0, param4: 0,
          x: Math.round(cmd.latDeg * 1e7), y: Math.round(cmd.lonDeg * 1e7), z: cmd.altMslM,
        });
        const p = await ack;
        return this.toResult(v, '관심 지점(ROI)', p ? num(p.fields, 'result') : null, sent);
      }
      case 'ROI_NONE':
        return this.toResult(v, 'ROI 해제', await this.commandLong(v, MAV.CMD.DO_SET_ROI_NONE, []), sent);
      case 'CHANGE_SPEED': {
        if (!(cmd.speedMs > 0 && cmd.speedMs <= 60)) return { ok: false, message: '속도 변경: 0~60 m/s 로 넣으세요' };
        // param1 1 = 대지 속도, param3 -1 = 스로틀은 그대로
        return this.toResult(v, '속도 변경', await this.commandLong(v, MAV.CMD.DO_CHANGE_SPEED, [1, cmd.speedMs, -1]), sent);
      }
      case 'CHANGE_ALT': {
        if (!inAir) return { ok: false, message: '고도 변경: 비행 중이 아님' };
        if (!v.hasPos) return { ok: false, message: '고도 변경: 기체 위치를 아직 모름' };
        return this.command(sysId, { type: 'GOTO', latDeg: v.latDeg, lonDeg: v.lonDeg, altRelM: cmd.altRelM });
      }
      case 'EMERGENCY_STOP':
        // 21196 = 공중에서도 강제로 시동을 끈다
        return this.toResult(v, '비상정지', await this.commandLong(v, MAV.CMD.COMPONENT_ARM_DISARM, [0, 21196]), sent);
      case 'GO_AROUND':
        return this.toResult(v, '착륙 중단', await this.commandLong(v, MAV.CMD.DO_GO_AROUND, []), sent);
      case 'VTOL_TRANSITION':
        // 3 = 멀티콥터, 4 = 고정익
        return this.toResult(v, cmd.to === 'fw' ? '고정익 전환' : '멀티콥터 전환', await this.commandLong(v, MAV.CMD.DO_VTOL_TRANSITION, [cmd.to === 'fw' ? 4 : 3]), sent);
      case 'SET_SERVO':
        if (!(cmd.channel >= 1 && cmd.channel <= 32 && cmd.pwm >= 500 && cmd.pwm <= 2500)) return { ok: false, message: '서보: 채널 1~32, PWM 500~2500' };
        return this.toResult(v, `서보 ${cmd.channel}`, await this.commandLong(v, MAV.CMD.DO_SET_SERVO, [cmd.channel, cmd.pwm]), sent);
      case 'SET_RELAY':
        return this.toResult(v, `릴레이 ${cmd.relay}`, await this.commandLong(v, MAV.CMD.DO_SET_RELAY, [cmd.relay, cmd.on ? 1 : 0]), sent);
      case 'GRIPPER':
        // param2: 0 = 놓기, 1 = 잡기
        return this.toResult(v, cmd.release ? '투하(그리퍼 놓기)' : '그리퍼 잡기', await this.commandLong(v, MAV.CMD.DO_GRIPPER, [1, cmd.release ? 0 : 1]), sent);
      case 'GIMBAL': {
        const pitch = Math.max(-90, Math.min(45, cmd.pitchDeg));
        const yaw = Math.max(-180, Math.min(180, cmd.yawDeg));
        // 새 방식(짐벌 관리자)을 먼저 쓰고, 모르는 기체는 옛 방식(마운트 제어)으로 보낸다
        let r = await this.commandLong(v, MAV.CMD.DO_GIMBAL_MANAGER_PITCHYAW, [pitch, yaw, NaN, NaN, 0, 0, 0]);
        if (r === MAV.RESULT.UNSUPPORTED || r === null) r = await this.commandLong(v, MAV.CMD.DO_MOUNT_CONTROL, [pitch, 0, yaw, 0, 0, 0, 2]);
        return this.toResult(v, '짐벌', r, sent);
      }
      case 'CAMERA_PHOTO': {
        let r = await this.commandLong(v, MAV.CMD.IMAGE_START_CAPTURE, [0, 0, 1, 0], 3000);
        // 응답이 없을 때 옛 방식으로 또 보내면 두 장이 찍힐 수 있다 → 모르는 명령이라고 답했을 때만
        if (r === MAV.RESULT.UNSUPPORTED) r = await this.commandLong(v, MAV.CMD.DO_DIGICAM_CONTROL, [0, 0, 0, 0, 1], 3000);
        return this.toResult(v, '사진 촬영', r, sent);
      }
      case 'CAMERA_VIDEO':
        return this.toResult(v, cmd.on ? '녹화 시작' : '녹화 정지', await this.commandLong(v, cmd.on ? MAV.CMD.VIDEO_START_CAPTURE : MAV.CMD.VIDEO_STOP_CAPTURE, [0, 0]), sent);
      case 'CAMERA_ZOOM':
        // param1 2 = 범위(0~100 %) 로 지정
        return this.toResult(v, '카메라 줌', await this.commandLong(v, MAV.CMD.SET_CAMERA_ZOOM, [2, Math.max(0, Math.min(100, cmd.percent))]), sent);
      case 'SET_CURRENT': {
        const count = v.mission?.items.length ?? 0;
        if (!(Number.isInteger(cmd.index) && cmd.index >= 0 && cmd.index < count)) return { ok: false, message: '임무 항목 지정: 올라가 있는 임무에 없는 번호' };
        return this.toResult(v, `임무 ${cmd.index + 1}번부터`, await this.commandLong(v, MAV.CMD.DO_SET_MISSION_CURRENT, [cmd.index + v.missionSeqOffset, 0]), sent);
      }
      case 'MOTOR_TEST': {
        if (v.armed) return { ok: false, message: '모터 시험: 시동이 꺼져 있을 때만 할 수 있음' };
        if (!(cmd.motor >= 1 && cmd.motor <= 12 && cmd.throttlePct >= 0 && cmd.throttlePct <= 30 && cmd.seconds > 0 && cmd.seconds <= 10)) {
          return { ok: false, message: '모터 시험: 모터 1~12, 출력 0~30 %, 시간 10초 이하' };
        }
        // param2 0 = 출력을 % 로, param6 0 = 기본 순서
        return this.toResult(v, `모터 ${cmd.motor} 시험`, await this.commandLong(v, MAV.CMD.DO_MOTOR_TEST, [cmd.motor, 0, cmd.throttlePct, cmd.seconds, 0, 0], 4000), sent);
      }
      case 'CALIBRATE': {
        if (v.armed) return { ok: false, message: '보정: 시동이 꺼져 있을 때만 할 수 있음' };
        const C = MAV.CMD;
        const r = cmd.what === 'gyro' ? await this.commandLong(v, C.PREFLIGHT_CALIBRATION, [1], 15_000)
          : cmd.what === 'baro' ? await this.commandLong(v, C.PREFLIGHT_CALIBRATION, [0, 0, 1], 15_000)
            : cmd.what === 'level' ? await this.commandLong(v, C.PREFLIGHT_CALIBRATION, [0, 0, 0, 0, 2], 15_000)
              : cmd.what === 'accel' ? await this.commandLong(v, C.PREFLIGHT_CALIBRATION, [0, 0, 0, 0, 1], 15_000)
              : cmd.what === 'accel-simple' ? await this.commandLong(v, C.PREFLIGHT_CALIBRATION, [0, 0, 0, 0, 4], 15_000)
              // param2 = 실패하면 다시 시도, param3 = 끝나면 기체가 스스로 저장
              : cmd.what === 'compass-start' ? await this.commandLong(v, C.DO_START_MAG_CAL, [0, 1, 0, 0, 0])
              : cmd.what === 'compass-start-auto' ? await this.commandLong(v, C.DO_START_MAG_CAL, [0, 1, 1, 0, 0])
                : cmd.what === 'compass-accept' ? await this.commandLong(v, C.DO_ACCEPT_MAG_CAL, [0])
                  : await this.commandLong(v, C.DO_CANCEL_MAG_CAL, [0]);
        const label = { gyro: '자이로 보정', baro: '기압계 보정', level: '수평 보정', accel: '가속도계 6면 보정 시작', 'accel-simple': '가속도계 간단 보정', 'compass-start': '나침반 보정 시작', 'compass-start-auto': '나침반 보정 시작 (자동 저장)', 'compass-accept': '나침반 보정 저장', 'compass-cancel': '나침반 보정 취소' }[cmd.what];
        return this.toResult(v, label, r, sent);
      }
      case 'ACCEL_POS': {
        if (v.armed) return { ok: false, message: '보정: 시동이 꺼져 있을 때만 할 수 있음' };
        if (!(cmd.position >= 1 && cmd.position <= 6)) return { ok: false, message: '보정 자세 번호가 잘못됨' };
        // 기체는 이 알림에 따로 응답하지 않고, 다음 자세 요구나 결과 메시지로 답한다
        this.sendTo(v, 'COMMAND_LONG', { target_system: v.sysId, target_component: v.compId, command: MAV.CMD.ACCELCAL_VEHICLE_POS, param1: cmd.position });
        return { ok: true };
      }
      case 'REBOOT':
        if (v.armed) return { ok: false, message: '재시작: 시동이 꺼져 있을 때만 할 수 있음' };
        return this.toResult(v, '기체 재시작', await this.commandLong(v, MAV.CMD.PREFLIGHT_REBOOT_SHUTDOWN, [1], 4000), sent);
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

  /**
   * 기체의 설정값 전부를 받는다. 목록을 요청해 몰려오는 값을 모으고, 빠진 번호는 번호로 다시 요청한다 (두 번까지).
   * 그래도 빠진 것이 있으면 missing 에 개수를 담아 알린다 (조용히 빠뜨리지 않는다).
   */
  listParams(sysId: number): Promise<ParamResult & { count?: number; missing?: number }> {
    // 여러 화면이 동시에 달라고 하면 한 번 받는 것을 나눠 쓴다
    let job = this.paramLists.get(sysId);
    if (!job) {
      job = this.readAllParams(sysId).finally(() => this.paramLists.delete(sysId));
      this.paramLists.set(sysId, job);
    }
    return job;
  }

  private async readAllParams(sysId: number): Promise<ParamResult & { count?: number; missing?: number }> {
    const v = this.vehicles.get(sysId);
    if (!v) return { ok: false, message: `기체 ${sysId} 가 연결되어 있지 않음` };
    const byIndex = new Map<number, { name: string; value: number }>();
    let total = 0;
    let lastAt = Date.now();
    const tap = (p: MavPacket): void => {
      if (p.sysId !== sysId || p.name !== 'PARAM_VALUE') return;
      const index = num(p.fields, 'param_index');
      const count = num(p.fields, 'param_count');
      if (index >= 65535) return; // 목록 밖의 값 (이름으로 읽은 응답)
      if (count > total) total = count;
      byIndex.set(index, { name: String(p.fields.param_id ?? '').replace(/\0+$/, '').trim(), value: num(p.fields, 'param_value') });
      lastAt = Date.now();
    };
    this.taps.add(tap);
    try {
      const idle = async (ms: number, limitMs: number): Promise<void> => {
        const end = Date.now() + limitMs;
        while (Date.now() < end && Date.now() - lastAt < ms && !(total > 0 && byIndex.size >= total)) await new Promise((r) => setTimeout(r, 50));
      };
      for (let attempt = 0; attempt < 2 && total === 0; attempt++) {
        lastAt = Date.now();
        this.sendTo(v, 'PARAM_REQUEST_LIST', { target_system: v.sysId, target_component: v.compId });
        await idle(1500, 60_000);
      }
      if (total === 0) return { ok: false, message: '설정값 목록: 기체 응답 없음' };
      for (let round = 0; round < 2 && byIndex.size < total; round++) {
        for (let i = 0; i < total; i++) {
          if (byIndex.has(i)) continue;
          this.sendTo(v, 'PARAM_REQUEST_READ', { target_system: v.sysId, target_component: v.compId, param_id: '', param_index: i });
          await new Promise((r) => setTimeout(r, 15));
        }
        lastAt = Date.now();
        await idle(800, 10_000);
      }
      const values: Record<string, number | null> = {};
      for (const { name, value } of byIndex.values()) if (name) values[name] = value;
      const missing = total - byIndex.size;
      return { ok: true, values, count: total, missing, message: missing ? `설정값 ${total}개 중 ${missing}개를 받지 못함` : undefined };
    } finally {
      this.taps.delete(tap);
    }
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
      const raw = item.raw;
      const params: Fields = raw ? { param1: raw.params[0], param2: raw.params[1], param3: raw.params[2], param4: raw.params[3] } : {};
      switch (item.kind) {
        case 'TAKEOFF':
          wire.push({ command: MAV.CMD.NAV_TAKEOFF, frame: MAV.FRAME.GLOBAL_RELATIVE_ALT, x: 0, y: 0, z: item.altRelM });
          break;
        case 'WAYPOINT':
          wire.push({ command: raw?.command ?? MAV.CMD.NAV_WAYPOINT, frame: MAV.FRAME.GLOBAL_RELATIVE_ALT, ...params, ...pos });
          break;
        case 'OTHER':
          if (raw) wire.push({ command: raw.command, frame: raw.frame, ...params, x: raw.x, y: raw.y, z: raw.z });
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
    if (!Array.isArray(mission?.items) || mission.items.length === 0) return { ok: false, message: '임무 업로드: 항목이 없음' };
    if (mission.items.some((i) => i.kind === 'OTHER' && !i.raw)) return { ok: false, message: '임무 업로드: 내용을 알 수 없는 항목이 있음' };
    if (v.missionBusy) return { ok: false, message: '임무 업로드: 다른 임무 전송이 진행 중' };
    v.missionBusy = true;
    try {
      const wire = this.missionToWire(v, mission);
      const target = { target_system: v.sysId, target_component: v.compId, mission_type: 0 };
      const isReply = (p: MavPacket): boolean =>
        p.name === 'MISSION_REQUEST_INT' || p.name === 'MISSION_REQUEST' || p.name === 'MISSION_ACK';
      let lastSeq = -1;
      let timeouts = 0;
      // 실패해도 기체에 있던 임무가 이미 지워졌거나 잘렸을 수 있다 → 무엇이 남았는지 기체에서 다시 읽어 화면에 알린다
      const failed = async (message: string): Promise<CommandResult> => {
        if (lastSeq >= 0) this.setMission(v, await this.readMission(v, 1) ?? { name: '기체 임무를 확인하지 못함', createdAtMs: Date.now(), items: [] });
        return { ok: false, message };
      };
      let next = this.waitFor(v.sysId, isReply, 1500);
      this.sendTo(v, 'MISSION_COUNT', { ...target, count: wire.length });

      for (;;) {
        const p = await next;
        if (!p) {
          if (++timeouts >= 5) {
            const shown = Math.max(0, lastSeq + 1 - v.missionSeqOffset);
            return failed(`임무 업로드 안 됨: 기체 응답 없음 (${shown}/${mission.items.length} 항목까지 전송)`);
          }
          next = this.waitFor(v.sysId, isReply, 1500);
          if (lastSeq < 0) this.sendTo(v, 'MISSION_COUNT', { ...target, count: wire.length });
          else this.sendTo(v, 'MISSION_ITEM_INT', { ...target, seq: lastSeq, current: 0, autocontinue: 1, ...wire[lastSeq] });
          continue;
        }
        if (p.name === 'MISSION_ACK') {
          const type = num(p.fields, 'type');
          if (type === 0) break;
          // 같은 항목이 두 번 닿으면 '순번이 맞지 않음'을 보내고 받기는 계속한다 → 실패로 보지 않고 다음 요청을 기다린다
          if (type === 13 && lastSeq >= 0 && ++timeouts < 5) { next = this.waitFor(v.sysId, isReply, 1500); continue; }
          const shown = Math.max(1, lastSeq + 1 - v.missionSeqOffset);
          const why = MISSION_ACK_TEXT[type] ?? (type >= 6 && type <= 12 ? '항목 값이 허용 범위를 벗어남' : `사유 코드 ${type}`);
          return failed(`임무 업로드 실패 · 항목 ${shown}/${mission.items.length}: ${why}`);
        }
        timeouts = 0;
        const seq = num(p.fields, 'seq');
        if (seq >= wire.length) return failed(`임무 업로드 실패: 기체가 없는 항목(${seq})을 요청함`);
        lastSeq = seq;
        next = this.waitFor(v.sysId, isReply, 1500);
        this.sendTo(v, 'MISSION_ITEM_INT', { ...target, seq, current: 0, autocontinue: 1, ...wire[seq] });
      }
      this.setMission(v, mission);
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
      return await this.readMission(v);
    } finally {
      v.missionBusy = false;
    }
  }

  private async readMission(v: Vehicle, tries = 3): Promise<Mission | null> {
    const target = { target_system: v.sysId, target_component: v.compId, mission_type: 0 };
    let countPacket: MavPacket | null = null;
    for (let attempt = 0; attempt < tries && !countPacket; attempt++) {
      const wait = this.waitFor(v.sysId, (p) => p.name === 'MISSION_COUNT', 1500);
      this.sendTo(v, 'MISSION_REQUEST_LIST', target);
      countPacket = await wait;
    }
    if (!countPacket) return null;
    const count = num(countPacket.fields, 'count');
    const got: Fields[] = [];
    for (let seq = 0; seq < count; seq++) {
      let item: MavPacket | null = null;
      for (let attempt = 0; attempt < 3 && !item; attempt++) {
        const wait = this.waitFor(v.sysId, (p) => p.name === 'MISSION_ITEM_INT' && num(p.fields, 'seq') === seq, 1500);
        this.sendTo(v, 'MISSION_REQUEST_INT', { ...target, seq });
        item = await wait;
      }
      if (!item) return null;
      got.push(item.fields);
    }
    this.sendTo(v, 'MISSION_ACK', { ...target, type: 0 });
    return { name: '기체에 저장된 임무', createdAtMs: Date.now(), items: this.itemsFrom(v, got) };
  }

  /** 기체의 임무 항목(0번부터)을 화면의 항목으로 바꾼다 */
  private itemsFrom(v: Vehicle, got: Fields[]): MissionItem[] {
    const off = v.missionSeqOffset;
    const items: MissionItem[] = [];
    for (const f of got.slice(off)) {
      const command = num(f, 'command');
      const frame = num(f, 'frame');
      const raw: NonNullable<MissionItem['raw']> = {
        command, frame, params: [num(f, 'param1'), num(f, 'param2'), num(f, 'param3'), num(f, 'param4')], x: num(f, 'x'), y: num(f, 'y'), z: num(f, 'z'),
      };
      // 해발 고도로 적힌 항목(0·5)은 이륙 지점 기준으로 바꾼다
      const amsl = frame === 0 || frame === 5;
      const geo = { latDeg: raw.x / 1e7, lonDeg: raw.y / 1e7, altRelM: amsl && v.home ? raw.z - v.home.altMslM : raw.z };
      const plain = command === MAV.CMD.NAV_WAYPOINT && raw.params.every((x) => !x);
      const placed = PLACED.has(command) && (raw.x !== 0 || raw.y !== 0) && frame !== 10 && frame !== 11 && (!amsl || v.home !== null);
      switch (command) {
        case MAV.CMD.NAV_TAKEOFF: items.push({ kind: 'TAKEOFF', ...geo }); break;
        case MAV.CMD.NAV_RETURN_TO_LAUNCH: items.push({ kind: 'RTL', ...geo }); break;
        case MAV.CMD.NAV_LAND: items.push({ kind: 'LAND', ...geo }); break;
        case MAV.CMD.DO_JUMP:
          items.push({ kind: 'JUMP', latDeg: 0, lonDeg: 0, altRelM: 0, jumpTo: num(f, 'param1') - off, repeat: num(f, 'param2') });
          break;
        default:
          // 자리가 없는 명령(카메라·속도 등)이나 지형 기준 고도는 경유점으로 꾸미지 않고 원래 내용 그대로 들고 있는다
          items.push(placed ? { kind: 'WAYPOINT', ...geo, ...(plain ? {} : { raw }) } : { kind: 'OTHER', latDeg: 0, lonDeg: 0, altRelM: 0, raw });
          break;
      }
    }
    return items;
  }
}
