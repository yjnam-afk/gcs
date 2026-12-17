/**
 * 지나온 궤적과 기체에서 땅까지 내린 선.
 * 개체(Entity)의 선은 장면마다 모든 점을 다시 계산해 올린다: 기체마다 3,000점이면 30대가 오래 날수록 화면이 느려졌다.
 * 여기서는 이미 지나온 부분은 굳혀 두고, 끝의 짧은 토막만 고친다.
 */
import { Cartesian3, Color, Material, PolylineCollection, type Polyline, type Viewer } from 'cesium';

/** 굳히는 토막 하나의 점 수 */
const CHUNK = 48;
/** 굳힌 토막이 이만큼 모이면 한 묶음으로, 묶음이 이만큼 모이면 큰 묶음으로 합친다 (묶음마다 한 번에 그려진다) */
const MERGE = 16;
/** 큰 묶음 수의 한도: 넘으면 가장 오래된 것부터 지운다 (모든 기체를 합쳐 약 200 km) */
const MAX_BIG = 8;
const STEP_M = 2;
/** 한 번에 이만큼 건너뛰었으면 그사이를 날아온 것으로 잇지 않는다 (수신이 끊겼다 이어짐, 기록 재생에서 다른 때로 감) */
const BREAK_M = 200;

export interface Trail {
  /** 장면마다: 지금 자리와 그 아래 땅 */
  move: (at: Cartesian3, ground: Cartesian3) => void;
  /** 지나온 선만 지운다 */
  clear: () => void;
  remove: () => void;
}

export function createTrails(viewer: Viewer): () => Trail {
  // 색이 같은 선끼리 모아야 한 번에 그려진다 (섞어 두면 선마다 따로 그린다)
  const collect = (): PolylineCollection => viewer.scene.primitives.add(new PolylineCollection()) as PolylineCollection;
  const tails = collect();
  const drops = collect();
  const color = (alpha: number): Material => Material.fromType('Color', { color: Color.WHITE.withAlpha(alpha) });
  /** 굳힌 토막: 낱개 · 묶음 · 큰 묶음. 토막마다 따로 두면 30대가 오래 날 때 1,800번을 따로 그린다 */
  const frozen: PolylineCollection[][] = [[], [], []];
  const owners = new WeakMap<Polyline, object>();
  const bundle = (parts: { line: Cartesian3[]; owner: object }[]): PolylineCollection => {
    const c = collect();
    for (const p of parts) owners.set(c.add({ positions: p.line, width: 2, material: color(0.7) }), p.owner);
    return c;
  };
  const partsOf = (c: PolylineCollection): { line: Cartesian3[]; owner: object }[] =>
    Array.from({ length: c.length }, (_, i) => { const l = c.get(i); return { line: l.positions, owner: owners.get(l) ?? l }; });
  const keep = (line: Cartesian3[], owner: object): void => {
    frozen[0].push(bundle([{ line, owner }]));
    for (let level = 0; level < 2; level += 1) {
      if (frozen[level].length < MERGE) return;
      const old = frozen[level].splice(0);
      frozen[level + 1].push(bundle(old.flatMap(partsOf)));
      for (const c of old) viewer.scene.primitives.remove(c);
    }
    if (frozen[2].length > MAX_BIG) viewer.scene.primitives.remove(frozen[2].shift());
  };
  const forget = (owner: object): void => {
    for (const level of frozen) {
      for (let i = level.length - 1; i >= 0; i -= 1) {
        const c = level[i];
        for (let k = c.length - 1; k >= 0; k -= 1) { const l = c.get(k); if (owners.get(l) === owner) c.remove(l); }
        if (!c.length) { viewer.scene.primitives.remove(c); level.splice(i, 1); }
      }
    }
  };
  return () => {
    const owner = {};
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
      keep(points, owner);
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
        if (points.length && Cartesian3.distance(points[points.length - 1], at) > BREAK_M) {
          if (points.length > 1) keep(points, owner);
          points = [];
        }
        const last = points[points.length - 1];
        if (!last || Cartesian3.distance(last, at) > STEP_M) {
          points.push(Cartesian3.clone(at));
          if (points.length >= CHUNK) freeze();
        }
        if (tail) tail.positions = padded(at);
        else tail = tails.add({ positions: padded(at), width: 2, material: color(0.7) });
      },
      clear() {
        if (tail) tails.remove(tail);
        forget(owner);
        points = [];
        tail = null;
      },
      remove() {
        if (tail) tails.remove(tail);
        if (drop) drops.remove(drop);
        forget(owner);
        points = [];
        tail = drop = null;
      },
    };
  };
}
