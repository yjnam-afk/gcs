import { describe, expect, it } from 'vitest';
import { offsetM } from './geo';
import { routeHazards, type Obstacles } from './obstacles';

const o = { latDeg: 36.17, lonDeg: 128.16 };
const at = (n: number, e: number) => offsetM(o, n, e);
const line = (a: { lonDeg: number; latDeg: number }, b: { lonDeg: number; latDeg: number }): number[] => [a.lonDeg, a.latDeg, b.lonDeg, b.latDeg];

describe('자료에 없던 장애물', () => {
  const data: Obstacles = {
    have: true,
    lines: [{ k: 'power', v: 154000, p: line(at(-100, 200), at(100, 200)) }, { k: 'minor', p: line(at(500, -100), at(500, 100)) }],
    points: [{ k: 'tower', x: at(10, 400).lonDeg, y: at(10, 400).latDeg }, { k: 'chimney', h: 80, x: at(300, 300).lonDeg, y: at(300, 300).latDeg }],
  };
  it('경로가 넘는 송전선과 가까이 스치는 철탑을 알린다', () => {
    const notes = routeHazards([at(0, 0), at(0, 600)], data);
    expect(notes).toEqual(['송전선 154 kV 위를 1번 지남 · 선 높이 자료 없음, 직접 확인', '송전탑 1곳을 30 m 안으로 지남 · 높이 자료 없음, 직접 확인']);
  });
  it('지나지 않으면 아무 말도 하지 않는다', () => {
    expect(routeHazards([at(0, 0), at(0, 150)], data)).toEqual([]);
    expect(routeHazards([at(0, 0)], data)).toEqual([]);
  });
  it('갔다가 같은 길로 돌아오면 두 번 넘는다', () => {
    expect(routeHazards([at(0, 0), at(0, 300), at(0, 0)], data)[0]).toContain('2번');
  });
});
