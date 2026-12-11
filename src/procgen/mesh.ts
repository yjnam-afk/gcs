/** 재질별로 면을 모으는 메시 조립기. 면마다 꼭짓점을 따로 둔다 (각진 건물이라 법선을 공유하지 않는다) */
import { triangulate } from './footprint';
import { MATERIAL_IDS, type MaterialId, type MeshGroup, type Vec2 } from './types';

export type Vec3 = [number, number, number];

interface Bucket {
  pos: number[];
  nrm: number[];
  uv: number[];
  idx: number[];
}

export class MeshBuilder {
  private readonly buckets = new Map<MaterialId, Bucket>();
  minZ = Infinity;
  maxZ = -Infinity;

  private bucket(material: MaterialId): Bucket {
    let b = this.buckets.get(material);
    if (!b) {
      b = { pos: [], nrm: [], uv: [], idx: [] };
      this.buckets.set(material, b);
    }
    return b;
  }

  /** 네모 면. a→b→c→d 가 바깥에서 볼 때 반시계. uv 를 주지 않으면 변 길이(m)로 매긴다 */
  quad(material: MaterialId, a: Vec3, b: Vec3, c: Vec3, d: Vec3, uv?: [number, number, number, number]): void {
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const uz = b[2] - a[2];
    const vx = d[0] - a[0];
    const vy = d[1] - a[1];
    const vz = d[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz);
    if (nl < 1e-9) return; // 넓이가 없는 면
    nx /= nl;
    ny /= nl;
    nz /= nl;
    const u0 = uv ? uv[0] : 0;
    const v0 = uv ? uv[1] : 0;
    const u1 = uv ? uv[2] : Math.hypot(ux, uy, uz);
    const v1 = uv ? uv[3] : Math.hypot(vx, vy, vz);
    const bk = this.bucket(material);
    const base = bk.pos.length / 3;
    bk.pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], d[0], d[1], d[2]);
    bk.nrm.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
    bk.uv.push(u0, v0, u1, v0, u1, v1, u0, v1);
    bk.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    const lo = Math.min(a[2], b[2], c[2], d[2]);
    const hi = Math.max(a[2], b[2], c[2], d[2]);
    if (lo < this.minZ) this.minZ = lo;
    if (hi > this.maxZ) this.maxZ = hi;
  }

  /**
   * 세로 벽면. 기준점 p 에서 dir 을 따라 ua~ub, 높이 za~zb.
   * out 은 면이 바라보는 쪽, off 는 그쪽으로 내민 거리(음수면 들어간다).
   */
  wall(material: MaterialId, p: Vec2, dir: Vec2, out: Vec2, ua: number, ub: number, za: number, zb: number, off = 0): void {
    if (ub - ua < 1e-4 || zb - za < 1e-4) return;
    const ox = p[0] + out[0] * off;
    const oy = p[1] + out[1] * off;
    const ax = ox + dir[0] * ua;
    const ay = oy + dir[1] * ua;
    const bx = ox + dir[0] * ub;
    const by = oy + dir[1] * ub;
    // dir × 위 = 바깥쪽이 되도록 out 과 dir 의 관계를 본다
    const facing = dir[1] * out[0] - dir[0] * out[1];
    if (facing >= 0) this.quad(material, [ax, ay, za], [bx, by, za], [bx, by, zb], [ax, ay, zb], [ua, za, ub, zb]);
    else this.quad(material, [bx, by, za], [ax, ay, za], [ax, ay, zb], [bx, by, zb], [ua, za, ub, zb]);
  }

  /**
   * 평면에서 기울어진 상자. p 에서 dir 로 ua~ub, out 으로 oa~ob, 높이 za~zb.
   * skip 에 적은 면은 만들지 않는다 (벽에 붙어 보이지 않는 면).
   */
  box(
    material: MaterialId,
    p: Vec2,
    dir: Vec2,
    out: Vec2,
    ua: number,
    ub: number,
    oa: number,
    ob: number,
    za: number,
    zb: number,
    skip: { back?: boolean; front?: boolean; left?: boolean; right?: boolean; top?: boolean; bottom?: boolean } = {},
  ): void {
    if (ub - ua < 1e-4 || ob - oa < 1e-4 || zb - za < 1e-4) return;
    const neg: Vec2 = [-out[0], -out[1]];
    const ndir: Vec2 = [-dir[0], -dir[1]];
    if (!skip.front) this.wall(material, p, dir, out, ua, ub, za, zb, ob);
    if (!skip.back) this.wall(material, [p[0] + out[0] * oa, p[1] + out[1] * oa], dir, neg, ua, ub, za, zb, 0);
    if (!skip.left) this.wall(material, [p[0] + dir[0] * ua, p[1] + dir[1] * ua], out, ndir, oa, ob, za, zb, 0);
    if (!skip.right) this.wall(material, [p[0] + dir[0] * ub, p[1] + dir[1] * ub], out, dir, oa, ob, za, zb, 0);
    const corner = (u: number, o: number, z: number): Vec3 => [p[0] + dir[0] * u + out[0] * o, p[1] + dir[1] * u + out[1] * o, z];
    // dir × out 이 위를 보는지에 따라 꼭짓점 순서를 맞춘다
    const up = dir[0] * out[1] - dir[1] * out[0] > 0;
    const ring = (z: number): [Vec3, Vec3, Vec3, Vec3] => [corner(ua, oa, z), corner(ub, oa, z), corner(ub, ob, z), corner(ua, ob, z)];
    if (!skip.top) {
      const [a, b, c, d] = ring(zb);
      if (up) this.quad(material, a, b, c, d);
      else this.quad(material, a, d, c, b);
    }
    if (!skip.bottom) {
      const [a, b, c, d] = ring(za);
      if (up) this.quad(material, a, d, c, b);
      else this.quad(material, a, b, c, d);
    }
  }

  /** 수평 다각형 면 (반시계 방향 외곽선). up 이 false 면 아래를 본다 */
  polygon(material: MaterialId, poly: readonly Vec2[], z: number, up: boolean): void {
    const tris = triangulate(poly);
    const bk = this.bucket(material);
    const base = bk.pos.length / 3;
    for (const [x, y] of poly) {
      bk.pos.push(x, y, z);
      bk.nrm.push(0, 0, up ? 1 : -1);
      bk.uv.push(x, y);
    }
    for (let i = 0; i < tris.length; i += 3) {
      if (up) bk.idx.push(base + tris[i], base + tris[i + 1], base + tris[i + 2]);
      else bk.idx.push(base + tris[i], base + tris[i + 2], base + tris[i + 1]);
    }
    if (z < this.minZ) this.minZ = z;
    if (z > this.maxZ) this.maxZ = z;
  }

  build(): { positions: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint32Array; groups: MeshGroup[] } {
    let vertexCount = 0;
    let indexCount = 0;
    for (const b of this.buckets.values()) {
      vertexCount += b.pos.length / 3;
      indexCount += b.idx.length;
    }
    const positions = new Float32Array(vertexCount * 3);
    const normals = new Float32Array(vertexCount * 3);
    const uvs = new Float32Array(vertexCount * 2);
    const indices = new Uint32Array(indexCount);
    const groups: MeshGroup[] = [];
    let v = 0;
    let i = 0;
    for (const material of MATERIAL_IDS) {
      const b = this.buckets.get(material);
      if (!b || b.idx.length === 0) continue;
      positions.set(b.pos, v * 3);
      normals.set(b.nrm, v * 3);
      uvs.set(b.uv, v * 2);
      for (let k = 0; k < b.idx.length; k += 1) indices[i + k] = b.idx[k] + v;
      groups.push({ material, start: i, count: b.idx.length });
      v += b.pos.length / 3;
      i += b.idx.length;
    }
    return { positions, normals, uvs, indices, groups };
  }
}
