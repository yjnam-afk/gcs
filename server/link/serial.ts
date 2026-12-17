/**
 * USB·텔레메트리 모뎀(시리얼 포트) 연결.
 * 포트를 고르면 통신 속도를 바꿔 가며 듣고, 무엇이 달렸는지 스스로 알아낸다:
 *   MAVLink 가 들리면 기체(또는 모뎀), RTCM3·UBX·NMEA 가 들리면 RTK 기준국 수신기.
 * 한 번 고른 포트는 기억해 두고, 뽑았다 꽂거나 서버를 다시 켜도 다시 잇는다.
 */
import { readFrames } from '../mavlink/codec.ts';
import { splitGnss } from './rtcm.ts';

export interface PortInfo { path: string; name: string; vendorId: string; productId: string; serialNumber: string }
export interface SerialIo { write(bytes: Uint8Array): void; close(): void }
export interface SerialDriver {
  list(): Promise<PortInfo[]>;
  open(path: string, baud: number, onData: (chunk: Uint8Array) => void, onClose: () => void): Promise<SerialIo>;
}
export type PortKind = 'mavlink' | 'gnss';
/** 다시 이을 포트 (파일에 남긴다) */
export interface SavedPort { path: string; vendorId: string; productId: string; serialNumber: string; baud: number | null; kind: PortKind | null }
export interface PortStatus {
  path: string;
  name: string;
  /** off 안 씀 · probing 신호 찾는 중 · open 이어짐 · missing 뽑혀 있음 · failed 열지 못함 */
  state: 'off' | 'probing' | 'open' | 'missing' | 'failed';
  kind: PortKind | null;
  baud: number | null;
  message: string;
  /** 마지막으로 무엇이든 받은 뒤 지난 시간 */
  quietMs: number | null;
}
/** 이어진 포트에서 오는 것을 받는 쪽 */
export interface PortSink { data(chunk: Uint8Array): void; close(): void }

interface Port extends SavedPort {
  name: string;
  state: PortStatus['state'];
  message: string;
  io: SerialIo | null;
  sink: PortSink | null;
  rxAtMs: number;
  /** 끊거나 다시 열면 올라간다. 옛 작업이 뒤늦게 끼어들지 못하게 한다 */
  turn: number;
  busy: boolean;
}

/** 흔한 것부터: 모뎀 57600, 보조 컴퓨터·USB 115200, 빠른 모뎀 921600, 수신기 38400·9600 */
export const BAUDS = [57600, 115200, 921600, 38400, 9600];
/** USB-시리얼 변환 칩 (텔레메트리 모뎀이 이것을 쓴다). 기체에 바로 꽂은 USB 와 달리 좁은 길이다 */
const BRIDGE_CHIPS = new Set(['0403', '10c4', '1a86', '067b']);
export const isSlow = (p: { vendorId: string; baud: number | null }): boolean => (p.baud ?? 0) <= 115200 && BRIDGE_CHIPS.has(p.vendorId.toLowerCase());

/** 들은 것이 무엇인지. 온전한(검사값이 맞는) 조각이 있어야 정한다 */
export function recognize(bytes: Uint8Array): PortKind | null {
  if (readFrames(bytes, true).frames.some((f) => f.def !== undefined)) return 'mavlink';
  return splitGnss(bytes).parts.length ? 'gnss' : null;
}

export class SerialHub {
  private ports = new Map<string, Port>();
  private timer: NodeJS.Timeout | null = null;
  private seen: PortInfo[] = [];
  private ticking = false;
  private stopped = false;
  private readonly driver: SerialDriver;
  private readonly attach: (port: SavedPort & { baud: number; kind: PortKind }, io: SerialIo) => PortSink;
  private readonly changed: () => void;
  private readonly probeMs: number;

  constructor(options: { driver: SerialDriver; saved?: SavedPort[]; attach: SerialHub['attach']; changed?: () => void; probeMs?: number }) {
    this.driver = options.driver;
    this.attach = options.attach;
    this.changed = options.changed ?? (() => undefined);
    this.probeMs = options.probeMs ?? 2500; // 기체의 하트비트는 1초에 한 번이다
    for (const s of options.saved ?? []) this.ports.set(s.path, this.fresh(s, s.path));
  }

