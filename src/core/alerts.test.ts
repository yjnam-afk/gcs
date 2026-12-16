import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTO_CONFIG, EMPTY_AUTO_STATE } from './autoResponse';
import { evaluateConditions, reconcileAlerts, type Alert } from './alerts';
import { estimateReturn } from './battery';
import type { GcsState, VehicleEntry } from './store';
import type { VehicleFrame } from './types';

function frame(over: Partial<VehicleFrame> = {}): VehicleFrame {
  return {
    seq: 1, timeMs: 0, sysId: 1, latDeg: 37.6, lonDeg: 127, altMslM: 180, altRelM: 80,
    rollDeg: 0, pitchDeg: 0, yawDeg: 0, groundSpeedMs: 8, climbRateMs: 0,
    batteryPct: 70, batteryV: 15.6, mode: 'AUTO', armed: true,
    gpsFix: '3D', gpsSats: 14, gpsHdop: 0.9, rssiDbm: -70, linkLossPct: 0, missionSeq: 2,
    altAglM: 60, terrainM: 120, ...over,
  };
}

function state(f: VehicleFrame, over: Partial<VehicleEntry> = {}, server: GcsState['server'] = 'ok'): GcsState {
  const homeDistanceM = over.homeDistanceM ?? 400;
  const entry: VehicleEntry = {
    info: { sysId: 1, autopilot: 'ArduPilot', vehicleType: 'Quadrotor', home: null },
    frame: f, prevFrame: null, frameAtMs: 0, prevFrameAtMs: 0, link: 'ok', mission: null,
    ret: f.batteryPct === null ? null : estimateReturn({ batteryPct: f.batteryPct, homeDistanceM, altRelM: f.altRelM, drainPctPerS: null }),
    homeDistanceM, armedSinceMs: 0, datumOffsetM: 0, terrainAhead: null, ...over,
  };
  return { server, source: null, vehicles: { 1: entry }, selectedSysId: 1, draftMission: null, fleetDraft: null, alerts: [], log: [], terrain: 'world', muted: false, pickingGoto: false, groupAll: false, airspace: { fence: { enabled: false, radiusM: 500, maxAltM: 120 }, zones: [], rally: [], friends: [] }, pickingPoint: null, pickingRecon: null, traffic: {}, manual: null, auto: { config: DEFAULT_AUTO_CONFIG, state: EMPTY_AUTO_STATE }, detections: null, targets: [] };
}

const ids = (s: GcsState) => evaluateConditions(s, 10_000).map((c) => `${c.level}:${c.id}`);

describe('경고 규칙', () => {
  it('정상 비행에서는 아무 경고도 없다', () => {
    expect(ids(state(frame()))).toEqual([]);
  });

  it('배터리 20% 미만이면 경고와 복귀 버튼', () => {
    const c = evaluateConditions(state(frame({ batteryPct: 19 }), { homeDistanceM: 50 }), 0);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ level: 'warning', id: '1:battery' });
    expect(c[0].command?.command).toEqual({ type: 'RTL' });
  });

  it('전압이 기체의 기준 아래면 잔량 값과 상관없이 알린다. 글에는 퍼센트를 쓰지 않는다', () => {
    const tuned = { BATT_LOW_VOLT: 14.6, BATT_CRT_VOLT: 14.2 };
    const at = (batteryV: number, level: 'ok' | 'low' | 'critical') => evaluateConditions(state(frame({ batteryV, batteryPct: 70 }), { homeDistanceM: 50, tuned, batt: { level, next: level, sinceMs: 0 } }), 0);
    expect(at(15.6, 'ok')).toEqual([]);
    expect(at(14.5, 'low')[0]).toMatchObject({ level: 'warning', id: '1:battery', command: { command: { type: 'RTL' } } });
    expect(at(14.1, 'critical')[0]).toMatchObject({ level: 'emergency', command: { command: { type: 'LAND' } } });
    expect(at(14.5, 'low')[0].detail).toContain('14.5 V (기준 14.6 V)');
    expect(at(14.5, 'low')[0].detail).not.toContain('%');
    // 잔량을 알려 주지 않는 기체도 전압으로 판단한다
    expect(evaluateConditions(state(frame({ batteryV: 14.1, batteryPct: null }), { tuned, batt: { level: 'critical', next: 'critical', sinceMs: 0 } }), 0)[0]?.level).toBe('emergency');
  });

  it('퍼센트가 넉넉해도 멀리 있어 돌아올 수 없으면 비상', () => {
    // 6 km 밖, 35%: 복귀에 필요한 양이 잔량보다 많다
    const c = evaluateConditions(state(frame({ batteryPct: 35 }), { homeDistanceM: 6000 }), 0);
    expect(c[0]).toMatchObject({ level: 'emergency', id: '1:battery' });
    expect(c[0].title).toContain('복귀 배터리 부족');
  });

  it('지면 근접: 20 m 미만 경고, 10 m 미만 비상, 이착륙 구간과 착륙 모드는 제외', () => {
    expect(ids(state(frame({ altAglM: 15 })))).toEqual(['warning:1:terrain']);
    expect(ids(state(frame({ altAglM: 6 })))).toEqual(['emergency:1:terrain']);
    expect(ids(state(frame({ altAglM: 6 }), { homeDistanceM: 5 }))).toEqual([]);
    expect(ids(state(frame({ altAglM: 6, mode: 'LAND' })))).toEqual([]);
  });

  it('링크가 끊기면 비상 하나만 내고 낡은 값으로 다른 판단을 하지 않는다', () => {
    expect(ids(state(frame({ batteryPct: 5, altAglM: 3 }), { link: 'lost' }))).toEqual(['emergency:1:link']);
  });

  it('서버가 끊기면 서버 비상만', () => {
    expect(ids(state(frame({ batteryPct: 5 }), {}, 'lost'))).toEqual(['emergency:server']);
  });

  it('GPS·신호 약함', () => {
    expect(ids(state(frame({ gpsSats: 4, rssiDbm: -95 })))).toEqual(['warning:1:gps', 'warning:1:signal']);
  });
});

