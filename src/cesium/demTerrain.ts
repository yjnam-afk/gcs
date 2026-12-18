import { Credit, CustomHeightmapTerrainProvider, HeightmapTerrainData, WebMercatorTilingScheme, type TerrainProvider } from 'cesium';
import { ancestorWindow, sampleTile, terrariumHeightM, tilePosition, tileUrl } from '../core/terrarium';

interface DemTile {
  size: number;
  heights: Float32Array;
}

/** Cesium 지형 타일 한 장의 격자 수 (가로·세로) */
const GRID = 65;
const CACHE_LIMIT = 320;
/** 바닥 조각을 이 단계보다 잘게 나누지 않는다 */
const FINEST_LEVEL = 18;

/**
 * 사내 타일 서버의 DEM (Terrarium PNG, {z}/{x}/{y}) 을 읽는다.
 * 3D 지형 표시와 지면 높이 조회가 같은 타일을 함께 쓴다.
 */
export class DemSource {
  private cache = new Map<string, Promise<DemTile | null>>();
  readonly template: string;
  readonly minZoom: number;
  readonly maxZoom: number;

  constructor(template: string, minZoom: number, maxZoom: number) {
    this.template = template;
    this.minZoom = minZoom;
    this.maxZoom = maxZoom;
  }

  /** 타일 한 장. 서버에 없으면 null, 받지 못했으면 던진다 */
  private tile(z: number, x: number, y: number): Promise<DemTile | null> {
    const key = `${z}/${x}/${y}`;
    const hit = this.cache.get(key);
    if (hit) {
      // 최근에 쓴 타일을 뒤로 보내 오래 안 쓴 것부터 버린다
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const loading = this.load(z, x, y);
    loading.catch(() => this.cache.delete(key)); // 통신 실패는 기억하지 않는다 (다음에 다시 받는다)
    this.cache.set(key, loading);
    if (this.cache.size > CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    return loading;
  }

  private async load(z: number, x: number, y: number): Promise<DemTile | null> {
    let res: Response;
    // 먼저 우리 서버의 사본 (미리 받아 둔 것, 브라우저도 한 달 기억한다). 그 길이 없거나(404) 답하지 못하면 사내 서버에 직접 묻는다
    if (!this.localOff) {
      const near = await fetch(`/twin/dem/${z}/${x}/${y}.png`).catch(() => null);
      if (near?.status === 204) return null;
      if (near?.ok) return this.decode(near);
      if (near?.status === 404) this.localOff = true;
    }
    for (let attempt = 0; ; attempt += 1) {
      const got = await fetch(tileUrl(this.template, z, x, y)).catch(() => null);
      if (got && (got.ok || got.status < 500)) { res = got; break; }
      if (attempt >= 2) throw new Error(`DEM 타일을 받지 못함 (${got?.status ?? '연결 안 됨'})`);
      await new Promise((r) => setTimeout(r, 500 * 3 ** attempt));
    }
    if (res.status === 404 || res.status === 204) return null;
    if (!res.ok) throw new Error(`DEM 타일 응답 ${res.status}`);
    return this.decode(res);
  }

  /** 우리 서버에 사본 길이 없음 (옛 서버) → 다시 묻지 않는다 */
  private localOff = false;

  private async decode(res: Response): Promise<DemTile> {
    // 색 보정·알파 곱이 들어가면 높이 값이 틀어진다
    const bitmap = await createImageBitmap(await res.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const size = bitmap.width;
    const canvas = new OffscreenCanvas(size, bitmap.height);
    const g = canvas.getContext('2d', { willReadFrequently: true });
    if (!g) throw new Error('DEM 타일을 풀 수 없습니다');
    g.drawImage(bitmap, 0, 0);
    bitmap.close();
    const rgba = g.getImageData(0, 0, size, size).data;
    const heights = new Float32Array(size * size);
    for (let i = 0; i < heights.length; i += 1) heights[i] = terrariumHeightM(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
    return { size, heights };
  }

  /** 지형 타일(x, y, level)의 높이 격자. 자료가 없는 곳(바다)은 0. 받지 못했으면 던진다 → 엔진이 윗단계 땅을 늘려 쓴다 (평평한 땅을 그리지 않는다) */
  async grid(x: number, y: number, level: number): Promise<Float32Array> {
    const out = new Float32Array(GRID * GRID);
    if (level < this.minZoom) return out;
    // 가장 자세한 단계부터 내려가며 있는 타일을 쓴다 (서버에 없는 단계는 위 단계를 늘려 쓴다)
    for (let z = Math.min(level, this.maxZoom); z >= this.minZoom; z -= 1) {
      const w = ancestorWindow(x, y, level, z);
      const tile = await this.tile(z, w.x, w.y);
      if (!tile) continue;
      for (let j = 0; j < GRID; j += 1) {
        const v = w.offsetV + (j / (GRID - 1)) * w.scale;
        for (let i = 0; i < GRID; i += 1) {
          out[j * GRID + i] = sampleTile(tile.heights, tile.size, w.offsetU + (i / (GRID - 1)) * w.scale, v);
        }
      }
      return out;
    }
    return out;
  }

  /** 한 지점의 지면 높이 (m). 자료가 없거나 받지 못했으면 null (모름). 거친 단계의 높이로 얼버무리지 않는다 */
  async heightAt(lonDeg: number, latDeg: number): Promise<number | null> {
    for (let z = this.maxZoom; z >= this.minZoom; z -= 1) {
      const p = tilePosition(lonDeg, latDeg, z);
      const tx = Math.floor(p.x);
      const ty = Math.floor(p.y);
      let tile: DemTile | null;
      try { tile = await this.tile(z, tx, ty); } catch { return null; }
      if (tile) return sampleTile(tile.heights, tile.size, p.x - tx, p.y - ty);
    }
    return null;
  }
}

/**
 * 엔진은 지형 조각의 입체 만들기를 한 번에 5개까지만 맡기고, 나머지는 다음 장면에 다시 묻는다.
 * 장면마다 몇 조각씩만 나아가 지도를 옮길 때마다 5~10초가 걸렸다 → 한꺼번에 맡긴다 (일은 별도 실행줄이 하므로 화면은 막히지 않는다)
 */
function buildAllAtOnce(): void {
  type Mesh = { createMesh: (o: { throttle?: boolean }) => unknown };
  const proto = HeightmapTerrainData.prototype as unknown as Mesh;
  const own = proto.createMesh;
  proto.createMesh = function (o) { return own.call(this, { ...o, throttle: false }); };
}

/** DEM 타일을 3D 지형으로 보여주는 공급자 */
export function createDemTerrainProvider(source: DemSource): TerrainProvider {
  buildAllAtOnce();
  const provider = new CustomHeightmapTerrainProvider({
    width: GRID,
    height: GRID,
    tilingScheme: new WebMercatorTilingScheme(),
    credit: new Credit('사내 DEM'),
    callback: (x, y, level) => source.grid(x, y, level),
  });
  // 어느 단계든 높이를 만들어 줄 수 있다(없는 단계는 위 단계를 늘려 쓴다)고 엔진에 알린다.
  // 엔진 기본값은 '모름'이라, 한 단계를 다 받아야 다음 단계로 내려갔다: 0단계에서 18단계까지 차례로 기다리느라 첫 화면의 바닥이 10초 넘게 늦었다
  provider.getTileDataAvailable = () => true;
  // 바닥을 18단계보다 잘게 쪼개지 않는다: 18단계 한 장의 격자 간격(약 1.9 m)이 높이 원본(16단계)의 한 점 간격과 같고, 바닥 사진도 18단계까지다.
  // 전에는 가까운 땅을 20단계까지 쪼갰다 → 새 정보는 없는데 조각 수만 늘어, 지도를 옮길 때마다 받아 펼칠 조각이 몇 배였다.
  // 오차를 0 으로 두면 엔진이 사진 단계를 잘못 고르므로(0단계) 작게만 줄인다
  const usualError = provider.getLevelMaximumGeometricError.bind(provider);
  provider.getLevelMaximumGeometricError = (level: number) => (level >= FINEST_LEVEL ? usualError(level) / 8 : usualError(level));
  return provider;
}
