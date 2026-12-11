import { Cartographic, type TerrainProvider } from 'cesium';
import type { GeoPoint } from '../core/types';
import { distanceM } from '../core/geo';
import { getWorldTerrain, sampleTerrainHeights } from './setup';

/** 지점들의 표면(건물 윗면 포함) 타원체 높이. 모르는 지점은 null */
export type SurfaceSampler = (points: GeoPoint[]) => Promise<Array<number | null>>;

const SURFACE_TIMEOUT_MS = 8000;

interface Tracked {
  point: GeoPoint;
  heightM: number | null;
  pending: boolean;
}

/**
 * 지면 높이 조회. 지면 기준 고도(AGL)와 임무 경로의 지형 여유 계산에 쓴다.
 * 지형 자료가 없으면 지면 높이를 0(타원체 면)으로 본다.
 */
export class TerrainService {
  private provider: TerrainProvider | null = null;
  private tracked = new Map<number, Tracked>();
  readonly ready: Promise<'world' | 'none'>;
  /** 건물·구조물까지 포함한 표면 높이 조회 (3D 화면이 있는 창에서 등록한다) */
  private surface: SurfaceSampler | null = null;

  constructor() {
    this.ready = getWorldTerrain().then((provider) => {
      this.provider = provider;
      return provider ? 'world' : 'none';
    });
  }

  /**
   * 움직이는 기체 아래의 지면 높이. 바로 돌려줄 수 있는 최근 값을 주고, 필요하면 뒤에서 새로 조회한다.
   * (타일 조회는 비동기라 값이 수 m 늦을 수 있다)
   */
  heightUnder(key: number, point: GeoPoint): number | null {
    if (!this.provider) return 0;
    let t = this.tracked.get(key);
    if (!t) {
      t = { point, heightM: null, pending: false };
      this.tracked.set(key, t);
    }
    if (!t.pending && (t.heightM === null || distanceM(t.point, point) > 3)) {
      t.pending = true;
      const entry = t;
      void this.sample([point]).then(([h]) => {
        entry.pending = false;
        if (h !== null) {
          entry.heightM = h;
          entry.point = point;
        }
      });
    }
    return t.heightM;
  }

  setSurfaceSampler(sampler: SurfaceSampler | null): void {
    this.surface = sampler;
  }

  /** 건물 높이까지 검사에 들어가는지 */
  get includesBuildings(): boolean {
    return this.surface !== null;
  }

  /**
   * 여러 지점의 표면 높이 (임무 계획·전방 검사용). 조회 실패 지점은 null.
   * 지형 높이와, 3D 화면에 올라온 건물·구조물 윗면 높이 중 높은 쪽을 돌려준다.
   */
  async sample(points: GeoPoint[]): Promise<Array<number | null>> {
    await this.ready;
    if (!this.provider) return points.map(() => 0);
    let ground: Array<number | null>;
    try {
      const cartos = points.map((p) => Cartographic.fromDegrees(p.lonDeg, p.latDeg));
      ground = await sampleTerrainHeights(this.provider, cartos);
    } catch {
      return points.map(() => null);
    }
    if (!this.surface) return ground;
    try {
      const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), SURFACE_TIMEOUT_MS));
      const tops = await Promise.race([this.surface(points), timeout]);
      if (!tops) return ground;
      return ground.map((g, i) => {
        const top = tops[i];
        if (g === null) return null;
        // 표면 자료가 지형보다 한참 낮게 나오면(자료 구멍) 지형 값을 믿는다
        return top !== null && top !== undefined && top > g ? top : g;
      });
    } catch {
      return ground;
    }
  }
}
