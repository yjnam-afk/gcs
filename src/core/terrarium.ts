/**
 * Terrarium 방식 DEM 타일 계산 (사내 타일 서버의 dem_korea 가 이 방식이다).
 * 화면·네트워크와 무관한 순수 계산만 둔다.
 */

/** 픽셀 색 → 높이(m). Terrarium: 높이 = R×256 + G + B/256 − 32768 */
export function terrariumHeightM(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

const MAX_MERCATOR_LAT = 85.0511287798066;

/** 경위도가 놓이는 타일 좌표 (소수부 = 타일 안 위치, y 는 북쪽이 0) */
export function tilePosition(lonDeg: number, latDeg: number, zoom: number): { x: number; y: number } {
  const n = 2 ** zoom;
  const lat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, latDeg));
  const rad = (lat * Math.PI) / 180;
  const x = ((lonDeg + 180) / 360) * n;
  const y = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
  return { x: Math.max(0, Math.min(n - 1e-9, x)), y: Math.max(0, Math.min(n - 1e-9, y)) };
}

/** 주소 틀의 {z} {x} {y} 를 채운다 */
export function tileUrl(template: string, z: number, x: number, y: number): string {
  return template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
}

/**
 * 타일 안 위치(u, v: 0~1, 왼쪽 위가 0)의 높이를 주변 네 픽셀로 보간한다.
 * 픽셀 값은 픽셀 가운데의 높이로 본다. 가장자리 밖은 가장자리 값으로 둔다.
 */
export function sampleTile(heights: Float32Array, size: number, u: number, v: number): number {
  const px = Math.max(0, Math.min(size - 1, u * size - 0.5));
  const py = Math.max(0, Math.min(size - 1, v * size - 0.5));
  const x0 = Math.floor(px);
  const y0 = Math.floor(py);
  const x1 = Math.min(size - 1, x0 + 1);
  const y1 = Math.min(size - 1, y0 + 1);
  const fx = px - x0;
  const fy = py - y0;
  const top = heights[y0 * size + x0] * (1 - fx) + heights[y0 * size + x1] * fx;
  const bottom = heights[y1 * size + x0] * (1 - fx) + heights[y1 * size + x1] * fx;
  return top * (1 - fy) + bottom * fy;
}

/**
 * 더 낮은 확대 단계(조상) 타일에서 자식 타일이 차지하는 구역.
 * 자식 타일 안 위치 u 는 조상 타일 안에서 offset + u × scale 이 된다.
 */
export function ancestorWindow(x: number, y: number, level: number, ancestorLevel: number): { x: number; y: number; offsetU: number; offsetV: number; scale: number } {
  const shift = level - ancestorLevel;
  const n = 2 ** shift;
  const ax = Math.floor(x / n);
  const ay = Math.floor(y / n);
  return { x: ax, y: ay, offsetU: (x - ax * n) / n, offsetV: (y - ay * n) / n, scale: 1 / n };
}
