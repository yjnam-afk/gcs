import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { encode, type Fields } from '../../server/mavlink/codec';
import { replayLines } from '../../server/link/replay';
import { unpackLine, type ReplayEvent } from './replayFormat';

const dir = mkdtempSync(join(tmpdir(), 'replay-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const T0 = Date.UTC(2026, 10, 3, 5, 0, 0);
const stamped = (atMs: number, frame: Uint8Array): Buffer => {
  const head = Buffer.alloc(8);
  head.writeBigUInt64BE(BigInt(atMs) * 1000n);
  return Buffer.concat([head, frame]);
};
let seq = 0;
const veh = (atMs: number, name: string, fields: Fields): Buffer => stamped(atMs, encode(name, fields, 7, 1, seq++ & 255));
const gcs = (atMs: number, name: string, fields: Fields): Buffer => stamped(atMs, encode(name, fields, 255, 190, 0));

/** 10초: 3초에 시동, 그 뒤로 오른다 */
function sample(): Buffer[] {
  const parts: Buffer[] = [];
  for (let ms = 0; ms <= 10_000; ms += 100) {
    const t = T0 + ms;
    const armed = ms >= 3000;
    if (ms % 1000 === 0) parts.push(veh(t, 'HEARTBEAT', { type: 2, autopilot: 3, base_mode: armed ? 129 : 1, custom_mode: 4, system_status: 4, mavlink_version: 3 }));
    parts.push(veh(t, 'ATTITUDE', { time_boot_ms: ms, roll: 0, pitch: 0, yaw: 1 }));
    const up = armed ? ms - 3000 : 0;
    parts.push(veh(t, 'GLOBAL_POSITION_INT', { time_boot_ms: ms, lat: 375172000, lon: 1269036000, alt: 20_000 + up, relative_alt: up, vx: 0, vy: 0, vz: 0, hdg: 0 }));
  }
  return parts;
}
async function play(name: string, parts: Buffer[]): Promise<{ events: ReplayEvent[]; progress: number }> {
  const file = join(dir, name);
  writeFileSync(file, Buffer.concat(parts));
  let text = '';
  await replayLines(file, 255, (s) => { text += s; });
  const events: ReplayEvent[] = [];
  let progress = 0;
  for (const line of text.split('\n')) { if (!line) continue; const v = unpackLine(line); if (typeof v === 'number') progress = v; else events.push(v); }
  return { events, progress };
}
const framesOf = (events: ReplayEvent[]) => events.flatMap((x) => (x.e.type === 'frame' ? [x.e.frame] : []));

describe('비행 기록 재생', () => {
  it('기록에 적힌 시각과 값이 그대로 나온다', async () => {
    const { events, progress } = await play('a.tlog', sample());
    const frames = framesOf(events);
    expect(progress).toBe(1);
    expect(frames[0].sysId).toBe(7);
    expect(frames[0].timeMs).toBeGreaterThanOrEqual(T0);
    expect(frames[0].timeMs).toBeLessThan(T0 + 400);
    const last = frames[frames.length - 1];
    expect(last.timeMs).toBeGreaterThan(T0 + 9500);
    expect(last.armed).toBe(true);
    expect(last.altRelM).toBeGreaterThan(6);
    expect(last.latDeg).toBeCloseTo(37.5172, 6);
    // 땅에서는 초당 두 번, 날 때는 초당 다섯 번
    expect(frames.filter((f) => !f.armed).length).toBeLessThanOrEqual(9);
    expect(frames.filter((f) => f.armed).length).toBeGreaterThan(28);
  });

  it('중간이 깨져 있어도 그 뒤를 이어서 읽는다', async () => {
    const parts = sample();
    parts.splice(60, 0, Buffer.from([1, 2, 3, 0xfd, 9, 9, 0xfe, 4]));
    const frames = framesOf((await play('b.tlog', [...parts, Buffer.from([0, 5, 0xfd])])).events);
    expect(frames[frames.length - 1].timeMs).toBeGreaterThan(T0 + 9500);
  });

  it('그때 올린 임무를 되살린다', async () => {
    const parts = sample();
    const item = (n: number, command: number, z: number): Buffer => gcs(T0 + 1500, 'MISSION_ITEM_INT', { target_system: 7, target_component: 1, seq: n, frame: 3, command, current: 0, autocontinue: 1, param1: 0, param2: 0, param3: 0, param4: 0, x: 375180000, y: 1269040000, z, mission_type: 0 });
    parts.splice(50, 0, gcs(T0 + 1500, 'MISSION_COUNT', { target_system: 7, target_component: 1, count: 4, mission_type: 0 }), item(0, 16, 0), item(1, 22, 30), item(1, 22, 30), item(2, 16, 40), item(3, 20, 0));
    const { events } = await play('c.tlog', parts);
    const mission = events.flatMap((x) => (x.e.type === 'mission' ? [x.e.mission] : []));
    expect(mission).toHaveLength(1);
    expect(mission[0].items.map((it) => it.kind)).toEqual(['TAKEOFF', 'WAYPOINT', 'RTL']);
    expect(mission[0].items[1].altRelM).toBe(40);
  });
});
