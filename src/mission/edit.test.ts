import { describe, expect, it } from 'vitest';
import type { GeoPoint, HomePosition, Mission, MissionItem } from '../core/types';
import { canRemove, finishOf, gaps, holdOf, insertAfter, moveItem, removeItem, setItemAlt, setFinish, setItemHold, settleAlt, shiftAlt } from './edit';

const home = { latDeg: 37.5, lonDeg: 127, altMslM: 20 } as HomePosition;
const at = (north: number, east = 0): GeoPoint => ({ latDeg: 37.5 + north / 111_195, lonDeg: 127 + east / 88_215 });
const wp = (north: number, altRelM = 40): MissionItem => ({ kind: 'WAYPOINT', ...at(north), altRelM });
const base = (): Mission => ({ createdAtMs: Date.now() + 5000, name: '시험', items: [{ kind: 'TAKEOFF', ...home, altRelM: 40 }, wp(100), wp(200), wp(300), { kind: 'JUMP', latDeg: 0, lonDeg: 0, altRelM: 0, jumpTo: 2, repeat: -1 }] });

describe('경유점 편집', () => {
  it('고칠 때마다 작성 시각이 커지고 원본은 그대로다', () => {
    const m = base();
    const n = moveItem(m, 2, at(250, 50));
    expect(n.createdAtMs).toBeGreaterThan(m.createdAtMs);
    expect(m.items[2].lonDeg).toBe(127);
    expect(n.items[2].lonDeg).toBeGreaterThan(127);
    expect(moveItem(n, 2, at(0)).name).toBe('시험 · 고침');
  });

  it('이륙·되돌아가기 항목은 옮기거나 지우지 못한다', () => {
    const m = base();
    expect(moveItem(m, 0, at(9))).toBe(m);
    expect(removeItem(m, 0)).toBe(m);
    expect(removeItem(m, 4)).toBe(m);
  });

  it('끼우고 지우면 되돌아갈 번호가 같은 지점을 가리킨다', () => {
    const m = base();
    const target = m.items[2];
    const more = insertAfter(m, 0, at(50));
    expect(more.items).toHaveLength(6);
    expect(more.items[more.items[5].jumpTo!]).toBe(target);
    const less = removeItem(more, 1);
    expect(less.items[less.items[4].jumpTo!]).toBe(target);
    // 되돌아갈 지점 자체를 지우면 그다음 지점으로
    const gone = removeItem(m, 2);
    expect(gone.items[gone.items[3].jumpTo!]).toBe(m.items[3]);
    // 되돌아갈 지점이 마지막 경유점이었으면 자기 자신을 가리키지 않는다
    const tail = { ...m, items: [...m.items.slice(0, 4), { ...m.items[4], jumpTo: 3 }] };
    const cut = removeItem(tail, 3);
    expect(cut.items[3].jumpTo!).toBeLessThan(3);
  });

  it('마지막 남은 경유점은 지우지 못한다', () => {
    const m = { ...base(), items: base().items.slice(0, 2) };
    expect(canRemove(m, 1)).toBe(false);
  });

  it('머무는 시간은 다른 설정을 지우지 않는다', () => {
    const m = base();
    m.items[1].raw = { command: 16, frame: 3, params: [0, 2, 0, 90], x: 0, y: 0, z: 0 };
    const n = setItemHold(m, 1, 12);
    expect(holdOf(n.items[1])).toBe(12);
    expect(n.items[1].raw!.params).toEqual([12, 2, 0, 90]);
    expect(holdOf(setItemHold(m, 2, 5).items[2])).toBe(5);
    expect(setItemAlt(m, 1, 61.4).items[1].altRelM).toBe(61);
  });

  it('옮긴 자리의 땅 높이만큼 따라 올라가고, 앞뒤 구간의 건물을 넘는다', async () => {
    const m = moveItem(base(), 2, at(200, 100));
    // 동쪽 80 m 너머는 30 m 높은 언덕
    const hill = (ps: GeoPoint[]) => Promise.resolve(ps.map((p) => ((p.lonDeg - 127) * 88_215 > 80 ? 50 : 20)));
    expect((await settleAlt(m, 2, home, hill, at(200))).items[2].altRelM).toBe(70);
    // 2→3 번 사이에 100 m 건물: 이 점과 이웃 점이 함께 올라간다
    const tower = (ps: GeoPoint[]) => Promise.resolve(ps.map((p) => ((p.latDeg - 37.5) * 111_195 > 230 && (p.latDeg - 37.5) * 111_195 < 270 ? 120 : 20)));
    const up = await settleAlt(m, 2, home, tower, at(200));
    expect(up.items[2].altRelM).toBe(120);
    expect(up.items[3].altRelM).toBe(120);
    expect(up.items[1].altRelM).toBe(40);
  });

  it('구간은 이륙 지점에서 시작한다', () => {
    const g = gaps(base(), at(-30));
    expect(g).toHaveLength(3);
    expect(g[0].a.latDeg).toBeLessThan(37.5);
    expect(g[0].after).toBe(0);
  });

  it('전체 높이는 함께 움직이고 바닥 아래로는 내려가지 않는다', () => {
    const m = base();
    expect(shiftAlt(m, 5).items.map((it) => it.altRelM)).toEqual([45, 45, 45, 45, 0]);
    expect(shiftAlt(m, -100).items[1].altRelM).toBe(5);
    expect(shiftAlt(shiftAlt(m, -100), -5).items[1].altRelM).toBe(5);
  });

  it('끝난 뒤 할 일을 바꾼다. 끝없이 도는 임무에는 끝이 없다', () => {
    const loop = base();
    expect(finishOf(loop)).toBeNull();
    expect(setFinish(loop, 'RTL')).toBe(loop);
    const m = { ...loop, items: loop.items.slice(0, -1) };
    expect(finishOf(m)).toBe('HOLD');
    const land = setFinish(m, 'LAND');
    expect(land.items.at(-1)).toMatchObject({ kind: 'LAND', latDeg: m.items[3].latDeg });
    expect(setFinish(land, 'RTL').items.map((it) => it.kind)).toEqual(['TAKEOFF', 'WAYPOINT', 'WAYPOINT', 'WAYPOINT', 'RTL']);
    expect(setFinish(land, 'HOLD').items).toHaveLength(4);
  });
});
