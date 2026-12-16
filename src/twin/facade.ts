/**
 * 건물 외벽 재질 (게임용 표준 재질). 배치·높이는 실제 자료, 겉모습은 용도별 표준 외벽.
 * 텍스처 한 장 = 가로 3 m × 한 층 3.3 m. 벽 UV 를 m 단위로 주고 반복해서 깐다.
 */
import type { BuildingUse } from '../core/buildings';
import { encodePng } from './ground';

export const BAY_M = 3;
export const FLOOR_M = 3.3;
const N = 128;

type Rgb = [number, number, number];

function draw(wall: Rgb, glass: Rgb, win: { x0: number; x1: number; y0: number; y1: number }, frame: Rgb, band?: { y0: number; y1: number; c: Rgb }): Uint8Array {
  const px = new Uint8Array(N * N * 4);
  for (let y = 0; y < N; y += 1) for (let x = 0; x < N; x += 1) {
    const u = x / N;
    const v = y / N; // 0 = 위
    let c: Rgb = wall;
    const inWin = u >= win.x0 && u < win.x1 && v >= win.y0 && v < win.y1;
    if (inWin) {
      // 유리: 위가 밝고 아래가 어두운 하늘 반사
      const k = 1.15 - 0.4 * ((v - win.y0) / (win.y1 - win.y0));
      c = [glass[0] * k, glass[1] * k, glass[2] * k];
      const edge = Math.min(u - win.x0, win.x1 - u, v - win.y0, win.y1 - v);
      if (edge < 0.018) c = frame;
    }
    if (band && v >= band.y0 && v < band.y1) c = band.c;
    // 아주 약한 얼룩 (평면 느낌 줄이기)
    const n = (Math.sin(x * 12.9898 + y * 78.233) * 43758.5453) % 1;
    const j = 1 + (n - 0.5) * 0.04;
    const i = (y * N + x) * 4;
    px[i] = Math.min(255, c[0] * j);
    px[i + 1] = Math.min(255, c[1] * j);
    px[i + 2] = Math.min(255, c[2] * j);
    px[i + 3] = 255;
  }
  return encodePng(px, N, N);
}

const cache = new Map<string, Uint8Array>();

export function facadePng(use: BuildingUse): Uint8Array {
  let png = cache.get(use);
  if (!png) {
    png =
      use === 'commercial'
        ? draw([150, 156, 162], [70, 98, 122], { x0: 0.03, x1: 0.97, y0: 0.08, y1: 0.92 }, [60, 64, 70]) // 유리 커튼월
        : use === 'apartment'
          ? draw([222, 214, 198], [86, 104, 116], { x0: 0.12, x1: 0.88, y0: 0.3, y1: 0.82 }, [240, 240, 236], { y0: 0.86, y1: 0.94, c: [200, 192, 178] })
          : use === 'villa'
            ? draw([196, 176, 152], [80, 92, 100], { x0: 0.25, x1: 0.75, y0: 0.32, y1: 0.78 }, [235, 232, 225])
            : use === 'industrial'
              ? draw([176, 180, 180], [96, 108, 112], { x0: 0.1, x1: 0.9, y0: 0.1, y1: 0.28 }, [130, 134, 136])
              : draw([200, 198, 192], [84, 100, 112], { x0: 0.2, x1: 0.8, y0: 0.3, y1: 0.8 }, [228, 228, 224]);
    cache.set(use, png);
  }
  return png;
}
