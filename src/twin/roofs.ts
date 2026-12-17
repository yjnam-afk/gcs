/**
 * 실사 건물 모형(브이월드 3차원 입체모형)에서 윗면 높이표를 만든다.
 * 모형은 거친 것부터 고운 것까지 다섯 단계인데, 2단계부터는 모양이 가장 고운 것과 같고 사진만 다르다
 * (문래동 두 곳에서 재 봄: 3 m 넘게 낮은 눈 0개. 0·1단계에는 작은 집이 빠져 있다) → 2단계를 쓴다.
 */
import draco3d from 'draco3d';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { ROOF_CELL_DEG, ROOF_N, ROOF_NONE, stampRoofs } from '../core/roofGrid';
import { saveLater } from './cacheFile';
import { cityList, cityTile, type Tile } from './cityArea';

const DIR = join(process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data', 'cache', 'roofs1');
const RAD = Math.PI / 180;
/** 이 단계부터 모양이 온전하다 */
const SHAPE_LOD = 2;

interface Solid { points: Float64Array; tris: Uint32Array }
type Draco = Awaited<ReturnType<typeof draco3d.createDecoderModule>>;
let module: Promise<Draco> | null = null;

const A = 6378137, E2 = 6.69437999014e-3;
/** 지구 중심 좌표 → 경위도·타원체 높이 */
function geodetic(x: number, y: number, z: number, out: Float64Array, at: number): void {
  const p = Math.hypot(x, y);
  let lat = Math.atan2(z, p * (1 - E2));
  let n = A;
  for (let i = 0; i < 3; i += 1) {
    n = A / Math.sqrt(1 - E2 * Math.sin(lat) ** 2);
    lat = Math.atan2(z + E2 * n * Math.sin(lat), p);
  }
  n = A / Math.sqrt(1 - E2 * Math.sin(lat) ** 2);
  out[at] = Math.atan2(y, x) / RAD;
  out[at + 1] = lat / RAD;
  out[at + 2] = p / Math.cos(lat) - n;
}
const multiply = (a: number[], b: number[]): number[] => {
  const r = new Array<number>(16).fill(0);
  for (let i = 0; i < 4; i += 1) for (let k = 0; k < 4; k += 1) for (let q = 0; q < 4; q += 1) r[k * 4 + i] += a[q * 4 + i] * b[k * 4 + q];
  return r;
};
const ONE = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** glTF 는 위가 y, 3D 타일은 위가 z */
const Y_UP = [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1];

interface Gltf {
  scene?: number; scenes?: Array<{ nodes?: number[] }>;
  nodes: Array<{ matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[]; mesh?: number; children?: number[] }>;
  meshes: Array<{ primitives: Array<{ mode?: number; indices?: number; attributes: Record<string, number>; extensions?: { KHR_draco_mesh_compression?: { bufferView: number; attributes: Record<string, number> } } }> }>;
  accessors: Array<{ bufferView?: number; byteOffset?: number; componentType: number; count: number }>;
  bufferViews: Array<{ byteOffset?: number; byteLength: number; byteStride?: number }>;
}

export function solidsOf(body: Buffer, draco: Draco): Solid[] {
  if (body.toString('latin1', 0, 4) !== 'b3dm') throw new Error('건물 조각의 형식이 다름');
  const ft = body.readUInt32LE(12);
  const glb = 28 + ft + body.readUInt32LE(16) + body.readUInt32LE(20) + body.readUInt32LE(24);
  const centre = (JSON.parse(body.toString('utf8', 28, 28 + ft)) as { RTC_CENTER?: number[] }).RTC_CENTER ?? [0, 0, 0];
  const jsonLen = body.readUInt32LE(glb + 12);
  const gltf = JSON.parse(body.toString('utf8', glb + 20, glb + 20 + jsonLen)) as Gltf;
  const bin = body.subarray(glb + 20 + jsonLen + 8);
  const out: Solid[] = [];
  const place = (m: number[], n: number, get: (i: number) => [number, number, number]): Float64Array => {
    const points = new Float64Array(n * 3);
    for (let i = 0; i < n; i += 1) {
      const [x, y, z] = get(i);
      geodetic(m[0] * x + m[4] * y + m[8] * z + m[12] + centre[0], m[1] * x + m[5] * y + m[9] * z + m[13] + centre[1], m[2] * x + m[6] * y + m[10] * z + m[14] + centre[2], points, i * 3);
    }
    return points;
  };
  const visit = (index: number, parent: number[]): void => {
    const node = gltf.nodes[index];
    if (node.translation || node.rotation || node.scale) throw new Error('건물 조각의 놓임새를 읽지 못함');
    const m = multiply(parent, node.matrix ?? ONE);
    for (const p of node.mesh === undefined ? [] : gltf.meshes[node.mesh].primitives) {
      if ((p.mode ?? 4) !== 4) continue;
      const packed = p.extensions?.KHR_draco_mesh_compression;
      if (packed) {
        const view = gltf.bufferViews[packed.bufferView];
        const data = bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
        const decoder = new draco.Decoder(), buffer = new draco.DecoderBuffer(), mesh = new draco.Mesh(), xyz = new draco.DracoFloat32Array(), face = new draco.DracoInt32Array();
        try {
          buffer.Init(new Int8Array(data), data.length);
          const status = decoder.DecodeBufferToMesh(buffer, mesh);
          if (!status.ok()) throw new Error('건물 도형을 풀지 못함');
          decoder.GetAttributeFloatForAllPoints(mesh, decoder.GetAttributeByUniqueId(mesh, packed.attributes.POSITION), xyz);
          const points = place(m, mesh.num_points(), (i) => [xyz.GetValue(i * 3), xyz.GetValue(i * 3 + 1), xyz.GetValue(i * 3 + 2)]);
          const tris = new Uint32Array(mesh.num_faces() * 3);
          for (let i = 0; i < mesh.num_faces(); i += 1) {
            decoder.GetFaceFromMesh(mesh, i, face);
            for (let k = 0; k < 3; k += 1) tris[i * 3 + k] = face.GetValue(k);
          }
          out.push({ points, tris });
        } finally {
          for (const o of [face, xyz, mesh, buffer, decoder]) draco.destroy(o);
        }
        continue;
      }
      const acc = gltf.accessors[p.attributes.POSITION];
      const view = gltf.bufferViews[acc.bufferView ?? 0];
      const start = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0), stride = view.byteStride ?? 12;
      const points = place(m, acc.count, (i) => { const o = start + i * stride; return [bin.readFloatLE(o), bin.readFloatLE(o + 4), bin.readFloatLE(o + 8)]; });
      const ix = p.indices === undefined ? null : gltf.accessors[p.indices];
      const from = ix ? (gltf.bufferViews[ix.bufferView ?? 0].byteOffset ?? 0) + (ix.byteOffset ?? 0) : 0;
      const tris = Uint32Array.from({ length: ix?.count ?? acc.count }, (_, i) => (!ix ? i : ix.componentType === 5125 ? bin.readUInt32LE(from + i * 4) : ix.componentType === 5123 ? bin.readUInt16LE(from + i * 2) : bin.readUInt8(from + i)));
      out.push({ points, tris });
    }
    for (const k of node.children ?? []) visit(k, m);
  };
  for (const n of gltf.scenes?.[gltf.scene ?? 0]?.nodes ?? [0]) visit(n, Y_UP);
  return out;
}

