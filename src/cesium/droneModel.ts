/**
 * 쿼드콥터 3D 모델을 코드로 만들어 glTF data URI 로 돌려준다 (외부 모델 파일 없음).
 * glTF 좌표: +Z 앞, +Y 위, +X 왼쪽. 앞쪽 팔·프로펠러를 주황으로 칠해 기수 방향이 보이게 한다.
 * 프로펠러 4개는 따로 떨어진 노드이고, glTF 애니메이션으로 돈다 (시동이 걸렸을 때만 재생).
 */

type Rgb = [number, number, number];

class MeshBuilder {
  positions: number[] = [];
  normals: number[] = [];
  colors: number[] = [];
  indices: number[] = [];

  private quad(a: number[], b: number[], c: number[], d: number[], normal: number[], color: Rgb): void {
    const base = this.positions.length / 3;
    for (const p of [a, b, c, d]) {
      this.positions.push(p[0], p[1], p[2]);
      this.normals.push(normal[0], normal[1], normal[2]);
      this.colors.push(color[0], color[1], color[2]);
    }
    this.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  /** 중심·크기·Y축 회전으로 상자를 더한다 */
  box(center: number[], size: number[], yawDeg: number, color: Rgb): void {
    const [hx, hy, hz] = [size[0] / 2, size[1] / 2, size[2] / 2];
    const c = Math.cos((yawDeg * Math.PI) / 180);
    const s = Math.sin((yawDeg * Math.PI) / 180);
    const tp = (x: number, y: number, z: number): number[] => [center[0] + x * c + z * s, center[1] + y, center[2] - x * s + z * c];
    const tn = (x: number, y: number, z: number): number[] => [x * c + z * s, y, -x * s + z * c];
    const v = (sx: number, sy: number, sz: number): number[] => tp(sx * hx, sy * hy, sz * hz);
    this.quad(v(-1, 1, 1), v(1, 1, 1), v(1, 1, -1), v(-1, 1, -1), tn(0, 1, 0), color);
    this.quad(v(-1, -1, -1), v(1, -1, -1), v(1, -1, 1), v(-1, -1, 1), tn(0, -1, 0), color);
    this.quad(v(-1, -1, 1), v(1, -1, 1), v(1, 1, 1), v(-1, 1, 1), tn(0, 0, 1), color);
    this.quad(v(1, -1, -1), v(-1, -1, -1), v(-1, 1, -1), v(1, 1, -1), tn(0, 0, -1), color);
    this.quad(v(1, -1, 1), v(1, -1, -1), v(1, 1, -1), v(1, 1, 1), tn(1, 0, 0), color);
    this.quad(v(-1, -1, -1), v(-1, -1, 1), v(-1, 1, 1), v(-1, 1, -1), tn(-1, 0, 0), color);
  }

  /** 세로 원기둥 (모터, 짐벌) */
  cylinder(center: number[], radius: number, height: number, color: Rgb, segments = 12): void {
    const top = center[1] + height / 2;
    const bottom = center[1] - height / 2;
    for (let i = 0; i < segments; i++) {
      const a0 = (i / segments) * Math.PI * 2;
      const a1 = ((i + 1) / segments) * Math.PI * 2;
      const p0 = [center[0] + Math.cos(a0) * radius, center[2] + Math.sin(a0) * radius];
      const p1 = [center[0] + Math.cos(a1) * radius, center[2] + Math.sin(a1) * radius];
      const c = [center[0], center[2]];
      this.quad([c[0], top, c[1]], [p1[0], top, p1[1]], [p0[0], top, p0[1]], [c[0], top, c[1]], [0, 1, 0], color);
      this.quad([c[0], bottom, c[1]], [p0[0], bottom, p0[1]], [p1[0], bottom, p1[1]], [c[0], bottom, c[1]], [0, -1, 0], color);
      const mid = (a0 + a1) / 2;
      this.quad([p0[0], bottom, p0[1]], [p0[0], top, p0[1]], [p1[0], top, p1[1]], [p1[0], bottom, p1[1]], [Math.cos(mid), 0, Math.sin(mid)], color);
    }
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** 여러 메시와 애니메이션 자료를 버퍼 하나에 차례로 담는다 */
class GltfWriter {
  private chunks: Uint8Array[] = [];
  private length = 0;
  bufferViews: Array<Record<string, number>> = [];
  accessors: Array<Record<string, unknown>> = [];

  private push(array: Float32Array | Uint16Array, target?: number): number {
    const bytes = new Uint8Array(array.buffer.slice(0));
    const view: Record<string, number> = { buffer: 0, byteOffset: this.length, byteLength: bytes.byteLength };
    if (target) view.target = target;
    this.bufferViews.push(view);
    this.chunks.push(bytes);
    this.length += bytes.byteLength;
    const pad = (4 - (this.length % 4)) % 4;
    if (pad) {
      this.chunks.push(new Uint8Array(pad));
      this.length += pad;
    }
    return this.bufferViews.length - 1;
  }

  floats(values: number[], type: 'SCALAR' | 'VEC3' | 'VEC4', target?: number, withBounds = false): number {
    const size = type === 'SCALAR' ? 1 : type === 'VEC3' ? 3 : 4;
    const accessor: Record<string, unknown> = {
      bufferView: this.push(new Float32Array(values), target), componentType: 5126, count: values.length / size, type,
    };
    if (withBounds) {
      const min = new Array<number>(size).fill(Infinity);
      const max = new Array<number>(size).fill(-Infinity);
      for (let i = 0; i < values.length; i++) {
        min[i % size] = Math.min(min[i % size], values[i]);
        max[i % size] = Math.max(max[i % size], values[i]);
      }
      accessor.min = min;
      accessor.max = max;
    }
    this.accessors.push(accessor);
    return this.accessors.length - 1;
  }

  indices(values: number[]): number {
    this.accessors.push({ bufferView: this.push(new Uint16Array(values), 34963), componentType: 5123, count: values.length, type: 'SCALAR' });
    return this.accessors.length - 1;
  }

  mesh(m: MeshBuilder, material: number): Record<string, unknown> {
    return {
      primitives: [{
        attributes: {
          POSITION: this.floats(m.positions, 'VEC3', 34962, true),
          NORMAL: this.floats(m.normals, 'VEC3', 34962),
          COLOR_0: this.floats(m.colors, 'VEC3', 34962),
        },
        indices: this.indices(m.indices),
        material,
      }],
    };
  }

  bufferUri(): { uri: string; byteLength: number } {
    const all = new Uint8Array(this.length);
    let offset = 0;
    for (const chunk of this.chunks) {
      all.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { uri: `data:application/octet-stream;base64,${toBase64(all)}`, byteLength: this.length };
  }
}

const cache = new Map<string, string>();

/** 기종별 모형: quad(4개 로터), hexa(6개 로터), vtol(날개 + 로터 4개), plane(날개만) */
export function droneModelUri(kind: 'quad' | 'hexa' | 'vtol' | 'plane' = 'quad'): string {
  const hit = cache.get(kind);
  if (hit) return hit;
  const carbon: Rgb = [0.09, 0.1, 0.12];
  const shell: Rgb = [0.86, 0.88, 0.91];
  const front: Rgb = [1.0, 0.42, 0.04];
  const rear: Rgb = [0.93, 0.95, 0.98];
  const lens: Rgb = [0.03, 0.05, 0.09];
  const arm = 0.4;

  // ----- 몸체 -----
  const body = new MeshBuilder();
  body.box([0, 0, 0], [0.22, 0.09, 0.46], 0, shell); // 동체
  body.box([0, 0.055, -0.02], [0.17, 0.04, 0.3], 0, carbon); // 윗덮개 (배터리)
  body.box([0, 0.01, 0.245], [0.14, 0.07, 0.05], 0, front); // 기수 표시
  body.cylinder([0, -0.09, 0.17], 0.05, 0.08, carbon, 14); // 짐벌
  body.box([0, -0.1, 0.215], [0.06, 0.05, 0.03], 0, lens); // 카메라
  // 로터가 달리는 방향(기수 기준 각도)과 도는 방향. 이웃한 로터끼리 반대로 돈다
  const radius = kind === 'hexa' ? 0.62 : arm * Math.SQRT2;
  const layout: Array<{ deg: number; sampler: number }> = kind === 'plane' ? []
    : kind === 'hexa' ? [30, 90, 150, 210, 270, 330].map((deg, i) => ({ deg, sampler: i % 2 }))
      : [{ deg: 45, sampler: 0 }, { deg: 315, sampler: 1 }, { deg: 135, sampler: 1 }, { deg: 225, sampler: 0 }];
  const spots = layout.map((l) => {
    const a = (l.deg * Math.PI) / 180;
    return { ...l, dx: Math.sin(a), dz: Math.cos(a) };
  });
  for (const s of spots) {
    body.box([(s.dx * radius) / 2, 0.005, (s.dz * radius) / 2], [0.045, 0.035, radius], s.deg, s.dz > 0 ? front : carbon);
    body.cylinder([s.dx * radius, 0.035, s.dz * radius], 0.045, 0.085, carbon, 14); // 모터
    body.box([s.dx * radius, -0.085, s.dz * radius], [0.022, 0.15, 0.022], 0, carbon); // 다리
  }
  if (kind === 'vtol' || kind === 'plane') {
    body.box([0, 0.065, -0.02], [2.0, 0.03, 0.26], 0, shell); // 주 날개
    body.box([0.95, 0.07, -0.02], [0.1, 0.035, 0.27], 0, front); // 날개 끝 표시
    body.box([-0.95, 0.07, -0.02], [0.1, 0.035, 0.27], 0, front);
    body.box([0, 0.02, -0.5], [0.06, 0.05, 0.7], 0, carbon); // 꼬리 붐
    body.box([0, 0.04, -0.82], [0.62, 0.025, 0.15], 0, shell); // 수평 꼬리날개
    body.box([0, 0.14, -0.82], [0.025, 0.22, 0.15], 0, shell); // 수직 꼬리날개
  }
  body.box([arm, -0.165, 0], [0.025, 0.02, 0.9], 0, carbon); // 착륙 스키드
  body.box([-arm, -0.165, 0], [0.025, 0.02, 0.9], 0, carbon);

  // ----- 프로펠러 (원점 중심, Y축으로 돈다) -----
  const propeller = (color: Rgb): MeshBuilder => {
    const m = new MeshBuilder();
    m.box([0, 0, 0], [0.58, 0.012, 0.055], 0, color);
    m.box([0.2, 0.002, 0], [0.16, 0.012, 0.07], 0, color); // 날 끝을 조금 넓게
    m.box([-0.2, 0.002, 0], [0.16, 0.012, 0.07], 0, color);
    m.cylinder([0, 0.004, 0], 0.03, 0.03, carbon, 10);
    return m;
  };

  const w = new GltfWriter();
  const meshes = [w.mesh(body, 0), w.mesh(propeller(front), 1), w.mesh(propeller(rear), 1)];

  // 한 바퀴를 네 구간으로 나눈 회전 키프레임 (Y축 회전 쿼터니언)
  const period = 0.3;
  const times = [0, 0.25, 0.5, 0.75, 1].map((t) => t * period);
  const spin = (direction: 1 | -1): number[] =>
    [0, 90, 180, 270, 360].flatMap((deg) => {
      const half = (deg * Math.PI) / 360;
      return [0, Math.sin(half) * direction, 0, Math.cos(half)];
    });
  const timeAccessor = w.floats(times, 'SCALAR', undefined, true);
  const cw = w.floats(spin(1), 'VEC4');
  const ccw = w.floats(spin(-1), 'VEC4');

  // 노드 0 = 뿌리, 1 = 몸체, 2~5 = 프로펠러 (앞왼, 앞오른, 뒤왼, 뒤오른). 대각선끼리 같은 방향으로 돈다
  const rotors = spots.map((s) => ({ x: s.dx * radius, z: s.dz * radius, mesh: s.dz > 0 ? 1 : 2, sampler: s.sampler }));
  const buffer = w.bufferUri();
  const gltf = {
    asset: { version: '2.0', generator: 'gcs-twin' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      { children: [1, ...rotors.map((_, i) => i + 2)] },
      { mesh: 0 },
      ...rotors.map((r) => ({ mesh: r.mesh, translation: [r.x, 0.085, r.z] })),
    ],
    meshes,
    materials: [
      { pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0.15, roughnessFactor: 0.55 } },
      { pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 0.4 }, doubleSided: true },
    ],
    animations: !rotors.length ? undefined : [{
      name: 'spin',
      samplers: [
        { input: timeAccessor, output: cw, interpolation: 'LINEAR' },
        { input: timeAccessor, output: ccw, interpolation: 'LINEAR' },
      ],
      channels: rotors.map((r, i) => ({ sampler: r.sampler, target: { node: i + 2, path: 'rotation' } })),
    }],
    buffers: [buffer],
    bufferViews: w.bufferViews,
    accessors: w.accessors,
  };
  const uri = `data:model/gltf+json;base64,${toBase64(new TextEncoder().encode(JSON.stringify(gltf)))}`;
  cache.set(kind, uri);
  return uri;
}
