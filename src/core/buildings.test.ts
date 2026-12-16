import { describe, expect, it } from 'vitest';
import { BUILDING_BUFFER_M, ROOF_EXTRA_M, buildingHeightM, obstacleHeightAt, obstacleHeights, toFootprint, type GeoFeature } from './buildings';

// 다산동 근처 20 m × 20 m 건물 (높이 80 m)
const LON = 127.1527;
const LAT = 37.6247;
const dLon = 10 / (111_320 * Math.cos((LAT * Math.PI) / 180));
const dLat = 10 / 110_540;
const square: GeoFeature = {
  geometry: {
    type: 'MultiPolygon',
    coordinates: [[[[LON - dLon, LAT - dLat], [LON + dLon, LAT - dLat], [LON + dLon, LAT + dLat], [LON - dLon, LAT + dLat], [LON - dLon, LAT - dLat]]]],
  },
  properties: { h: 80, bflr_co: 25, nf_id: 'B1' },
};

describe('건물 장애물', () => {
  const fp = toFootprint(square, 0);

  it('외곽선을 중심 기준 m 좌표로 바꾼다', () => {
    expect(fp).not.toBeNull();
    expect(fp!.id).toBe('B1');
    expect(fp!.areaM2).toBeGreaterThan(390);
    expect(fp!.areaM2).toBeLessThan(410);
    expect(fp!.use).toBe('apartment');
  });

  it('건물 위의 점은 건물 높이 + 옥탑 여유', () => {
    expect(obstacleHeightAt([fp!], { lonDeg: LON, latDeg: LAT })).toBe(80 + ROOF_EXTRA_M);
  });

  it('외곽선 바깥 여유 거리 안은 건물로 본다', () => {
    const just = (10 + BUILDING_BUFFER_M - 1) / (111_320 * Math.cos((LAT * Math.PI) / 180));
    expect(obstacleHeightAt([fp!], { lonDeg: LON + just, latDeg: LAT })).toBe(80 + ROOF_EXTRA_M);
  });

  it('멀리 떨어진 점은 0', () => {
    const far = 30 / (111_320 * Math.cos((LAT * Math.PI) / 180));
    expect(obstacleHeightAt([fp!], { lonDeg: LON + far, latDeg: LAT })).toBe(0);
  });

  it('높이가 없으면 층수×3 m, 둘 다 없으면 6 m', () => {
    expect(buildingHeightM({ heightM: null, floors: 4 })).toBe(12);
    expect(buildingHeightM({ heightM: null, floors: null })).toBe(6);
  });

  it('너무 작은 조각은 버린다', () => {
    const tiny: GeoFeature = { geometry: { type: 'Polygon', coordinates: [[[LON, LAT], [LON + 1e-6, LAT], [LON + 1e-6, LAT + 1e-6], [LON, LAT]]] }, properties: {} };
    expect(toFootprint(tiny, 0)).toBeNull();
  });
});

describe('건물 자료를 받지 못했을 때', () => {
  it('"건물 없음"(0)이 아니라 "모름"(null)으로 답하고, 다음에 다시 받는다', async () => {
    const own = globalThis.fetch;
    const at = [{ latDeg: 35.1234, lonDeg: 128.4321 }];
    try {
      globalThis.fetch = (() => Promise.resolve(new Response('', { status: 503 }))) as typeof fetch;
      expect(await obstacleHeights(at, 'http://x/items')).toEqual([null]);
      globalThis.fetch = (() => Promise.resolve(Response.json({ features: [] }))) as typeof fetch;
      expect(await obstacleHeights(at, 'http://x/items')).toEqual([0]);
    } finally {
      globalThis.fetch = own;
    }
  });
});
