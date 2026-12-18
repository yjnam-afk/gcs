import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LinkEvent, Mission, TelemetryFrame } from '../../src/core/types.ts';
import { offsetM } from '../../src/core/geo.ts';
import { SimVehicle } from '../sim/SimVehicle.ts';
import { VehicleLink } from './VehicleLink.ts';

const PORT = 24550;
const HOME = { latDeg: 37.6, lonDeg: 127.0, altMslM: 100 };

describe('링크 ↔ 시뮬레이션 기체 (실제 UDP·MAVLink)', () => {
  const link = new VehicleLink({ udpPort: PORT, bindAddress: '127.0.0.1', gcsSysId: 255, simulated: true });
  const sim = new SimVehicle({ sysId: 1, home: HOME, gcsHost: '127.0.0.1', gcsPort: PORT });
  const events: LinkEvent[] = [];
  let last: TelemetryFrame | null = null;

  const until = async (test: () => boolean, ms: number): Promise<boolean> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (test()) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return test();
  };

  beforeAll(async () => {
    link.on('event', (e: LinkEvent) => {
      events.push(e);
      if (e.type === 'frame') last = e.frame;
    });
    await link.start();
    await sim.start();
  });

  afterAll(() => {
    sim.stop();
    link.stop();
  });

  it('하트비트로 기체를 식별하고 텔레메트리 프레임과 홈을 받는다', async () => {
    expect(await until(() => last !== null && last.gpsFix === '3D', 4000)).toBe(true);
    expect(last).toMatchObject({ sysId: 1, armed: false, mode: 'STABILIZE', gpsFix: '3D' });
    expect(last!.latDeg).toBeCloseTo(HOME.latDeg, 5);
    expect(last!.altMslM).toBeCloseTo(100, 1);
    expect(await until(() => events.some((e) => e.type === 'vehicle' && e.vehicle.home !== null && e.vehicle.autopilot === 'ArduPilot'), 3000)).toBe(true);
    expect(await until(() => last!.batteryPct === 100 && last!.rssiDbm !== null, 3000)).toBe(true);
  });

  it('시동 안 건 채 임무 시작은 못 하고, 지원하지 않는 모드는 사유와 함께 거부된다', async () => {
    const r = await link.command(1, { type: 'SET_MODE', mode: 'SPORT' });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('모드 변경');
  });

  const mission: Mission = {
    name: 'test', createdAtMs: Date.now(),
    items: [
      { kind: 'TAKEOFF', ...HOME, altRelM: 10 },
      { kind: 'WAYPOINT', ...offsetM(HOME, 60, 0), altRelM: 12 },
      { kind: 'WAYPOINT', ...offsetM(HOME, 60, 60), altRelM: 12 },
      { kind: 'JUMP', latDeg: 0, lonDeg: 0, altRelM: 0, jumpTo: 1, repeat: -1 },
    ],
  };

  it('임무 업로드: 항목마다 요청·응답을 거쳐 수락된다', async () => {
    const r = await link.uploadMission(1, mission);
    expect(r).toEqual({ ok: true });
    expect(events.some((e) => e.type === 'mission' && e.mission.items.length === 4)).toBe(true);
  });

  it('임무 업로드: 범위 밖 고도는 항목 번호와 사유로 거부된다', async () => {
    const bad: Mission = { ...mission, items: [mission.items[0], { ...mission.items[1], altRelM: 5000 }] };
    const r = await link.uploadMission(1, bad);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('항목 2/2');
    // 거부된 뒤에도 기체에는 앞서 올린 임무가 남아 있어야 하므로 다시 올려 둔다
    expect((await link.uploadMission(1, mission)).ok).toBe(true);
  });

  it('이륙 명령: GUIDED 전환 → 시동 → 이륙 ACK → 고도 상승', async () => {
    const r = await link.command(1, { type: 'TAKEOFF', altRelM: 8 });
    expect(r).toEqual({ ok: true });
    expect(await until(() => last!.armed && last!.mode === 'GUIDED' && last!.altRelM > 6, 8000)).toBe(true);
  }, 15000);

  it('임무 시작 → AUTO, 웨이포인트로 이동하며 임무 항목 번호가 올라간다', async () => {
    const r = await link.command(1, { type: 'START_MISSION' });
    expect(r).toEqual({ ok: true });
    expect(await until(() => last!.mode === 'AUTO' && last!.groundSpeedMs > 3 && last!.missionSeq >= 1, 8000)).toBe(true);
    // 전진 가속 중에는 기수가 숙여진다 (피치 음수)
    expect(last!.pitchDeg).toBeLessThan(-1);
  }, 15000);

  it('지점 이동(GOTO)과 제자리 정지(HOLD)', async () => {
    const target = offsetM(HOME, 30, -40);
    expect(await link.command(1, { type: 'GOTO', ...target, altRelM: 15 })).toEqual({ ok: true });
    expect(await until(() => last!.mode === 'GUIDED', 3000)).toBe(true);
    expect(await link.command(1, { type: 'HOLD' })).toEqual({ ok: true });
    expect(await until(() => last!.mode === 'BRAKE' && last!.groundSpeedMs < 0.5, 8000)).toBe(true);
  }, 15000);

  it('무선 두절: 프레임이 멈추고, 기체는 GCS 페일세이프로 스스로 RTL 한다', async () => {
    sim.inject({ type: 'radioBlocked', blocked: true });
    await new Promise((r) => setTimeout(r, 300));
    const seqAtLoss = last!.seq;
    await new Promise((r) => setTimeout(r, 6500));
    expect(last!.seq).toBe(seqAtLoss);
    sim.inject({ type: 'radioBlocked', blocked: false });
    expect(await until(() => last!.seq > seqAtLoss && last!.mode === 'RTL', 4000)).toBe(true);
  }, 15000);

  it('배터리 주입 → 값 반영과 기체 경고문 수신', async () => {
    sim.inject({ type: 'battery', pct: 18 });
    expect(await until(() => last!.batteryPct !== null && last!.batteryPct <= 18, 3000)).toBe(true);
    expect(await until(() => events.some((e) => e.type === 'statustext' && e.status.text === 'Battery low' && e.status.severity === 'warning'), 3000)).toBe(true);
  });

  it('비행 중 시동 해제는 거부되고 기체가 보낸 사유가 붙는다', async () => {
    const r = await link.command(1, { type: 'DISARM' });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('Not landed');
  });

  it('설정값 전체 받기: 목록 개수만큼 빠짐없이 받는다', async () => {
    const r = await link.listParams(1);
    expect(r.ok).toBe(true);
    expect(r.missing).toBe(0);
    expect(Object.keys(r.values ?? {}).length).toBe(r.count);
    expect(r.values).toMatchObject({ FRAME_CLASS: 1, FENCE_RADIUS: 300 });
  }, 15000);

  it('관심 지점 · 짐벌 · 촬영 · 속도 변경 명령이 기체에 전달되고 수락된다', async () => {
    const target = offsetM(HOME, 100, 100);
    expect(await link.command(1, { type: 'ROI', ...target, altMslM: 100 })).toEqual({ ok: true });
    expect(sim.payload.roi!.latDeg).toBeCloseTo(target.latDeg, 6);
    expect(await link.command(1, { type: 'ROI_NONE' })).toEqual({ ok: true });
    expect(sim.payload.roi).toBeNull();
    expect(await link.command(1, { type: 'GIMBAL', pitchDeg: -45, yawDeg: 10 })).toEqual({ ok: true });
    expect(sim.payload.gimbal).toEqual({ pitch: -45, yaw: 10 });
    expect(await link.command(1, { type: 'CAMERA_PHOTO' })).toEqual({ ok: true });
    expect(sim.payload.photos).toBe(1);
    expect(await link.command(1, { type: 'CHANGE_SPEED', speedMs: 5 })).toEqual({ ok: true });
    expect((await link.command(1, { type: 'CHANGE_SPEED', speedMs: 500 })).ok).toBe(false);
  }, 15000);

  it('시동이 걸려 있으면 모터 시험 · 보정 · 재시작은 보내지 않고, 이 기종에 없는 VTOL 전환은 기체가 거부한다', async () => {
    expect((await link.command(1, { type: 'MOTOR_TEST', motor: 1, throttlePct: 10, seconds: 2 })).message).toContain('시동이 꺼져');
    expect((await link.command(1, { type: 'CALIBRATE', what: 'gyro' })).message).toContain('시동이 꺼져');
    expect((await link.command(1, { type: 'REBOOT' })).ok).toBe(false);
    const r = await link.command(1, { type: 'VTOL_TRANSITION', to: 'fw' });
    expect(r.ok).toBe(false);
  }, 15000);

  it('수송: 목적지에서 내려가 짐을 놓고 다시 올라와 복귀한다', async () => {
    const dest = offsetM(HOME, 25, 0);
    const delivery: Mission = {
      name: 'delivery', createdAtMs: Date.now(),
      items: [
        { kind: 'TAKEOFF', ...HOME, altRelM: 12 },
        { kind: 'WAYPOINT', ...dest, altRelM: 12 },
        { kind: 'WAYPOINT', ...dest, altRelM: 12, raw: { command: 94, frame: 3, params: [10, 0, 0, 0], x: 0, y: 0, z: 12 } },
        { kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 },
      ],
    };
    expect(await link.uploadMission(1, delivery)).toEqual({ ok: true });
    // 기체에서 되읽은 임무에도 내려놓기 항목이 그대로 있다
    expect(events.some((e) => e.type === 'mission' && e.mission.items.length === 4 && e.mission.items[2].raw?.command === 94 && Math.abs(e.mission.items[2].latDeg - dest.latDeg) < 1e-6)).toBe(true);
    expect(await link.command(1, { type: 'START_MISSION' })).toEqual({ ok: true });
    let lowest = 99;
    expect(await until(() => {
      if (last!.missionSeq >= 2) lowest = Math.min(lowest, last!.altRelM);
      return events.some((e) => e.type === 'statustext' && e.status.text === 'Payload released');
    }, 40000)).toBe(true);
    expect(lowest).toBeLessThan(6.5); // 12 m 에서 5 m 까지 내려가서 놓는다
    expect(await until(() => last!.mode === 'RTL', 15000)).toBe(true);
    expect(last!.altRelM).toBeGreaterThan(10); // 다시 올라온 뒤에 돌아온다
  }, 60000);

  it('비상정지: 공중에서도 시동이 꺼진다', async () => {
    expect(last!.armed).toBe(true);
    expect(await link.command(1, { type: 'EMERGENCY_STOP' })).toEqual({ ok: true });
    expect(await until(() => !last!.armed, 3000)).toBe(true);
  }, 10000);
});
