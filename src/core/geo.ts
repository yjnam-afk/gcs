import type { GeoPoint } from './types';

const R = 6371008.8; // 평균 지구 반지름 (m)
const DEG = Math.PI / 180;

/** 두 지점 사이 수평 거리 (m) */
export function distanceM(a: GeoPoint, b: GeoPoint): number {
  const dLat = (b.latDeg - a.latDeg) * DEG;
  const dLon = (b.lonDeg - a.lonDeg) * DEG;
  const s =
    Math.sin(dLat / 2) ** 2 + Math.cos(a.latDeg * DEG) * Math.cos(b.latDeg * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** a 에서 b 를 바라보는 방위 (도, 0 = 북, 시계 방향) */
export function bearingDeg(a: GeoPoint, b: GeoPoint): number {
  const dLon = (b.lonDeg - a.lonDeg) * DEG;
  const y = Math.sin(dLon) * Math.cos(b.latDeg * DEG);
  const x =
    Math.cos(a.latDeg * DEG) * Math.sin(b.latDeg * DEG) -
    Math.sin(a.latDeg * DEG) * Math.cos(b.latDeg * DEG) * Math.cos(dLon);
  return (Math.atan2(y, x) / DEG + 360) % 360;
}

/** 기준점에서 북·동으로 (m) 옮긴 지점. 수 km 범위에서 충분히 정확한 평면 근사 */
export function offsetM(origin: GeoPoint, northM: number, eastM: number): GeoPoint {
  return {
    latDeg: origin.latDeg + northM / R / DEG,
    lonDeg: origin.lonDeg + eastM / (R * Math.cos(origin.latDeg * DEG)) / DEG,
  };
}

/** 기준점에서 본 대상의 북·동 거리 (m) */
export function toLocalM(origin: GeoPoint, p: GeoPoint): { northM: number; eastM: number } {
  return {
    northM: (p.latDeg - origin.latDeg) * DEG * R,
    eastM: (p.lonDeg - origin.lonDeg) * DEG * R * Math.cos(origin.latDeg * DEG),
  };
}
