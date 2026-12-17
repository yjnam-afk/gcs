import dgram from 'node:dgram';
import net from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LinkEvent, TelemetryFrame } from '../../src/core/types.ts';
import { SimVehicle } from '../sim/SimVehicle.ts';
import { Connections } from './connections.ts';
import { crc24q, ggaSentence, readSurvey, rtcmFragments, splitGnss, surveyInMessage, ubx } from './rtcm.ts';
import { isSlow, recognize, type PortInfo, type SerialDriver } from './serial.ts';
import { VehicleLink } from './VehicleLink.ts';

/** 검사값이 맞는 RTCM3 하나 (내용은 번호 말고는 뜻이 없다) */
function rtcm(type: number, size: number): Uint8Array {
  const out = new Uint8Array(size + 6);
  out.set([0xd3, size >> 8, size & 0xff, type >> 4, (type & 15) << 4]);
  for (let i = 5; i < size + 3; i += 1) out[i] = (i * 37) & 0xff;
  const crc = crc24q(out, size + 3);
  out.set([crc >> 16, (crc >> 8) & 0xff, crc & 0xff], size + 3);
  return out;
}
const join2 = (...list: Uint8Array[]): Uint8Array => Uint8Array.from(list.flatMap((b) => [...b]));
const until = async (test: () => boolean | Promise<boolean>, ms: number): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await test()) return true; await new Promise((r) => setTimeout(r, 25)); }
  return test();
};

describe('보정 신호 바이트', () => {
  it('공개된 RTCM 1005 예제의 검사값과 맞는다', () => {
    // RTCM 10403 문서의 예제 프레임
    const bytes = Uint8Array.from('D300133ED7D30202980EDEEF34B4BD62AC0941986F33360B98'.match(/../g)!.map((x) => parseInt(x, 16)));
    const { parts } = splitGnss(bytes);
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ kind: 'rtcm', type: 1005 });
  });

  it('섞여 들어온 것을 조각나 와도 갈라 내고, 깨진 것은 버린다', () => {
    const nmea = new TextEncoder().encode(ggaSentence(37.5, 126.9, 40, 12));
    const broken = rtcm(1074, 60);
    broken[20] ^= 1;
    const all = join2(Uint8Array.of(0xd3, 0x24, 0xb5), nmea, broken, ubx(1, 0x3b, new Uint8Array(40)), rtcm(1084, 200));
    const kinds: string[] = [];
    let rest = new Uint8Array(0);
    for (let i = 0; i < all.length; i += 11) {
      const cut = splitGnss(join2(rest, all.subarray(i, i + 11)));
      rest = new Uint8Array(cut.rest);
      for (const p of cut.parts) kinds.push(p.kind === 'rtcm' ? `rtcm${p.type}` : p.kind);
    }
    expect(kinds).toEqual(['nmea', 'ubx', 'rtcm1084']);
  });

  it('조각 나누기: 딱 떨어지면 빈 조각으로 끝을 알리고, 720바이트를 넘으면 보내지 않는다', () => {
    expect(rtcmFragments(new Uint8Array(180), 1)!.map((f) => f.len)).toEqual([180]);
    expect(rtcmFragments(new Uint8Array(360), 1)!.map((f) => f.len)).toEqual([180, 180, 0]);
    expect(rtcmFragments(new Uint8Array(720), 33)!.map((f) => f.flags)).toEqual([9, 11, 13, 15]);
    expect(rtcmFragments(new Uint8Array(721), 1)).toBeNull();
  });

  it('GGA 는 분이 60으로 넘치지 않는다', () => {
    expect(ggaSentence(36.99999999999, 127.5, 10, 20)).toContain(',3700.00000,N,12730.00000,E,1,12,');
  });

  it('측량 설정문은 온전한 UBX 이고 저장 영역은 건드리지 않는다', () => {
    const p = splitGnss(surveyInMessage(180, 2)).parts[0];
    expect(p).toMatchObject({ kind: 'ubx', cls: 6, id: 0x8a });
    if (p.kind === 'ubx') expect(p.payload[1]).toBe(1);
  });
});

