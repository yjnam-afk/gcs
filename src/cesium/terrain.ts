import { Cartographic, type TerrainProvider } from 'cesium';
import { groundObstacles } from '../core/forest';
import type { GeoPoint } from '../core/types';
import { distanceM } from '../core/geo';
import { getWorldTerrain, sampleTerrainHeights, terrainSourceLabel } from './setup';

/** 지점들의 표면(건물 윗면 포함) 타원체 높이. 모르는 지점은 null */
export type SurfaceSampler = (points: GeoPoint[]) => Promise<Array<number | null>>;

const SURFACE_TIMEOUT_MS = 350; // 8초였을 때는 임무 점검이 16초 넘게 걸렸다

interface Tracked {
  point: GeoPoint;
  heightM: number | null; topM: number | null;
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
  /** 지형을 어디서 받는지 (화면 표기용) */
  readonly sourceLabel = terrainSourceLabel;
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
  heightUnder(key: number, point: GeoPoint, altM: number): number | null {
    if (!this.provider) return 0;
    let t = this.tracked.get(key);
    if (!t) {
      t = { point, heightM: null, topM: null, pending: false };
      this.tracked.set(key, t);
    }
    if (!t.pending && (t.heightM === null || distanceM(t.point, point) > 3)) {
      t.pending = true;
      const entry = t;
      // 화면을 따로 그려 재지 않고(한 번에 수십 ms 가 들어 비행 중 화면이 끊겼다) 지형과 건물·숲 자료에서 바로 읽는다
      void Promise.all([this.sampleParts([point], false), groundObstacles([point])]).then(([[part], [obstacle]]) => {
        entry.pending = false;
        if (part.ground !== null) {
          entry.heightM = part.ground;
          entry.topM = part.ground + (obstacle ?? 0);
          entry.point = point;
        }
      });
    }
    // 건물 위에 떠 있으면 지붕까지, 건물 옆(지붕보다 낮게)에 있으면 땅까지 잰다.
    // 자료의 건물에는 여유 폭 4 m 가 있어, 구분하지 않으면 건물 옆에 세워 둔 기체가 "지면까지 0 m" 로 나온다
    return t.topM !== null && altM >= t.topM ? t.topM : t.heightM;
  }

  /** 화면에서 잰 윗면 높이 (자리별로 적어 둔다) */
  private tops = new Map<string, number>();

  setSurfaceSampler(sampler: SurfaceSampler | null): void {
    this.surface = sampler;
  }

  /** 건물 높이까지 검사에 들어가는지 */
  get includesBuildings(): boolean {
    return this.surface !== null;
  }

  /**
   * 여러 지점의 지형 높이와, 3D 화면에 올라온 건물·구조물 윗면 높이를 따로 돌려준다.
   * 지형 조회가 실패한 지점은 ground 가 null. 윗면은 못 읽었으면(화면이 아직 안 올라옴·시간 초과) null.
   */
  async sampleParts(points: GeoPoint[], measure = true): Promise<Array<{ ground: number | null; top: number | null }>> {
    await this.ready;
    if (!this.provider) return points.map(() => ({ ground: 0, top: null }));
    let ground: Array<number | null>;
    try {
      const cartos = points.map((p) => Cartographic.fromDegrees(p.lonDeg, p.latDeg));
      ground = await sampleTerrainHeights(this.provider, cartos);
    } catch {
      return points.map(() => ({ ground: null, top: null }));
    }
    let tops: Array<number | null> | null = null;
    if (this.surface) {
      // 화면에서 윗면을 재는 일은 느리다 (그 자리의 가장 고운 조각이 올 때까지 기다린다). 점검을 그동안 세워 두지 않는다:
      // 잠깐만 기다리고, 늦게 온 값은 적어 두었다가 다음 점검부터 쓴다. 그 사이에는 건물 자료·임상도 높이로 본다
      const key = (p: GeoPoint): string => `${p.lonDeg.toFixed(5)},${p.latDeg.toFixed(5)}`;
      const missing = points.filter((p) => !this.tops.has(key(p)));
      if (missing.length && measure) {
        const job = this.surface(missing).then((got) => {
          missing.forEach((p, i) => { if (got[i] !== null) this.tops.set(key(p), got[i] as number); });
          if (this.tops.size > 50_000) for (const k of [...this.tops.keys()].slice(0, 10_000)) this.tops.delete(k);
        }).catch(() => undefined);
        await Promise.race([job, new Promise<void>((resolve) => setTimeout(resolve, SURFACE_TIMEOUT_MS))]);
      }
      tops = points.map((p) => this.tops.get(key(p)) ?? null);
    }
    return ground.map((g, i) => ({ ground: g, top: tops?.[i] ?? null }));
  }

  /**
   * 여러 지점의 표면 높이 (임무 계획·전방 검사용). 조회 실패 지점은 null.
   * 지형 높이와, 3D 화면에 올라온 건물·구조물 윗면 높이 중 높은 쪽을 돌려준다.
   */
  async sample(points: GeoPoint[]): Promise<Array<number | null>> {
    const parts = await this.sampleParts(points);
    // 표면 자료가 지형보다 낮게 나오면(자료 구멍) 지형 값을 믿는다
    return parts.map(({ ground, top }) => (ground === null ? null : top !== null && top > ground ? top : ground));
  }
}