  private fresh(s: SavedPort, name: string): Port {
    return { path: s.path, vendorId: s.vendorId, productId: s.productId, serialNumber: s.serialNumber, baud: s.baud, kind: s.kind, name, state: 'missing', message: '', io: null, sink: null, rxAtMs: 0, turn: 0, busy: false };
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), 2000);
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    for (const p of this.ports.values()) this.drop(p);
  }

  saved(): SavedPort[] {
    return [...this.ports.values()].map(({ path, vendorId, productId, serialNumber, baud, kind }) => ({ path, vendorId, productId, serialNumber, baud, kind }));
  }

  async status(): Promise<PortStatus[]> {
    await this.refresh();
    const now = Date.now();
    const used = [...this.ports.values()].map((p): PortStatus => ({ path: p.path, name: p.name, state: p.state, kind: p.kind, baud: p.baud, message: p.message, quietMs: p.state === 'open' && p.rxAtMs ? now - p.rxAtMs : null }));
    const rest = this.seen.filter((s) => !this.ports.has(s.path)).map((s): PortStatus => ({ path: s.path, name: s.name, state: 'off', kind: null, baud: null, message: '', quietMs: null }));
    return [...used, ...rest];
  }

  /** 포트를 쓰기 시작한다. 컴퓨터에 실제로 있는 포트만 받는다 */
  async open(path: string): Promise<{ ok: boolean; message?: string }> {
    await this.refresh();
    const found = this.seen.find((s) => s.path === path);
    if (!found) return { ok: false, message: '그 포트가 없음. 케이블을 확인하세요' };
    if (!this.ports.has(path)) {
      this.ports.set(path, this.fresh({ ...found, baud: null, kind: null }, found.name));
      this.changed();
    }
    void this.tick();
    return { ok: true };
  }

  close(path: string): { ok: boolean; message?: string } {
    const p = this.ports.get(path);
    if (!p) return { ok: false, message: '쓰고 있지 않은 포트' };
    this.drop(p);
    this.ports.delete(path);
    this.changed();
    return { ok: true };
  }

  private drop(p: Port): void {
    p.turn += 1;
    const { io, sink } = p;
    p.io = null;
    p.sink = null;
    io?.close();
    sink?.close();
  }

  private async refresh(): Promise<void> {
    try { this.seen = await this.driver.list(); } catch (err) { console.error('[serial] 포트 목록을 읽지 못함:', (err as Error).message); }
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.stopped || !this.ports.size) return;
    this.ticking = true;
    await this.refresh();
    this.ticking = false;
    if (this.stopped) return;
    for (const p of [...this.ports.values()]) {
      if (p.io || p.busy) continue;
      let here = this.seen.find((s) => s.path === p.path);
      // 다른 USB 구멍에 꽂으면 포트 이름이 바뀐다 → 장치 고유 번호로 찾는다
      if (!here && p.serialNumber) here = this.seen.find((s) => s.serialNumber === p.serialNumber && s.vendorId === p.vendorId && s.productId === p.productId && !this.ports.has(s.path));
      if (!here) { p.state = 'missing'; p.message = ''; continue; }
      if (here.path !== p.path) {
        this.ports.delete(p.path);
        p.path = here.path;
        this.ports.set(p.path, p);
        this.changed();
      }
      p.name = here.name;
      p.busy = true;
      void this.connect(p).finally(() => { p.busy = false; });
    }
  }

  private async connect(p: Port): Promise<void> {
    const turn = p.turn;
    const gone = (): boolean => this.stopped || p.turn !== turn;
    try {
      if (p.baud === null || p.kind === null) {
        p.state = 'probing';
        const found = await this.probe(p, gone);
        if (!found || gone()) return; // 못 찾으면 다음 차례에 처음부터 다시 듣는다 (기체 전원을 나중에 켜도 된다)
        p.baud = found.baud;
        p.kind = found.kind;
        this.changed();
      }
      let sink: PortSink | null = null;
      const early: Uint8Array[] = [];
      const io = await this.driver.open(p.path, p.baud, (chunk) => {
        if (gone()) return;
        p.rxAtMs = Date.now();
        if (sink) sink.data(chunk); else early.push(chunk);
      }, () => {
        if (gone()) return;
        console.log(`[serial] ${p.path} 끊김 · 다시 꽂으면 이어짐`);
        p.state = 'missing';
        this.drop(p);
      });
      if (gone()) { io.close(); return; }
      p.io = io;
      p.state = 'open';
      p.message = '';
      p.rxAtMs = 0;
      sink = this.attach({ ...p, baud: p.baud, kind: p.kind }, io);
      p.sink = sink;
      for (const chunk of early) sink.data(chunk);
      console.log(`[serial] ${p.path} 연결됨 (${p.kind === 'mavlink' ? '기체' : 'RTK 기준국'}, ${p.baud})`);
    } catch (err) {
      if (gone()) return;
      p.state = 'failed';
      const text = (err as Error).message;
      p.message = /access denied|busy|lock/i.test(text) ? '다른 프로그램이 이 포트를 쓰고 있음' : /permission/i.test(text) ? '포트를 열 권한이 없음' : `열지 못함: ${text}`;
    }
  }

  private async probe(p: Port, gone: () => boolean): Promise<{ baud: number; kind: PortKind } | null> {
    for (const baud of BAUDS) {
      p.message = `${baud}`;
      let heard = new Uint8Array(0);
      let kind: PortKind | null = null;
      let done: () => void = () => undefined;
      const wait = new Promise<void>((r) => { done = r; });
      const io = await this.driver.open(p.path, baud, (chunk) => {
        // 속도가 틀리면 쓰레기가 쏟아진다 → 끝 8 KB 만 본다
        const joined = new Uint8Array(heard.length + chunk.length);
        joined.set(heard);
        joined.set(chunk, heard.length);
        heard = joined.subarray(Math.max(0, joined.length - 8192)).slice();
        kind ??= recognize(heard);
        if (kind) done();
      }, () => done());
      const timer = setTimeout(done, this.probeMs);
      await wait;
      clearTimeout(timer);
      io.close();
      await new Promise((r) => setTimeout(r, 150)); // 운영체제가 포트를 놓을 시간
      if (gone()) return null;
      if (kind) return { baud, kind };
    }
    return null;
  }
}