/** 가짜 포트 하나: 속도가 맞으면 실제 바이트, 틀리면 쓰레기 */
class FakePort {
  baud = 0;
  plugged = true;
  info: PortInfo;
  realBaud: number;
  onWrite: (b: Uint8Array) => void = () => undefined;
  private onData: ((b: Uint8Array) => void) | null = null;
  private onClose: (() => void) | null = null;
  constructor(info: PortInfo, realBaud: number) { this.info = info; this.realBaud = realBaud; }
  feed(b: Uint8Array): void {
    if (!this.onData) return;
    const good = this.baud === this.realBaud;
    for (let i = 0; i < b.length; i += 9) this.onData(good ? b.slice(i, i + 9) : b.slice(i, i + 9).map((x) => (x * 7 + 13) & 0xff));
  }
  unplug(): void { this.plugged = false; const c = this.onClose; this.onData = null; this.onClose = null; c?.(); }
  open(baud: number, onData: (b: Uint8Array) => void, onClose: () => void): void { this.baud = baud; this.onData = onData; this.onClose = onClose; }
  close(): void { this.onData = null; this.onClose = null; }
}

describe('시리얼 포트와 RTK (가짜 포트, 실제 MAVLink)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gcs-links-'));
  const file = join(dir, 'links.json');
  const modem = new FakePort({ path: 'COM7', name: '모뎀 (COM7)', vendorId: '0403', productId: '6015', serialNumber: 'A1' }, 115200);
  const base = new FakePort({ path: 'COM9', name: '수신기 (COM9)', vendorId: '1546', productId: '01a9', serialNumber: '' }, 57600);
  const driver: SerialDriver = {
    list: async () => [modem, base].filter((p) => p.plugged).map((p) => ({ ...p.info })),
    open: async (path, baud, onData, onClose) => {
      const p = [modem, base].find((x) => x.info.path === path && x.plugged);
      if (!p) throw new Error('File not found');
      p.open(baud, onData, onClose);
      return { write: (b) => p.onWrite(b), close: () => p.close() };
    },
  };
  const link = new VehicleLink({ udpPort: 24580, bindAddress: '127.0.0.1', gcsSysId: 255, simulated: false });
  const links = new Connections(link, file, driver, 1300);
  const sim = new SimVehicle({ sysId: 4, home: { latDeg: 37.6, lonDeg: 127, altMslM: 50 }, gcsHost: '127.0.0.1', gcsPort: 24581 });
  const udp = dgram.createSocket('udp4');
  let sent = 0;
  let last: TelemetryFrame | null = null;

  beforeAll(async () => {
    await new Promise<void>((r) => udp.bind(24581, '127.0.0.1', () => r()));
    udp.on('message', (d, from) => {
      modem.onWrite = (b) => { sent += 1; udp.send(b, from.port, from.address); };
      modem.feed(d);
    });
    link.on('event', (e: LinkEvent) => { if (e.type === 'frame') last = e.frame; });
    await link.start();
    await sim.start();
    links.start();
  });
  afterAll(async () => {
    links.stop();
    sim.stop();
    link.stop();
    await new Promise<void>((r) => udp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('포트를 고르면 맞는 속도를 찾아 기체를 붙이고 명령이 오간다', async () => {
    expect((await links.status()).ports.map((p) => p.state)).toEqual(['off', 'off']);
    expect((await links.open('COM99')).ok).toBe(false);
    expect((await links.open('COM7')).ok).toBe(true);
    expect(await until(() => last?.sysId === 4, 9000)).toBe(true);
    const p = (await links.status()).ports.find((x) => x.path === 'COM7')!;
    expect(p).toMatchObject({ state: 'open', kind: 'mavlink', baud: 115200 });
    expect(sent).toBeGreaterThan(0);
    expect((await link.command(4, { type: 'SET_MODE', mode: 'GUIDED' })).ok).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8')).ports[0]).toMatchObject({ path: 'COM7', baud: 115200, kind: 'mavlink' });
  }, 15_000);

  it('뽑았다가 다른 구멍에 꽂아도(포트 이름이 바뀌어도) 다시 이어진다', async () => {
    modem.unplug();
    expect(await until(async () => (await links.status()).ports[0].state === 'missing', 3000)).toBe(true);
    modem.info = { ...modem.info, path: 'COM12', name: '모뎀 (COM12)' };
    modem.plugged = true;
    expect(await until(async () => (await links.status()).ports.some((p) => p.path === 'COM12' && p.state === 'open' && (p.quietMs ?? 9999) < 1000), 6000)).toBe(true);
  }, 15_000);

  it('기준국 수신기를 알아보고 측량을 걸고, 보정 신호를 기체까지 보낸다', async () => {
    const asked: number[] = [];
    let surveying = false;
    base.onWrite = (b) => {
      const p = splitGnss(b).parts[0];
      if (p?.kind !== 'ubx') return;
      asked.push(p.id);
      if (p.id === 0x8a) { surveying = true; base.feed(ubx(5, 1, Uint8Array.of(6, 0x8a))); }
      if (p.id === 0x3b) {
        const s = new Uint8Array(40);
        const v = new DataView(s.buffer);
        if (surveying) { v.setUint32(8, 42, true); v.setUint32(28, 15_000, true); s[37] = 1; }
        base.feed(ubx(1, 0x3b, s));
      }
    };
    const nmea = setInterval(() => base.feed(new TextEncoder().encode(ggaSentence(37.6, 127, 50, 12))), 300);
    expect((await links.open('COM9')).ok).toBe(true);
    expect(await until(async () => (await links.status()).rtk.base?.survey?.seconds === 42, 12_000)).toBe(true);
    clearInterval(nmea);
    expect(asked).toContain(0x8a);
    const st = (await links.status()).rtk;
    expect(st).toMatchObject({ source: 'base' });
    expect(st.base!.survey).toMatchObject({ accM: 1.5, active: true });
    expect(last!.gpsFix).toBe('3D');
    const feed = setInterval(() => { base.feed(rtcm(1005, 19)); base.feed(rtcm(1074, 354)); }, 300); // 354+6 = 360: 조각이 딱 떨어지는 크기
    expect(await until(() => last!.gpsFix === 'RTK_FIXED', 4000)).toBe(true);
    expect((await links.status()).rtk.types).toEqual([1005, 1074]);
    clearInterval(feed);
    links.close('COM9');
    expect((await links.status()).rtk.base).toBeNull();
  }, 25_000);

  it('인터넷 보정 서비스: 계정 확인, 기체 자리 알림, 비밀번호는 돌려주지 않음', async () => {
    let gga = '';
    let wrong = 0;
    const socks = new Set<net.Socket>();
    const caster = net.createServer((s) => {
      socks.add(s);
      s.on('error', () => undefined);
      s.on('data', (d) => {
        const t = d.toString('latin1');
        if (!t.startsWith('GET')) { gga += t; return; }
        if (!t.includes(Buffer.from('me:pw').toString('base64'))) { wrong += 1; s.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
        if (!t.startsWith('GET /VRS1 ')) { s.end('SOURCETABLE 200 OK\r\n\r\n'); return; }
        s.write('ICY 200 OK\r\n');
        const timer = setInterval(() => s.write(rtcm(1124, 300)), 200);
        s.on('close', () => clearInterval(timer));
      });
    });
    await new Promise<void>((r) => caster.listen(24582, '127.0.0.1', () => r()));
    const state = async (): Promise<string> => (await links.status()).rtk.ntrip!.message;
    const conf = { host: '127.0.0.1', port: 24582, mount: 'VRS1', user: 'me', password: 'no' };
    expect(links.setNtrip({ ...conf, mount: 'a\r\nb' }).ok).toBe(false);
    links.setNtrip({ ...conf });
    expect(await until(async () => (await state()) === '아이디 또는 비밀번호가 틀림', 3000)).toBe(true);
    expect(wrong).toBe(1);
    links.setNtrip({ ...conf, password: 'pw', mount: 'NOPE' });
    expect(await until(async () => (await state()) === '그런 마운트포인트가 없음', 3000)).toBe(true);
    links.setNtrip({ ...conf, password: '' }); // 비워 두면 기억한 비밀번호
    expect(await until(async () => (await links.status()).rtk.ntrip!.state === 'ok', 3000)).toBe(true);
    expect(await until(() => gga.startsWith('$GPGGA'), 2000)).toBe(true);
    expect(JSON.stringify(await links.status())).not.toContain('"pw"');
    expect(await until(() => last!.gpsFix === 'RTK_FIXED', 3000)).toBe(true);
    links.setNtrip(null);
    expect((await links.status()).rtk.source).toBeNull();
    for (const s of socks) s.destroy();
    await new Promise<void>((r) => caster.close(() => r()));
    expect(existsSync(`${file}.tmp`)).toBe(false);
  }, 20_000);

  it('모뎀만 좁은 길로 본다', () => {
    expect(isSlow({ vendorId: '0403', baud: 57600 })).toBe(true);
    expect(isSlow({ vendorId: '0403', baud: 921600 })).toBe(false);
    expect(isSlow({ vendorId: '2dae', baud: 57600 })).toBe(false); // 비행 제어기에 바로 꽂은 USB
    expect(recognize(new Uint8Array(500).fill(0xd3))).toBeNull();
  });
});

const meta = readSurvey(new Uint8Array(10));
it('짧은 측량 답은 무시한다', () => expect(meta).toBeNull());