/** 이 네모를 덮는, 모양이 온전한 조각들의 주소. 목록을 하나라도 못 읽으면 null */
async function tilesOver(west: number, south: number, east: number, north: number): Promise<string[] | null> {
  const found: string[] = [];
  let complete = true;
  const walk = async (t: Tile, base: string, depth: number): Promise<void> => {
    const r = t.boundingVolume?.region;
    if (r && (r[0] / RAD > east || r[2] / RAD < west || r[1] / RAD > north || r[3] / RAD < south)) return;
    if (t.transform) complete = false; // 이 자료에는 없다. 생기면 자리를 잘못 읽게 되므로 모르는 것으로 둔다
    const uri = t.content?.uri ?? t.content?.url;
    const kids = t.children ?? [];
    if (uri?.endsWith('.json')) {
      const rel = base + uri;
      const doc = depth < 16 ? await cityList(rel) : null;
      if (!doc) { complete = false; return; }
      await walk(doc.root, rel.slice(0, rel.lastIndexOf('/') + 1), depth + 1);
    } else if (uri && (!kids.length || Number(/(?:^|\/)B_(\d+)_/.exec(uri)?.[1] ?? -1) >= SHAPE_LOD)) {
      found.push(base + uri);
      return;
    } else if (uri && t.refine === 'ADD') found.push(base + uri);
    for (const k of kids) await walk(k, base, depth);
  };
  const root = await cityList('LoDALL.json');
  if (!root) return null;
  await walk(root.root, '', 0);
  return complete ? found : null;
}

/** 옆 칸도 같은 조각을 쓴다: 방금 푼 것을 조금 들고 있는다 */
const opened = new Map<string, Promise<Solid[]>>();
function open(rel: string): Promise<Solid[]> {
  let job = opened.get(rel);
  if (!job) {
    job = (async () => {
      const body = await cityTile(rel);
      module ??= draco3d.createDecoderModule({});
      return solidsOf(body, await module);
    })();
    job.catch(() => opened.delete(rel));
    opened.set(rel, job);
    if (opened.size > 40) opened.delete(opened.keys().next().value as string);
  }
  return job;
}

const making = new Map<string, Promise<Buffer | null>>();
/** 높이표 한 칸 (gzip). 원본을 다 받지 못했으면 null: 낮게 적힌 표를 주느니 모른다고 한다 */
export function roofTile(cx: number, cy: number): Promise<Buffer | null> {
  const key = `${cx}_${cy}`;
  let job = making.get(key);
  if (!job) {
    job = (async () => {
      const file = join(DIR, `${key}.bin.gz`);
      const had = await readFile(file).catch(() => null);
      if (had?.length) return had;
      const list = await tilesOver(cx * ROOF_CELL_DEG, cy * ROOF_CELL_DEG, (cx + 1) * ROOF_CELL_DEG, (cy + 1) * ROOF_CELL_DEG);
      if (!list) return null;
      const grid = new Int16Array(ROOF_N * ROOF_N).fill(ROOF_NONE);
      for (const solids of await Promise.all(list.map(open))) for (const s of solids) stampRoofs(grid, cx, cy, s.points, s.tris);
      const body = gzipSync(Buffer.from(grid.buffer));
      await mkdir(DIR, { recursive: true });
      saveLater(file, body);
      return body;
    })().catch((err: unknown) => {
      console.warn(`[twin] 건물 높이표 실패 ${key}:`, err instanceof Error ? err.message : err);
      return null;
    }).finally(() => making.delete(key));
    making.set(key, job);
  }
  return job;
}
/** 압축을 푼 높이표 (시험용) */
export const roofGrid = async (cx: number, cy: number): Promise<Int16Array | null> => {
  const b = await roofTile(cx, cy);
  if (!b) return null;
  const raw = gunzipSync(b);
  return new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
};
