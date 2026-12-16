import { describe, expect, it } from 'vitest';
import type { Alert } from './alerts';
import { autoKindOf, cancelAuto, DEFAULT_AUTO_CONFIG, EMPTY_AUTO_STATE, parseAutoConfig, stepAuto, type AutoConfig } from './autoResponse';

const alert = (over: Partial<Alert> = {}): Alert => ({
  id: '1:fence', level: 'emergency', sysId: 1, title: '기체 1 지오펜스 이탈', detail: '', action: '',
  command: { label: '복귀', command: { type: 'RTL' } }, sinceMs: 0, active: true, acked: false, ...over,
});
const on: AutoConfig = { ...DEFAULT_AUTO_CONFIG, enabled: true, delayS: 10 };
const none = new Set<number>();

describe('자동 대응', () => {
  it('꺼져 있으면 아무것도 하지 않는다 (기본값)', () => {
    const r = stepAuto(EMPTY_AUTO_STATE, [alert()], DEFAULT_AUTO_CONFIG, 0, none);
    expect(r.fire).toEqual([]);
    expect(r.state.pending).toEqual({});
  });

  it('정한 시간이 지나야 보내고, 같은 경고에는 한 번만 보낸다', () => {
    let r = stepAuto(EMPTY_AUTO_STATE, [alert()], on, 1000, none);
    expect(r.armed).toHaveLength(1);
    expect(r.state.pending['1:fence'].dueMs).toBe(11000);
    r = stepAuto(r.state, [alert()], on, 10999, none);
    expect(r.fire).toEqual([]);
    expect(r.armed).toEqual([]);
    r = stepAuto(r.state, [alert()], on, 11000, none);
    expect(r.fire.map((f) => [f.sysId, f.command.type])).toEqual([[1, 'RTL']]);
    r = stepAuto(r.state, [alert()], on, 30000, none);
    expect(r.fire).toEqual([]);
    expect(r.state.pending).toEqual({});
  });

  it('운용자가 취소하면 보내지 않고, 경고가 풀렸다가 다시 생기면 다시 센다', () => {
    let r = stepAuto(EMPTY_AUTO_STATE, [alert()], on, 0, none);
    let state = cancelAuto(r.state, '1:fence');
    r = stepAuto(state, [alert()], on, 60000, none);
    expect(r.fire).toEqual([]);
    r = stepAuto(r.state, [], on, 61000, none); // 풀림
    expect(r.state.handled).toEqual([]);
    r = stepAuto(r.state, [alert()], on, 62000, none); // 다시 생김
    expect(r.state.pending['1:fence'].dueMs).toBe(72000);
    state = r.state;
    expect(stepAuto(state, [alert()], on, 72000, none).fire).toHaveLength(1);
  });

  it('주의 등급, 대응 명령이 없는 경고, 꺼 둔 종류, 해소된 경고에는 보내지 않는다', () => {
    const list = [
      alert({ id: '1:fence', level: 'warning' }),
      alert({ id: '1:zone', command: undefined }),
      alert({ id: '1:battery', command: { label: '즉시 착륙', command: { type: 'LAND' } } }),
      alert({ id: '1:terrain', active: false }),
      alert({ id: '1:link' }),
    ];
    const r = stepAuto(EMPTY_AUTO_STATE, list, { ...on, kinds: { ...on.kinds, battery: false } }, 0, none);
    expect(r.state.pending).toEqual({});
    // 배터리는 기본으로 켜져 있고, 전체 자동 대응을 꺼 두어도 따로 동작한다 (경고 단계의 복귀 권장 포함)
    const withBattery = stepAuto(EMPTY_AUTO_STATE, list, on, 0, none);
    expect(Object.keys(withBattery.state.pending)).toEqual(['1:battery']);
    const off = stepAuto(EMPTY_AUTO_STATE, [alert({ id: '1:battery', level: 'warning', command: { label: '복귀', command: { type: 'RTL' } } }), alert({ id: '1:fence' })], { ...on, enabled: false }, 0, none);
    expect(Object.keys(off.state.pending)).toEqual(['1:battery']);
  });

  it('수동 조종 중이거나 연결이 끊긴 기체는 건너뛰고, 풀리면 처음부터 다시 센다', () => {
    let r = stepAuto(EMPTY_AUTO_STATE, [alert()], on, 0, none);
    r = stepAuto(r.state, [alert()], on, 5000, new Set([1]));
    expect(r.state.pending).toEqual({});
    r = stepAuto(r.state, [alert()], on, 20000, none);
    expect(r.fire).toEqual([]);
    expect(r.state.pending['1:fence'].dueMs).toBe(30000);
  });

  it('복귀·착륙 중인 기체에는 일시 정지를 보내지 않는다 (복귀가 끊기지 않게)', () => {
    const hold = alert({ id: '1:terrain', command: { label: '일시 정지', command: { type: 'HOLD' } } });
    const r = stepAuto(EMPTY_AUTO_STATE, [hold, alert()], on, 0, none, new Set([1]));
    expect(Object.keys(r.state.pending)).toEqual(['1:fence']);
    expect(Object.keys(stepAuto(EMPTY_AUTO_STATE, [hold], on, 0, none).state.pending)).toEqual(['1:terrain']);
  });

  it('충돌은 자동 대응이 꺼져 있어도 1초 만에 피하고, 복귀 중에도 앞의 장애물은 피한다', () => {
    const ahead = alert({ id: '1:terrain-ahead', command: { label: '일시 정지', command: { type: 'HOLD' } } });
    let r = stepAuto(EMPTY_AUTO_STATE, [ahead], DEFAULT_AUTO_CONFIG, 0, none, new Set([1]));
    expect(r.fire).toEqual([]);
    r = stepAuto(r.state, [ahead], DEFAULT_AUTO_CONFIG, 1000, none, new Set([1]));
    expect(r.fire.map((f) => [f.sysId, f.collision])).toEqual([[1, true]]);
    // 경고 단계(아직 여유 있음)에서는 움직이지 않는다
    expect(stepAuto(EMPTY_AUTO_STATE, [{ ...ahead, level: 'warning' }], DEFAULT_AUTO_CONFIG, 0, none).armed).toEqual([]);
    // 꺼 두었으면 하지 않는다
    expect(stepAuto(EMPTY_AUTO_STATE, [ahead], { ...DEFAULT_AUTO_CONFIG, kinds: { ...DEFAULT_AUTO_CONFIG.kinds, terrain: false } }, 0, none).armed).toEqual([]);
  });

  it('배터리가 낮음에서 위험으로 커지면, 이미 복귀를 보냈거나 취소했어도 착륙을 다시 센다', () => {
    const low = alert({ id: '1:battery', command: { label: '복귀', command: { type: 'RTL' } } });
    const critical = alert({ id: '1:battery', command: { label: '즉시 착륙', command: { type: 'LAND' } } });
    let r = stepAuto(EMPTY_AUTO_STATE, [low], on, 0, none);
    r = stepAuto(r.state, [low], on, 10_000, none);
    expect(r.fire.map((f) => f.command.type)).toEqual(['RTL']);
    r = stepAuto(r.state, [critical], on, 20_000, none);
    expect(r.state.pending['1:battery'].dueMs).toBe(30_000);
    r = stepAuto(r.state, [critical], on, 30_000, none);
    expect(r.fire.map((f) => f.command.type)).toEqual(['LAND']);
    // 세는 도중에 바뀌면 남은 시간도 새로 센다
    r = stepAuto(EMPTY_AUTO_STATE, [low], on, 0, none);
    r = stepAuto(r.state, [critical], on, 9_000, none);
    expect(r.state.pending['1:battery'].dueMs).toBe(19_000);
  });

  it('경고 종류를 가린다', () => {
    expect(autoKindOf('2:fence')).toBe('fence');
    expect(autoKindOf('2:terrain-ahead')).toBe('terrain');
    expect(autoKindOf('sep:1-2')).toBe('separation');
    expect(autoKindOf('traffic:HL9412')).toBe('separation');
    expect(autoKindOf('2:link')).toBeNull();
    expect(autoKindOf('server')).toBeNull();
  });

  it('저장된 설정이 깨졌으면 꺼진 기본값으로 읽는다', () => {
    expect(parseAutoConfig(null)).toEqual(DEFAULT_AUTO_CONFIG);
    expect(parseAutoConfig({ enabled: 'yes', delayS: 3, kinds: { fence: false, x: true } })).toEqual({
      ...DEFAULT_AUTO_CONFIG, kinds: { ...DEFAULT_AUTO_CONFIG.kinds, fence: false },
    });
    expect(parseAutoConfig({ enabled: true, delayS: 20 }).delayS).toBe(20);
  });
});
