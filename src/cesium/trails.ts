/**
 * 지나온 궤적과 기체에서 땅까지 내린 선.
 * 개체(Entity)의 선은 장면마다 모든 점을 다시 계산해 올린다: 기체마다 3,000점이면 30대가 오래 날수록 화면이 느려졌다.
 * 여기서는 이미 지나온 부분은 굳혀 두고, 끝의 짧은 토막만 고친다.
 */
import { Cartesian3, Color, Material, PolylineCollection, type Polyline, type Viewer } from 'cesium';

/** 굳히는 토막 하나의 점 수 */
const CHUNK = 48;
/** 기체마다 남기는 토막 수 (약 3,000점) */
const MAX_CHUNKS = 62;
const STEP_M = 2;

export interface Trail {
  /** 장면마다: 지금 자리와 그 아래 땅 */
  move: (at: Cartesian3, ground: Cartesian3) => void;
  remove: () => void;
}

export function createTrails(viewer: Viewer): () => Trail {
  // 색이 같은 선끼리 모아야 한 번에 그려진다 (섞어 두면 선마다 따로 그린다)
  const collect = (): PolylineCollection => viewer.scene.primitives.add(new PolylineCollection()) as PolylineCollection;
  const tails = collect();
  const drops = collect();
  const color = (alpha: number): Material => Material.fromType('Color', { color: Color.WHITE.withAlpha(alpha) });
  return () => {
    const done: PolylineCollection[] = [];
    /** 끝 토막에 들어 있는 점 (CHUNK 개까지) */
    let points: Cartesian3[] = [];
    let tail: Polyline | null = null;
    let drop: Polyline | null = null;
    const lastAt = new Cartesian3();
    const lastGround = new Cartesian3();
    const down = new Cartesian3();

    /** 끝 토막은 늘 같은 수의 점으로 올린다: 점 수가 바뀌면 엔진이 모든 기체의 선을 다시 만든다. 남는 자리는 지금 자리에서 1 cm 씩 띄워 채운다 */
    const padded = (at: Cartesian3): Cartesian3[] => {
      const out = points.slice();
      const up = Cartesian3.normalize(at, new Cartesian3());
      for (let k = 1; out.length < CHUNK + 2; k += 1) out.push(Cartesian3.add(at, Cartesian3.multiplyByScalar(up, k * 0.01, new Cartesian3()), new Cartesian3()));
      return out;
    };
    const freeze = (): void => {
      const c = collect();
      c.add({ positions: points, width: 2, material: color(0.7) });
      done.push(c);
      if (done.length > MAX_CHUNKS) viewer.scene.primitives.remove(done.shift());
      points = [points[points.length - 1]];
    };

    return {
      move(at, ground) {
        if (drop && Cartesian3.equalsEpsilon(at, lastAt, 0, 0.02) && Cartesian3.equalsEpsilon(ground, lastGround, 0, 0.02)) return;
        Cartesian3.clone(at, lastAt);
        Cartesian3.clone(ground, lastGround);
        // 땅에 서 있을 때 두 점이 겹치지 않게 선의 아래 끝은 땅 밑 1 m 에 둔다
        Cartesian3.multiplyByScalar(ground, 1 - 1 / Cartesian3.magnitude(ground), down);
        const line = [Cartesian3.clone(at), Cartesian3.clone(down)];
        if (drop) drop.positions = line;
        else drop = drops.add({ positions: line, width: 1, material: color(0.45) });
        const last = points[points.length - 1];
        if (!last || Cartesian3.distance(last, at) > STEP_M) {
          points.push(Cartesian3.clone(at));
          if (points.length >= CHUNK) freeze();
        }
        if (tail) tail.positions = padded(at);
        else tail = tails.add({ positions: padded(at), width: 2, material: color(0.7) });
      },
      remove() {
        if (tail) tails.remove(tail);
        if (drop) drops.remove(drop);
        for (const c of done) viewer.scene.primitives.remove(c);
        done.length = 0;
        points = [];
        tail = drop = null;
      },
    };
  };
}
