import dgram from 'node:dgram';
import net from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LinkEvent, TelemetryFrame } from '../../src/core/types.ts';
import { decodeAll, readFrames } from '../mavlink/codec.ts';
import { SimVehicle } from '../sim/SimVehicle.ts';
import { VehicleLink } from './VehicleLink.ts';

const UDP_PORT = 24570; // 링크의 UDP (이 시험에서는 쓰지 않는다)
const BRIDGE_UDP = 24571; // 시뮬레이션 기체가 보내는 곳
const TCP_PORT = 24572;
const HOME = { latDeg: 37.6, lonDeg: 127.0, altMslM: 100 };

describe('TCP 링크와 비행 기록 (실제 소켓)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gcs-tlog-'));
  const link = new VehicleLink({ udpPort: UDP_PORT, bindAddress: '127.0.0.1', gcsSysId: 255, simulated: true, tcp: [{ host: '127.0.0.1', port: TCP_PORT }], tlogDir: dir });
  const sim = new SimVehicle({ sysId: 7, home: HOME, gcsHost: '127.0.0.1', gcsPort: BRIDGE_UDP });
  // 기체(UDP) ↔ 링크(TCP) 사이의 다리. TCP 쪽으로는 일부러 7바이트씩 쪼개 보내 프레임이 조각나 와도 되는지 본다
  const udp = dgram.createSocket('udp4');
  let simAddr: { address: string; port: number } | null = null;
  let client: net.Socket | null = null;
  const server = net.createServer((sock) => {
    client = sock;
    sock.on('data', (d) => { if (simAddr) udp.send(d, simAddr.port, simAddr.address); });
    sock.on('error', () => undefined);
  });
  udp.on('message', (d, r) => {
    simAddr = { address: r.address, port: r.port };
    if (client && !client.destroyed) for (let i = 0; i < d.length; i += 7) client.write(d.subarray(i, i + 7));
  });
  let last: TelemetryFrame | null = null;
  const until = async (test: () => boolean, ms: number): Promise<boolean> => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (test()) return true; await new Promise((r) => setTimeout(r, 25)); }
    return test();
  };

  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(TCP_PORT, '127.0.0.1', () => r()));
    await new Promise<void>((r) => udp.bind(BRIDGE_UDP, '127.0.0.1', () => r()));
    link.on('event', (e: LinkEvent) => { if (e.type === 'frame') last = e.frame; });
    await link.start();
    await sim.start();
  });
  afterAll(async () => {
    sim.stop();
    link.stop();
    client?.destroy();
    udp.close();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('TCP 로 조각나 들어오는 MAVLink 로 기체를 붙이고 명령 응답까지 받는다', async () => {
    expect(await until(() => last !== null && last.sysId === 7 && last.gpsFix === '3D', 6000)).toBe(true);
    expect(link.source.label).toContain('TCP 127.0.0.1');
    const r = await link.command(7, { type: 'SET_MODE', mode: 'GUIDED' });
    expect(r.ok).toBe(true);
    expect(await until(() => last!.mode === 'GUIDED', 3000)).toBe(true);
  });

  it('주고받은 프레임을 시각과 함께 tlog 로 남긴다', async () => {
    const info = link.logs();
    expect(info.recording).toMatch(/\.tlog$/);
    await new Promise((r) => setTimeout(r, 400)); // 파일에 내려 쓰일 시간
    const bytes = readFileSync(join(dir, info.recording!));
    expect(bytes.length).toBeGreaterThan(500);
    // 8바이트 시각 + 프레임이 번갈아 나온다
    let i = 0;
    let frames = 0;
    let sawVehicle = false;
    let sawGcs = false;
    while (i + 8 < bytes.length) {
      const us = Number(bytes.readBigUInt64BE(i));
      expect(Math.abs(us / 1000 - Date.now())).toBeLessThan(60_000);
      i += 8;
      const cut = readFrames(bytes.subarray(i, i + 300));
      if (!cut.frames.length) break; // 마지막 프레임이 아직 다 쓰이지 않았다
      expect(cut.frames[0].bytes.byteOffset).toBe(bytes.byteOffset + i);
      for (const p of decodeAll(cut.frames[0].bytes)) { if (p.sysId === 7) sawVehicle = true; if (p.sysId === 255) sawGcs = true; }
      i += cut.frames[0].bytes.length;
      frames += 1;
    }
    expect(frames).toBeGreaterThan(20);
    expect(sawVehicle && sawGcs).toBe(true);
  });
});
