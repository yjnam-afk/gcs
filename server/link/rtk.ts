/**
 * RTK 보정 신호를 받아 기체들에 나눠 준다. 나오는 곳은 둘이다:
 *   인터넷 보정 서비스(NTRIP)  — 국토지리정보원 네트워크 RTK 등. 가상 기준점 방식이면 기체 자리를 10초마다 알려 준다
 *   USB 로 꽂은 기준국 수신기  — u-blox F9P 계열은 제자리 측량(survey-in)까지 자동으로 건다
 * 한 번에 한 곳의 것만 보낸다. 기준점이 바뀌면 기체 위치가 1~2 m 튀므로, 끊겨도 다른 곳으로 저절로 넘어가지 않는다.
 */
import net from 'node:net';
import { ggaSentence, readSurvey, splitGnss, surveyInMessage, ubx } from './rtcm.ts';

export interface NtripConfig { host: string; port: number; mount: string; user: string; password: string }
export interface RtkStatus {
  source: 'ntrip' | 'base' | null;
  /** 최근 5초 동안의 초당 바이트 */
  bytesPerS: number;
  /** 마지막 보정 신호 뒤 지난 시간 */
  ageMs: number | null;
  /** 받은 RTCM 번호들 */
  types: number[];
  /** 기체로 보내기엔 너무 커서 버린 수 */
  dropped: number;
  ntrip: { host: string; port: number; mount: string; user: string; state: 'connecting' | 'ok' | 'fail'; message: string } | null;
  base: { path: string; message: string; survey: { seconds: number; accM: number; valid: boolean; active: boolean } | null } | null;
}

const SURVEY_MIN_S = 180;
const SURVEY_ACC_M = 2;

export class RtkFeed {
  /** RTCM 한 개를 기체들에 보낸다. 너무 크면 false */
  private readonly send: (bytes: Uint8Array) => boolean;
  private readonly where: () => { latDeg: number; lonDeg: number; altMslM: number; sats: number } | null;
  private ntrip: NtripConfig | null = null;
  private ntripState: 'connecting' | 'ok' | 'fail' = 'connecting';
  private ntripMessage = '';
  private sock: net.Socket | null = null;
  private timers = new Set<NodeJS.Timeout>();
  private base: RtkStatus['base'] = null;
  private recent: Array<[number, number]> = [];
  private lastMs = 0;
  private types = new Map<number, number>();
  private dropped = 0;
  private stopped = false;
  private readonly retryMs: number;

  constructor(options: { send: RtkFeed['send']; where: RtkFeed['where']; retryMs?: number }) {
    this.send = options.send;
    this.where = options.where;
    this.retryMs = options.retryMs ?? 5000;
  }

  private get source(): 'ntrip' | 'base' | null { return this.ntrip ? 'ntrip' : this.base ? 'base' : null; }

  status(): RtkStatus {
    const now = Date.now();
    this.recent = this.recent.filter(([t]) => now - t < 5000);
    const n = this.ntrip;
    return {
      source: this.source,
      bytesPerS: Math.round(this.recent.reduce((a, [, b]) => a + b, 0) / 5),
      ageMs: this.lastMs ? now - this.lastMs : null,
      types: [...this.types].filter(([, t]) => now - t < 30_000).map(([k]) => k).sort((a, b) => a - b),
      dropped: this.dropped,
      // 비밀번호는 돌려주지 않는다
      ntrip: n && { host: n.host, port: n.port, mount: n.mount, user: n.user, state: this.ntripState, message: this.ntripMessage },
      base: this.base,
    };
  }

  private push(from: 'ntrip' | 'base', type: number, bytes: Uint8Array): void {
    if (from !== this.source) return;
    const now = Date.now();
    this.types.set(type, now);
    if (!this.send(bytes)) { this.dropped += 1; return; }
    this.lastMs = now;
    this.recent.push([now, bytes.length]);
    if (this.recent.length > 500) this.recent.splice(0, 250);
  }

  private reset(): void {
    this.recent = [];
    this.types.clear();
    this.lastMs = 0;
    this.dropped = 0;
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.sock?.destroy();
  }

