/** 건물 윗면 높이표의 칸 규칙. 만드는 쪽(twin/roofs.ts)과 쓰는 쪽(core/roofs.ts)이 함께 쓴다 */
/** 칸 한 변 (도). 서울에서 약 177 × 222 m */
export const ROOF_CELL_DEG = 0.002;
/** 칸 하나의 가로·세로 눈 수 (눈 하나가 약 0.9 × 1.1 m) */
export const ROOF_N = 200;
/** 건물이 없는 눈 */
export const ROOF_NONE = -32768;
/** 높이는 10 cm 단위 정수로 적는다 (타원체 높이) */
export const ROOF_UNIT = 10;
export const roofCell = (lonDeg: number, latDeg: number): [number, number] => [Math.floor(lonDeg / ROOF_CELL_DEG), Math.floor(latDeg / ROOF_CELL_DEG)];

/** 삼각형들의 윗면을 칸에 새긴다. 점은 [경도, 위도, 높이] 를 이어 붙인 것 */
export function stampRoofs(grid: Int16Array, cx: number, cy: number, points: Float64Array, tris: Uint32Array): void {
  const gx = (i: number): number => (points[i * 3] / ROOF_CELL_DEG - cx) * ROOF_N;
  const gy = (i: number): number => (points[i * 3 + 1] / ROOF_CELL_DEG - cy) * ROOF_N;
  for (let t = 0; t + 2 < tris.length; t += 3) {
    const a = tris[t], b = tris[t + 1], c = tris[t + 2];
    const ax = gx(a), ay = gy(a), bx = gx(b), by = gy(b), px = gx(c), py = gy(c);
    const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, px) - 0.5)), x1 = Math.min(ROOF_N - 1, Math.floor(Math.max(ax, bx, px) - 0.5));
    const y0 = Math.max(0, Math.ceil(Math.min(ay, by, py) - 0.5)), y1 = Math.min(ROOF_N - 1, Math.floor(Math.max(ay, by, py) - 0.5));
    if (x0 > x1 || y0 > y1) continue;
    const den = (by - py) * (ax - px) + (px - bx) * (ay - py);
    if (Math.abs(den) < 1e-9) continue; // 곧게 선 벽: 윗면이 없다
    const az = points[a * 3 + 2], bz = points[b * 3 + 2], cz = points[c * 3 + 2];
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const u = ((by - py) * (x + 0.5 - px) + (px - bx) * (y + 0.5 - py)) / den;
        const v = ((py - ay) * (x + 0.5 - px) + (ax - px) * (y + 0.5 - py)) / den;
        if (u < -1e-6 || v < -1e-6 || u + v > 1 + 1e-6) continue;
        const z = Math.ceil((u * az + v * bz + (1 - u - v) * cz) * ROOF_UNIT);
        const i = y * ROOF_N + x;
        if (z > grid[i]) grid[i] = Math.min(32767, z);
      }
    }
  }
}