/** 실제 시리얼 포트. 라이브러리는 처음 쓸 때 읽는다 (없거나 이 컴퓨터에서 안 돌아도 서버는 뜬다) */
export const systemSerial: SerialDriver = {
  async list() {
    const { SerialPort } = await import('serialport');
    const ports = await SerialPort.list();
    return ports.map((p) => ({
      path: p.path,
      name: (p as { friendlyName?: string }).friendlyName ?? p.manufacturer ?? p.path,
      vendorId: (p.vendorId ?? '').toLowerCase(), productId: (p.productId ?? '').toLowerCase(), serialNumber: p.serialNumber ?? '',
    }));
  },
  async open(path, baud, onData, onClose) {
    const { SerialPort } = await import('serialport');
    const port = new SerialPort({ path, baudRate: baud, autoOpen: false });
    await new Promise<void>((resolve, reject) => port.open((err) => (err ? reject(err) : resolve())));
    let closed = false;
    const end = (): void => { if (!closed) { closed = true; onClose(); } };
    port.on('data', (d: Buffer) => { if (!closed) onData(d); });
    port.on('error', (err) => { console.error(`[serial] ${path} 오류: ${err.message}`); if (port.isOpen) port.close(() => undefined); end(); });
    port.on('close', end);
    return {
      // 좁은 길이 밀리면 버린다: 늦게 도착하는 명령은 안 가느니만 못하다 (기체가 응답하지 않으면 다시 보낸다)
      write: (b) => { if (!closed && port.isOpen && port.writableLength < 16_384) port.write(Buffer.from(b)); },
      close: () => { closed = true; if (port.isOpen) port.close(() => undefined); },
    };
  },
};