describe('경고 유지·해소', () => {
  it('같은 경고는 한 번만 새로 알리고, 등급이 오르면 다시 알린다', () => {
    const cleared = new Map<string, number>();
    const low = evaluateConditions(state(frame({ batteryPct: 19 }), { homeDistanceM: 50 }), 0);
    let r = reconcileAlerts([], low, 0, cleared);
    expect(r.raised).toHaveLength(1);
    r = reconcileAlerts(r.alerts, low, 500, cleared);
    expect(r.raised).toHaveLength(0);
    const critical = evaluateConditions(state(frame({ batteryPct: 8 }), { homeDistanceM: 50 }), 0);
    r = reconcileAlerts(r.alerts, critical, 1000, cleared);
    expect(r.raised).toHaveLength(1);
    expect(r.alerts[0].level).toBe('emergency');
  });

  it('경고는 해소 2초 뒤 사라지고, 비상은 해소돼도 확인 전까지 남는다', () => {
    const cleared = new Map<string, number>();
    const warn = evaluateConditions(state(frame({ altAglM: 15 })), 0);
    let alerts: Alert[] = reconcileAlerts([], warn, 0, cleared).alerts;
    alerts = reconcileAlerts(alerts, [], 1000, cleared).alerts;
    expect(alerts).toHaveLength(1);
    alerts = reconcileAlerts(alerts, [], 3100, cleared).alerts;
    expect(alerts).toHaveLength(0);

    const emergency = evaluateConditions(state(frame({ altAglM: 5 })), 0);
    alerts = reconcileAlerts([], emergency, 0, cleared).alerts;
    alerts = reconcileAlerts(alerts, [], 100, cleared).alerts;
    alerts = reconcileAlerts(alerts, [], 2200, cleared).alerts;
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ active: false, acked: false });
    alerts = reconcileAlerts(alerts.map((a) => ({ ...a, acked: true })), [], 2300, cleared).alerts;
    expect(alerts).toHaveLength(0);
  });
});

describe('복귀 배터리 계산', () => {
  it('가까우면 여유, 멀수록 필요량이 늘어난다', () => {
    const near = estimateReturn({ batteryPct: 60, homeDistanceM: 100, altRelM: 50, drainPctPerS: null });
    const far = estimateReturn({ batteryPct: 60, homeDistanceM: 3000, altRelM: 50, drainPctPerS: null });
    expect(near.status).toBe('ok');
    expect(far.requiredPct).toBeGreaterThan(near.requiredPct);
    expect(near.usablePct).toBeGreaterThan(far.usablePct);
  });

  it('임무 가용량이 0 이하가 되면 지금 복귀, 필요량이 잔량을 넘으면 부족', () => {
    expect(estimateReturn({ batteryPct: 22, homeDistanceM: 300, altRelM: 40, drainPctPerS: null }).status).toBe('return-now');
    expect(estimateReturn({ batteryPct: 12, homeDistanceM: 3000, altRelM: 40, drainPctPerS: null }).status).toBe('insufficient');
  });
});

describe('여러 대 운용', () => {
  const two = (b: Partial<VehicleFrame>): GcsState => {
    const s = state(frame());
    const other = state(frame({ sysId: 2, ...b })).vehicles[1];
    other.info = { ...other.info, sysId: 2 };
    s.vehicles[2] = other;
    return s;
  };
  const sep = (s: GcsState) => evaluateConditions(s, 10_000).filter((c) => c.id.startsWith('sep:')).map((c) => `${c.level}:${c.id}`);

  it('같은 높이로 가까이 날면 근접 경고, 더 가까우면 비상', () => {
    const base = frame();
    expect(sep(two({ lonDeg: base.lonDeg + 0.00015 }))).toEqual(['warning:sep:1-2']); // 약 13 m
    expect(sep(two({ lonDeg: base.lonDeg + 0.00005 }))).toEqual(['emergency:sep:1-2']); // 약 4 m
  });

  it('높이를 벌려 두었으면 수평으로 겹쳐도 알리지 않는다', () => {
    const base = frame();
    expect(sep(two({ lonDeg: base.lonDeg + 0.00005, altMslM: base.altMslM + 6 }))).toEqual([]);
  });

  it('지상에 있는 기체끼리는 알리지 않는다', () => {
    const s = two({});
    for (const v of Object.values(s.vehicles)) v.frame = { ...v.frame!, armed: false, altRelM: 0 };
    expect(sep(s)).toEqual([]);
  });
});
