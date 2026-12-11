import { describe, expect, it } from 'vitest';
import { ancestorWindow, sampleTile, terrariumHeightM, tilePosition, tileUrl } from './terrarium';

describe('Terrarium DEM 타일', () => {
  it('픽셀 색을 높이로 바꾼다', () => {
    expect(terrariumHeightM(128, 0, 0)).toBe(0);
    expect(terrariumHeightM(128, 100, 128)).toBe(100.5);
    expect(terrariumHeightM(127, 246, 0)).toBe(-10);
  });

  it('경위도가 놓이는 타일을 찾는다', () => {
    // 서울 시청 부근은 확대 10단계에서 x 873, y 396 타일이다
    const p = tilePosition(126.978, 37.5665, 10);
    expect(Math.floor(p.x)).toBe(873);
    expect(Math.floor(p.y)).toBe(396);
    const origin = tilePosition(0, 0, 1);
    expect(origin.x).toBeCloseTo(1, 9);
    expect(origin.y).toBeCloseTo(1, 9);
  });

  it('주소 틀을 채운다', () => {
    expect(tileUrl('http://tiles/data/dem/{z}/{x}/{y}.png', 12, 3494, 1586)).toBe('http://tiles/data/dem/12/3494/1586.png');
  });

  it('타일 안 높이를 보간한다', () => {
    const tile = new Float32Array([0, 10, 20, 30]);
    expect(sampleTile(tile, 2, 0.25, 0.25)).toBe(0);
    expect(sampleTile(tile, 2, 0.5, 0.5)).toBe(15);
    expect(sampleTile(tile, 2, 0.75, 0.25)).toBe(10);
    // 가장자리 밖은 가장자리 값
    expect(sampleTile(tile, 2, 0, 0)).toBe(0);
    expect(sampleTile(tile, 2, 1, 1)).toBe(30);
  });

  it('조상 타일에서 자식 타일의 구역을 구한다', () => {
    const w = ancestorWindow(13, 6, 17, 15);
    expect(w).toEqual({ x: 3, y: 1, offsetU: 0.25, offsetV: 0.5, scale: 0.25 });
    expect(ancestorWindow(5, 7, 12, 12)).toEqual({ x: 5, y: 7, offsetU: 0, offsetV: 0, scale: 1 });
  });
});