  // ───── 인터넷 보정 서비스 (NTRIP) ─────

  /** 설정을 확인하고 잇는다. null 이면 끊는다. 잘못된 설정이면 이유를 돌려준다 */
  setNtrip(config: NtripConfig | null): string | null {
    if (config) {
      if (!/^[a-z0-9.-]{1,200}$/i.test(config.host)) return '서버 주소가 올바르지 않음';
      if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) return '포트가 올바르지 않음';
      if (!/^[\w.+-]{1,100}$/.test(config.mount)) return '마운트포인트가 올바르지 않음';
      if (/[\r\n:]/.test(config.user) || /[\r\n]/.test(config.password)) return '아이디·비밀번호에 쓸 수 없는 글자가 있음';
    }
    const old = this.sock;
    this.sock = null;
    old?.destroy();
    this.ntrip = config;
    this.ntripState = 'connecting';
    this.ntripMessage = '';
    this.reset();
    if (config) this.connect(config);
    return null;
  }

  ntripConfig(): NtripConfig | null { return this.ntrip; }

  private connect(config: NtripConfig): void {
    if (this.stopped || this.ntrip !== config) return;
    this.ntripState = this.ntripState === 'fail' ? 'fail' : 'connecting';
    const sock = net.connect({ host: config.host, port: config.port });
    this.sock = sock;
    const mine = (): boolean => this.sock === sock;
    const fail = (message: string): void => { if (mine()) { this.ntripState = 'fail'; this.ntripMessage = message; } sock.destroy(); };
    let head: Uint8Array | null = new Uint8Array(0);
    let rest: Uint8Array = new Uint8Array(0);
    const sendPlace = (): void => {
      const p = this.where();
      if (p && !sock.destroyed) sock.write(ggaSentence(p.latDeg, p.lonDeg, p.altMslM, p.sats));
    };
    // 내 자리를 보내는 것도 소켓에는 '움직임'이라 소켓의 시간 제한으로는 알 수 없다 → 받은 때를 따로 센다
    let heardMs = Date.now();
    sock.on('connect', () => {
      const auth = config.user || config.password ? `Authorization: Basic ${Buffer.from(`${config.user}:${config.password}`).toString('base64')}\r\n` : '';
      // HTTP/1.0 으로 물으면 새 방식(2.0) 서버도 조각내지 않은 바이트를 그대로 준다
      sock.write(`GET /${config.mount} HTTP/1.0\r\nUser-Agent: NTRIP gcs/1.0\r\nAccept: */*\r\n${auth}Connection: close\r\n\r\n`);
    });
    sock.on('data', (chunk: Buffer) => {
      if (!mine()) return;
      heardMs = Date.now();
      let body: Uint8Array = chunk;
      if (head) {
        const joined = Buffer.concat([head, chunk]);
        const text = joined.subarray(0, 2048).toString('latin1');
        const line = /^([^\r\n]*)\r?\n/.exec(text)?.[1];
        if (line === undefined && joined.length < 2048) { head = joined; return; }
        if (/^SOURCETABLE/i.test(line ?? '') || /content-type:\s*gnss\/sourcetable/i.test(text)) return fail('그런 마운트포인트가 없음');
        if (/\b401\b/.test(line ?? '')) return fail('아이디 또는 비밀번호가 틀림');
        if (!/^(ICY|HTTP\/1\.\d) 200/i.test(line ?? '')) return fail(`서버가 거절함: ${(line ?? '').slice(0, 60)}`);
        // 옛 방식은 첫 줄 뒤에 바로 신호가 오고, 새 방식은 빈 줄 뒤에 온다
        const blank = text.indexOf('\r\n\r\n');
        if (!/^ICY/i.test(line!) && blank < 0) { head = joined; return; }
        const start = /^ICY/i.test(line!) ? line!.length + 2 : blank + 4;
        head = null;
        body = joined.subarray(start);
        this.ntripMessage = '';
        sendPlace();
      }
      const joined = new Uint8Array(rest.length + body.length);
      joined.set(rest);
      joined.set(body, rest.length);
      const cut = splitGnss(joined);
      rest = cut.rest;
      for (const p of cut.parts) if (p.kind === 'rtcm') { this.ntripState = 'ok'; this.push('ntrip', p.type, p.bytes); }
    });
    const place = setInterval(() => {
      if (!head) sendPlace();
      if (Date.now() - heardMs < 20_000) return;
      // 가상 기준점 방식은 내 자리를 받아야 신호를 준다 → 기체가 없으면 끊지 않고 기다린다
      if (!head && !this.where()) { if (mine()) { this.ntripState = 'connecting'; this.ntripMessage = '기체가 붙어 자리를 알아야 신호가 옴'; } return; }
      fail('보정 신호가 오지 않음');
    }, 10_000);
    this.timers.add(place);
    sock.on('error', (err: NodeJS.ErrnoException) => {
      if (!mine()) return;
      this.ntripState = 'fail';
      this.ntripMessage = err.code === 'ENOTFOUND' ? '그런 주소가 없음' : err.code === 'ECONNREFUSED' ? '서버가 받지 않음' : `연결 실패 (${err.code ?? err.message})`;
    });
    sock.on('close', () => {
      clearInterval(place);
      this.timers.delete(place);
      if (!mine()) return;
      this.sock = null;
      if (this.ntripState !== 'fail') { this.ntripState = 'fail'; this.ntripMessage = '서버가 연결을 끊음'; }
      const again = setTimeout(() => { this.timers.delete(again); this.connect(config); }, this.retryMs);
      this.timers.add(again);
    });
  }

  // ───── USB 기준국 수신기 ─────

  /** 시리얼 포트에 기준국 수신기가 붙었다 */
  attachBase(path: string, write: (bytes: Uint8Array) => void): { data(chunk: Uint8Array): void; close(): void } {
    const base: NonNullable<RtkFeed['base']> = { path, message: '', survey: null };
    this.base = base;
    if (this.source === 'base') this.reset();
    let rest: Uint8Array = new Uint8Array(0);
    let hasBase = false; // 이미 기준국 위치(1005·1006)를 내고 있다 → 측량을 다시 걸면 기준점이 바뀌므로 건드리지 않는다
    let configured = false;
    let answered = false;
    write(ubx(0x01, 0x3b));
    const setup = setTimeout(() => {
      if (hasBase || base.survey?.valid || base.survey?.active) return;
      configured = true;
      write(surveyInMessage(SURVEY_MIN_S, SURVEY_ACC_M));
      setTimeout(() => { if (!answered && !hasBase) base.message = '설정에 응답이 없음. u-blox F9P 계열이 아니면 보정 신호(RTCM)를 내도록 미리 맞춰야 함'; }, 3000).unref();
    }, 4000);
    const poll = setInterval(() => write(ubx(0x01, 0x3b)), 1000);
    this.timers.add(setup);
    this.timers.add(poll);
    return {
      data: (chunk) => {
        const joined = new Uint8Array(rest.length + chunk.length);
        joined.set(rest);
        joined.set(chunk, rest.length);
        const cut = splitGnss(joined);
        rest = cut.rest;
        for (const p of cut.parts) {
          if (p.kind === 'rtcm') {
            if (p.type === 1005 || p.type === 1006) { hasBase = true; base.message = ''; }
            this.push('base', p.type, p.bytes);
          } else if (p.kind === 'ubx' && p.cls === 0x01 && p.id === 0x3b) {
            base.survey = readSurvey(p.payload);
          } else if (p.kind === 'ubx' && p.cls === 0x05 && p.payload[0] === 0x06 && p.payload[1] === 0x8a && configured) {
            answered = true;
            base.message = p.id === 1 ? '' : '수신기가 기준국 설정을 거부함 (RTK 기준국이 되는 모델인지 확인)';
          }
        }
      },
      close: () => {
        clearTimeout(setup);
        clearInterval(poll);
        this.timers.delete(setup);
        this.timers.delete(poll);
        if (this.base === base) this.base = null;
      },
    };
  }
}
