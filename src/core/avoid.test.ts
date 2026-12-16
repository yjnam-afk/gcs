import { describe, expect, it } from 'vitest';
import { avoidCondition, planClimb, type AvoidReport } from './avoid';

const report = (over: Partial<AvoidReport> = {}): AvoidReport => ({
  cause: 'obstacle', state: 'done', fromM: 30.2, toM: 52, obstacleM: 34, before: 'AUTO', resumed: false, atMs: 0, ...over,
});

describe('충돌 자동 회피', () => {
  it('장애물 위로 올라갈 높이를 정하고, 상한을 넘으면 올라가지 않는다', () => {
    expect(planClimb(30, 51.2, 120)).toEqual({ toM: 52 });
    expect(planClimb(30, 10, 120)).toEqual({ toM: 33 });
    expect(planClimb(30, 130.4, 120)).toEqual({ blocked: true, needM: 131 });
  });

  it('할 일이 아니라 한 일을 보고한다', () => {
    const c = avoidCondition(1, '기체 1', report());
    expect(c.title).toBe('기체 1 충돌이 예상되어 고도를 올렸습니다');
    expect(c.detail).toBe('30 m → 52 m · 장애물 꼭대기 34 m');
    expect(c.action).toBe('임무는 멈춰 있음');
    expect(c.job).toEqual({ kind: 'resume-raised', label: '52 m 로 임무 이어가기', altRelM: 52 });
    expect(avoidCondition(1, '기체 1', report({ before: 'RTL', resumed: true })).action).toBe('복귀를 이어서 하는 중');
  });

  it('올라갈 수 없으면 멈춘 사실과 까닭을, 명령이 안 들으면 비상으로 알린다', () => {
    const c = avoidCondition(1, '기체 1', report({ state: 'blocked', toM: null, needM: 131, capM: 120 }));
    expect(c.title).toContain('멈췄습니다');
    expect(c.detail).toContain('넘으려면 131 m 필요 · 높이 상한 120 m');
    expect(avoidCondition(1, '기체 1', report({ state: 'failed', why: '시간 초과' })).level).toBe('emergency');
  });
});
