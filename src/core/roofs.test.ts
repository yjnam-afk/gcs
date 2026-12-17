import { describe, expect, it } from 'vitest';
import { roofCell, ROOF_CELL_DEG, ROOF_N, ROOF_NONE, stampRoofs } from './roofGrid';
import { readRoof } from './roofs';

const [cx, cy] = roofCell(127.0011, 37.5011);
const at = (x: number, y: number): [number, number] => [(cx + x / ROOF_N) * ROOF_CELL_DEG, (cy + y / ROOF_N) * ROOF_CELL_DEG];
const p = (x: number, y: number) => { const [lonDeg, latDeg] = at(x, y); return { lonDeg, latDeg }; };
const box = (x0: number, y0: number, x1: number, y1: number, h: number): [Float64Array, Uint32Array] => [
  new Float64Array([...at(x0, y0), h, ...at(x1, y0), h, ...at(x1, y1), h, ...at(x0, y1), h]), new Uint32Array([0, 1, 2, 0, 2, 3])];

describe('건물 윗면 높이표', () => {
  it('겹치면 높은 쪽이 남고, 건물 밖은 비어 있다', () => {
    const g = new Int16Array(ROOF_N * ROOF_N).fill(ROOF_NONE);
    stampRoofs(g, cx, cy, ...box(20, 20, 60, 60, 80));
    stampRoofs(g, cx, cy, ...box(30, 30, 40, 40, 95.25));
    stampRoofs(g, cx, cy, ...box(32, 32, 38, 38, 12));
    expect(readRoof(g, cx, cy, p(50, 50))).toBe(80);
    expect(readRoof(g, cx, cy, p(35, 35))).toBe(95.3); // 올림: 낮게 적지 않는다
    expect(readRoof(g, cx, cy, p(100, 100))).toBeNull();
  });
  it('모서리 바로 바깥도 건물로 본다', () => {
    const g = new Int16Array(ROOF_N * ROOF_N).fill(ROOF_NONE);
    stampRoofs(g, cx, cy, ...box(20, 20, 60, 60, 80));
    expect(readRoof(g, cx, cy, p(60.5, 40))).toBe(80);
    expect(readRoof(g, cx, cy, p(63, 40))).toBeNull();
  });
  it('칸 밖으로 나간 건물은 안쪽만 새긴다', () => {
    const g = new Int16Array(ROOF_N * ROOF_N).fill(ROOF_NONE);
    stampRoofs(g, cx, cy, ...box(-50, -50, 5, 5, 40));
    expect(g[0]).toBe(400);
    expect(g[10]).toBe(ROOF_NONE);
  });
});
