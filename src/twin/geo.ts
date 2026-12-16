/** WGS84 좌표 변환 (Cesium 없이 서버에서 쓴다) */
const A = 6378137;
const E2 = 6.69437999014e-3;
const RAD = Math.PI / 180;

export type Vec3 = [number, number, number];

export function toEcef(lonDeg: number, latDeg: number, h: number): Vec3 {
  const lon = lonDeg * RAD;
  const lat = latDeg * RAD;
  const s = Math.sin(lat);
  const n = A / Math.sqrt(1 - E2 * s * s);
  return [(n + h) * Math.cos(lat) * Math.cos(lon), (n + h) * Math.cos(lat) * Math.sin(lon), (n * (1 - E2) + h) * s];
}

/** 동·북·위 축 (ECEF 단위 벡터) */
export function enuAxes(lonDeg: number, latDeg: number): { e: Vec3; n: Vec3; u: Vec3 } {
  const lon = lonDeg * RAD;
  const lat = latDeg * RAD;
  return {
    e: [-Math.sin(lon), Math.cos(lon), 0],
    n: [-Math.sin(lat) * Math.cos(lon), -Math.sin(lat) * Math.sin(lon), Math.cos(lat)],
    u: [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)],
  };
}

/** 지역 동·북·위 좌표 → ECEF 변환 행렬 (3D Tiles 의 transform: 열 우선 16개) */
export function enuToEcefMatrix(lonDeg: number, latDeg: number, h: number): number[] {
  const { e, n, u } = enuAxes(lonDeg, latDeg);
  const p = toEcef(lonDeg, latDeg, h);
  return [...e, 0, ...n, 0, ...u, 0, ...p, 1];
}

/** 경위도·높이 → 원점(lon0, lat0, h0) 기준 동·북·위 m (지구 곡률을 그대로 반영) */
export function makeEnuProjector(lon0: number, lat0: number, h0 = 0): (lonDeg: number, latDeg: number, h: number) => Vec3 {
  const o = toEcef(lon0, lat0, h0);
  const { e, n, u } = enuAxes(lon0, lat0);
  return (lonDeg, latDeg, h) => {
    const p = toEcef(lonDeg, latDeg, h);
    const d: Vec3 = [p[0] - o[0], p[1] - o[1], p[2] - o[2]];
    return [d[0] * e[0] + d[1] * e[1] + d[2] * e[2], d[0] * n[0] + d[1] * n[1] + d[2] * n[2], d[0] * u[0] + d[1] * u[1] + d[2] * u[2]];
  };
}

/** 웹 메르카토르 타일의 경위도 범위 */
export function tileBounds(z: number, x: number, y: number): { west: number; south: number; east: number; north: number } {
  const n = 2 ** z;
  const lon = (i: number): number => (i / n) * 360 - 180;
  const lat = (j: number): number => Math.atan(Math.sinh(Math.PI * (1 - (2 * j) / n))) / RAD;
  return { west: lon(x), east: lon(x + 1), north: lat(y), south: lat(y + 1) };
}

export const toRad = (deg: number): number => deg * RAD;
