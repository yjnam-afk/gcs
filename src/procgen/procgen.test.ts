import { describe, expect, it } from 'vitest';
import { DEFAULT_PROCGEN_CONFIG } from './config';
import { cleanFootprint, insetPolygon, rayDistance, signedArea, triangulate } from './footprint';
import { generateBuilding, resolveHeight, type BuildingInput, type Vec2 } from './index';

const RECT: Vec2[] = [[0, 0], [62, 0], [62, 12.5], [0, 12.5]];
const L_SHAPE: Vec2[] = [[0, 0], [52, 0], [52, 13], [13, 13], [13, 42], [0, 42]];

const input = (footprint: Vec2[], over: Partial<BuildingInput> = {}): BuildingInput => ({
  id: 'B-0001',
  footprint,
  heightM: 58,
  floors: 20,
  use: 'apartment',
  groundMinM: 30,
  groundMaxM: 34,
  ...over,
});

describe('외곽선 계산', () => {
  it('방향을 반시계로 맞추고 되풀이된 점을 뺀다', () => {
    const cw: Vec2[] = [[0, 0], [0, 10], [5, 10], [10, 10], [10, 0], [0, 0]];
    const poly = cleanFootprint(cw);
    expect(poly).toHaveLength(4);
    expect(signedArea(poly)).toBeCloseTo(100);
  });
  it('오목한 외곽선도 넓이가 맞게 삼각형으로 나눈다', () => {
    const tris = triangulate(L_SHAPE);
    let area = 0;
    for (let i = 0; i < tris.length; i += 3) area += signedArea([L_SHAPE[tris[i]], L_SHAPE[tris[i + 1]], L_SHAPE[tris[i + 2]]]);
    expect(area).toBeCloseTo(signedArea(L_SHAPE));
    expect(tris).toHaveLength((L_SHAPE.length - 2) * 3);
  });
  it('안쪽으로 들인 외곽선과 깊이 재기', () => {
    const inner = insetPolygon(RECT, 0.2);
    expect(signedArea(inner)).toBeCloseTo((62 - 0.4) * (12.5 - 0.4));
    expect(rayDistance(RECT, [31, 0.05], [0, 1])).toBeCloseTo(12.45);
  });
});

describe('판상형 아파트 생성', () => {
  for (const [name, footprint] of [['직사각형', RECT], ['ㄱ자', L_SHAPE]] as const) {
    it(`${name}: 메시가 온전하다`, () => {
      const mesh = generateBuilding(input(footprint));
      expect(mesh.type).toBe('apartmentSlab');
      expect(mesh.stats.vertices).toBeGreaterThan(5000);
      expect(mesh.positions.every(Number.isFinite)).toBe(true);
      expect(Math.max(...mesh.indices)).toBeLessThan(mesh.stats.vertices);
      for (let i = 0; i < mesh.normals.length; i += 3) {
        expect(Math.hypot(mesh.normals[i], mesh.normals[i + 1], mesh.normals[i + 2])).toBeCloseTo(1, 4);
      }
      expect(mesh.groups.reduce((n, g) => n + g.count, 0)).toBe(mesh.indices.length);
      const names = mesh.groups.map((g) => g.material);
      for (const m of ['wall', 'sideWall', 'glass', 'balconySlab', 'railing', 'roof', 'roofEquipment', 'plinth']) expect(names).toContain(m);
    });
    it(`${name}: 경사지에서 뜨지 않게 지형 최저점 아래까지 내려가고, 벽 꼭대기는 자료 높이와 같다`, () => {
      const mesh = generateBuilding(input(footprint));
      expect(mesh.bounds.minZ).toBeCloseTo(-(4 + DEFAULT_PROCGEN_CONFIG.common.plinthEmbedM));
      expect(mesh.bounds.maxZ).toBeGreaterThan(58); // 옥탑은 벽보다 높다
      expect(mesh.bounds.maxZ).toBeLessThan(58 + 4);
      expect(mesh.info['계단실']).toBeGreaterThan(0);
    });
  }

  it('같은 건물 번호면 같은 결과, 다른 번호면 다른 결과', () => {
    const a = generateBuilding(input(RECT));
    const b = generateBuilding(input(RECT));
    expect(Array.from(a.positions)).toEqual(Array.from(b.positions));
    expect(a.colors).toEqual(b.colors);
    const seen = new Set<string>();
    for (let i = 0; i < 12; i += 1) {
      const m = generateBuilding(input(RECT, { id: `B-${i}` }));
      seen.add(`${m.info['1층']}|${JSON.stringify(m.colors.wall)}|${JSON.stringify(m.colors.accent)}`);
    }
    expect(seen.size).toBeGreaterThan(3);
  });

  it('1층 방식과 난간 방식을 설정으로 바꾼다', () => {
    const cfg = (over: object) => ({ ...DEFAULT_PROCGEN_CONFIG, apartmentSlab: { ...DEFAULT_PROCGEN_CONFIG.apartmentSlab, ...over } });
    expect(generateBuilding(input(RECT), cfg({ groundFloor: 'pilotis' })).info['1층']).toBe('필로티');
    expect(generateBuilding(input(RECT), cfg({ groundFloor: 'entrance' })).info['1층']).toBe('출입구');
    const glass = generateBuilding(input(RECT), cfg({ railingStyle: 'glass' }));
    const bars = generateBuilding(input(RECT), cfg({ railingStyle: 'bars' }));
    expect(bars.stats.vertices).toBeGreaterThan(glass.stats.vertices);
    expect(glass.groups.some((g) => g.material === 'railingGlass')).toBe(true);
  });

  it('층수와 높이가 어긋나면 높이에 맞춰 층수를 다시 잡는다', () => {
    const mesh = generateBuilding(input(RECT, { floors: 5, heightM: 58 }));
    expect(mesh.info['층수']).toBeGreaterThan(15);
  });

  it('아파트가 아니면 단순 상자', () => {
    const mesh = generateBuilding(input(RECT, { use: 'commercial' }));
    expect(mesh.type).toBe('box');
    expect(mesh.stats.triangles).toBe(4 * 2 + 2);
  });
});

describe('높이 결측 처리', () => {
  it('높이 → 층수×3 m → 6 m 순서로 쓰고 출처를 남긴다', () => {
    expect(resolveHeight(45, 15)).toEqual({ heightM: 45, floors: 15, heightSource: 'data' });
    expect(resolveHeight(0, 12)).toEqual({ heightM: 36, floors: 12, heightSource: 'floors' });
    expect(resolveHeight(null, null)).toEqual({ heightM: 6, floors: 2, heightSource: 'default' });
  });
});
