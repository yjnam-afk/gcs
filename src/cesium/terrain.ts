import { Cartographic, type TerrainProvider } from 'cesium';
import { roofHeights } from '../core/roofs';
import { groundObstacles } from '../core/forest';
import type { GeoPoint } from '../core/types';
import { distanceM } from '../core/geo';
import { getWorldTerrain, sampleTerrainHeights, terrainSourceLabel } from './setup';

/** 건물 윗면 높이표를 기다리는 시간. 한 번 만든 자리는 수십 ms, 처음 보는 자리는 모형을 받느라 1~3초 걸린다. 넘으면 건물 자료 높이로 보고, 늦게 오면 다시 점검한다 */
const ROOF_WAIT_MS = 6000;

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

  /**
   * 여러 지점의 지형 높이와, 실사 건물 모형의 윗면 높이(core/roofs.ts)를 따로 돌려준다.
   * 지형 조회가 실패한 지점은 ground 가 null. 윗면은 건물이 없거나 아직 모르면 null.
   * wait 가 거짓이면 이미 받아 둔 높이표만 본다 (비행 중 되풀이하는 조회)
   */
  async sampleParts(points: GeoPoint[], wait = true): Promise<Array<{ ground: number | null; top: number | null }>> {
    await this.ready;
    if (!this.provider) return points.map(() => ({ ground: 0, top: null }));
    const cartos = points.map((p) => Cartographic.fromDegrees(p.lonDeg, p.latDeg));
    const [ground, tops] = await Promise.all([
      sampleTerrainHeights(this.provider, cartos).catch(() => null),
      roofHeights(points, wait ? ROOF_WAIT_MS : 0),
    ]);
    if (!ground) return points.map(() => ({ ground: null, top: null }));
    return ground.map((g, i) => ({ ground: g, top: tops[i] }));
  }

  /**
   * 여러 지점의 표면 높이 (임무 계획·전방 검사용). 조회 실패 지점은 null.
   * 지형 높이와, 실사 건물 윗면 높이 중 높은 쪽을 돌려준다.
   */
  async sample(points: GeoPoint[]): Promise<Array<number | null>> {
    const parts = await this.sampleParts(points);
    // 표면 자료가 지형보다 낮게 나오면(자료 구멍) 지형 값을 믿는다
    return parts.map(({ ground, top }) => (ground === null ? null : top !== null && top > ground ? top : ground));
  }
}
