/**
 * 디지털 트윈 3D Tiles: 사내 DEM·건물 자료 → 3D Tiles 1.1 (glTF 내용).
 * Unreal(Cesium for Unreal)·Unity·웹 Cesium 이 모두 같은 주소에서 읽는다.
 *
 * 좌표: 타일마다 원점(동·북·위)을 두고 transform 으로 지구에 붙인다.
 * glTF 는 y 가 위라서 (동, 북, 위) → (x = 동, y = 위, z = −북) 으로 바꿔 담는다.
 */
import { CELL_DEG, fetchCell, buildingHeightM } from '../core/buildings';
import { triangulate } from '../procgen/footprint';
import type { Vec2 } from '../procgen/types';
import { DEM_MAX_ZOOM, demTileStrict, heightAt, heightsAt } from './dem';
import { aerialTile, type AerialImage } from './aerial';
import { groundTile } from './ground';
import { covered, vworldBoxes } from './vworldCoverage';
import { BAY_M, FLOOR_M, facadePng } from './facade';
import type { BuildingUse } from '../core/buildings';

/** 바닥 그림: 사내 토지피복·도로·하천 경계에 표준 재질을 칠한 타일 (항공사진 안 씀). 줌 15 미만은 단색 */
async function groundImage(z: number, x: number, y: number): Promise<AerialImage | null> {
  if (z < 13) return null;
  // 실패는 그대로 던진다 (바닥 없는 회색 타일을 캐시에 남기지 않는다)
  const t = await groundTile(z, x, y);
  if ('png' in t && t.incomplete) throw new Error('도로 중심선 자료를 받지 못함');
  return 'png' in t ? { type: 'image/png', body: t.png } : null;
}
const GROUND_MAX_ZOOM = 19;
import { enuToEcefMatrix, makeEnuProjector, tileBounds, toRad } from './geo';
import { sampleTile, tilePosition } from '../core/terrarium';

export interface Area {
  lonDeg: number;
  latDeg: number;
  /** 반경 (m) */
  radiusM: number;
}

const TERRAIN_MIN_ZOOM = 11;
const GRID = 33;

/** (동, 북, 위) → glTF y-up */
function toYUp(src: Float32Array): Float32Array {
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i += 3) {
    out[i] = src[i];
    out[i + 1] = src[i + 2];
    out[i + 2] = -src[i + 1];
  }
  return out;
}

const pad4 = (n: number): number => (n + 3) & ~3;

interface Prim {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  image: AerialImage | null;
  /** 텍스처 반복 (외벽) */
  repeat?: boolean;
}

/** 여러 조각 → GLB. 조각마다 실제 항공사진을 텍스처로 담는다 (사진 없는 조각은 회색) */
function texturedGlb(prims: Prim[], plainColor: [number, number, number] = [0.3, 0.3, 0.29]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const bufferViews: object[] = [];
  const accessors: object[] = [];
  const images: object[] = [];
  const textures: object[] = [];
  const materials: object[] = [{ name: 'plain', pbrMetallicRoughness: { baseColorFactor: [...plainColor, 1], metallicFactor: 0, roughnessFactor: 0.9 } }];
  let offset = 0;
  const addView = (bytes: Uint8Array, target?: number): number => {
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.byteLength, ...(target ? { target } : {}) });
    chunks.push(bytes);
    const padded = pad4(bytes.byteLength);
    if (padded > bytes.byteLength) chunks.push(new Uint8Array(padded - bytes.byteLength));
    offset += padded;
    return bufferViews.length - 1;
  };
  const u8 = (a: Float32Array | Uint32Array): Uint8Array => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const primitives = prims.map((p) => {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < p.positions.length; i += 3) for (let k = 0; k < 3; k += 1) {
      min[k] = Math.min(min[k], p.positions[i + k]);
      max[k] = Math.max(max[k], p.positions[i + k]);
    }
    const count = p.positions.length / 3;
    const acc = (view: number, type: string, componentType: number, n: number, extra: object = {}): number => {
      accessors.push({ bufferView: view, componentType, count: n, type, ...extra });
      return accessors.length - 1;
    };
    const POSITION = acc(addView(u8(p.positions), 34962), 'VEC3', 5126, count, { min, max });
    const NORMAL = acc(addView(u8(p.normals), 34962), 'VEC3', 5126, count);
    const TEXCOORD_0 = acc(addView(u8(p.uvs), 34962), 'VEC2', 5126, count);
    const indices = acc(addView(u8(p.indices), 34963), 'SCALAR', 5125, p.indices.length);
    let material = 0;
    if (p.image) {
      images.push({ bufferView: addView(p.image.body), mimeType: p.image.type === 'image/png' ? 'image/png' : 'image/jpeg' });
      textures.push({ source: images.length - 1, sampler: p.repeat ? 1 : 0 });
      materials.push({ name: 'aerial', pbrMetallicRoughness: { baseColorTexture: { index: textures.length - 1 }, metallicFactor: 0, roughnessFactor: 1 } });
      material = materials.length - 1;
    }
    return { attributes: { POSITION, NORMAL, TEXCOORD_0 }, indices, material, mode: 4 };
  });
  const json = {
    asset: { version: '2.0', generator: 'gcs-twin terrain (aerial)' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives }],
    materials,
    ...(images.length ? { images, textures, samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }, { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }] } : {}),
    buffers: [{ byteLength: offset }],
    bufferViews,
    accessors,
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = pad4(jsonBytes.length);
  const total = 28 + jsonLength + offset;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.fill(0x20, 20, 20 + jsonLength);
  out.set(jsonBytes, 20);
  view.setUint32(20 + jsonLength, offset, true);
  view.setUint32(24 + jsonLength, 0x004e4942, true);
  let at = 28 + jsonLength;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

// ---------------------------------------------------------------- 지형

function tileSizeM(z: number, latDeg: number): number {
  return (40_075_016 * Math.cos(toRad(latDeg))) / 2 ** z;
}

/** 이 타일이 영역과 겹치는지 */
function overlaps(z: number, x: number, y: number, area: Area): boolean {
  const b = tileBounds(z, x, y);
  const dLon = area.radiusM / (111_320 * Math.cos(toRad(area.latDeg)));
  const dLat = area.radiusM / 110_540;
  return b.east >= area.lonDeg - dLon && b.west <= area.lonDeg + dLon && b.north >= area.latDeg - dLat && b.south <= area.latDeg + dLat;
}

interface TileNode {
  transform?: number[];
  boundingVolume: { region: number[] };
  geometricError: number;
  refine?: 'REPLACE';
  content?: { uri: string };
  children?: TileNode[];
}

/** 강체 변환(회전+이동, 열 우선 4×4)의 역행렬 */
function invertRigid(m: number[]): number[] {
  const r = [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
  const t = [m[12], m[13], m[14]];
  // 역 = [Rᵀ, −Rᵀt]
  const it = [-(r[0] * t[0] + r[1] * t[1] + r[2] * t[2]), -(r[3] * t[0] + r[4] * t[1] + r[5] * t[2]), -(r[6] * t[0] + r[7] * t[1] + r[8] * t[2])];
  return [r[0], r[3], r[6], 0, r[1], r[4], r[7], 0, r[2], r[5], r[8], 0, ...it, 1];
}

function multiply(a: number[], b: number[]): number[] {
  const out = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c += 1) for (let r = 0; r < 4; r += 1) {
    let s = 0;
    for (let k = 0; k < 4; k += 1) s += a[k * 4 + r] * b[c * 4 + k];
    out[c * 4 + r] = s;
  }
  return out;
}

/** 지형 타일 원점 (타일 가운데, 해발 0 m) → ECEF */
export function terrainTileTransform(z: number, x: number, y: number): number[] {
  const b = tileBounds(z, x, y);
  return enuToEcefMatrix((b.west + b.east) / 2, (b.south + b.north) / 2, 0);
}

/** 지형 타일셋: 영역을 덮는 웹 메르카토르 타일 4분 나무 (11 ~ DEM 최대 단계) */
/**
 * 단계별로 현장 반경의 몇 배까지 타일을 두는가. 현장 밖은 멀수록 거칠게 깐다 (먼 산의 굴곡이 살도록 20 km 까지).
 *   줌 12 이하: 전부 · 13: 5배 · 14: 2.5배 · 15: 1.5배 · 16 이상: 현장 안
 */
const reachOf = (z: number): number => (z <= 12 ? Infinity : z === 13 ? 5 : z === 14 ? 2.5 : z === 15 ? 1.5 : 1);
const within = (z: number, x: number, y: number, area: Area, k: number): boolean => k === Infinity || overlaps(z, x, y, { ...area, radiusM: area.radiusM * k });

export function terrainTileset(area: Area, maxZoom = DEM_MAX_ZOOM, style: 'material' | 'aerial' = 'material'): object {
  // 3D Tiles 의 transform 은 부모에 곱해진다 → 자식에는 "부모 기준" 변환을 적는다
  const node = (z: number, x: number, y: number, parentWorld: number[] | null): TileNode => {
    const world = terrainTileTransform(z, x, y);
    const transform = parentWorld ? multiply(invertRigid(parentWorld), world) : world;
    const b = tileBounds(z, x, y);
    const size = tileSizeM(z, area.latDeg);
    const children: TileNode[] = [];
    if (z < maxZoom) {
      for (const [cx, cy] of [[x * 2, y * 2], [x * 2 + 1, y * 2], [x * 2, y * 2 + 1], [x * 2 + 1, y * 2 + 1]]) {
        if (within(z + 1, cx, cy, area, reachOf(z + 1))) children.push(node(z + 1, cx, cy, world));
      }
    }
    return {
      transform,
      // 높이 범위는 넉넉히 (한국 지형: −50 ~ 2000 m). region 은 transform 과 무관한 절대 좌표다
      boundingVolume: { region: [toRad(b.west), toRad(b.south), toRad(b.east), toRad(b.north), -60, 2000] },
      geometricError: z >= maxZoom ? 0 : (size / (GRID - 1)) * 2,
      // 현장 밖과 넓은 타일(줌 12 이하)은 실제 항공사진을 입힌다 (사내 토지피복을 그만큼 넓게 받으면 서버에 무리가 간다)
      refine: 'REPLACE',
      // 주소는 tileset.json 이 있는 폴더(/twin/terrain/) 기준
      content: { uri: `${z}/${x}/${y}.glb?v=mat9${style === 'aerial' ? '&style=aerial' : z <= 12 || !overlaps(z, x, y, area) ? '&style=far' : ''}` },
      ...(children.length ? { children } : {}),
    };
  };
  const p = tilePosition(area.lonDeg, area.latDeg, TERRAIN_MIN_ZOOM);
  // 영역이 타일 경계에 걸치면 이웃 타일도 넣는다
  const roots: TileNode[] = [];
  for (let dx = -1; dx <= 1; dx += 1) for (let dy = -1; dy <= 1; dy += 1) {
    const x = Math.floor(p.x) + dx;
    const y = Math.floor(p.y) + dy;
    if (within(TERRAIN_MIN_ZOOM, x, y, area, 5)) roots.push(node(TERRAIN_MIN_ZOOM, x, y, null));
  }
  return {
    asset: { version: '1.1' },
    geometricError: 20_000,
    root: {
      boundingVolume: { region: [toRad(area.lonDeg - 1), toRad(area.latDeg - 1), toRad(area.lonDeg + 1), toRad(area.latDeg + 1), -60, 2000] },
      geometricError: 20_000,
      refine: 'REPLACE',
      children: roots,
    },
  };
}

/**
 * 지형 타일 한 장: DEM 을 33×33 격자로 읽어 메시로 (가장자리에 치마를 달아 이웃 단계와의 틈을 가린다).
 * complete = 바닥 사진이 빠짐없이 들어갔다. 빠진 것은 보여 주기만 하고 캐시에 남기지 않는다
 */
export async function terrainTileGlb(z: number, x: number, y: number, style: 'material' | 'aerial' | 'far' = 'material'): Promise<{ glb: Uint8Array; complete: boolean }> {
  const b = tileBounds(z, x, y);
  const lon0 = (b.west + b.east) / 2;
  const lat0 = (b.south + b.north) / 2;
  const project = makeEnuProjector(lon0, lat0, 0);
  // DEM: 같은 단계(없으면 더 거친 단계)의 타일 한 장에서 읽는다
  const demZ = Math.min(z, DEM_MAX_ZOOM);
  const heights: number[] = [];
  // 못 받았으면 던진다: 높이 0 짜리 가짜 땅을 만들어 캐시에 남기지 않는다
  const tile = await demTileStrict(demZ, x >> (z - demZ), y >> (z - demZ));
  const n = 2 ** z;
  for (let j = 0; j < GRID; j += 1) {
    for (let i = 0; i < GRID; i += 1) {
      const lon = b.west + ((b.east - b.west) * i) / (GRID - 1);
      // 메르카토르에서 고르게 나눈다 (DEM 픽셀과 맞는다)
      const ty = y + j / (GRID - 1);
      const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))) / (Math.PI / 180);
      if (tile) {
        const p = tilePosition(lon, lat, demZ);
        heights.push(sampleTile(tile.heights, tile.size, Math.min(1, p.x - (x >> (z - demZ))), Math.min(1, p.y - (y >> (z - demZ)))));
      } else heights.push(await heightAt(lon, lat, demZ));
    }
  }
  const skirt = Math.max(5, tileSizeM(z, lat0) / 100);
  const pos: number[] = [];
  const uv: number[] = [];
  const latOf = (j: number): number => Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + j / (GRID - 1))) / n))) / (Math.PI / 180);
  for (let j = 0; j < GRID; j += 1) for (let i = 0; i < GRID; i += 1) {
    pos.push(...project(b.west + ((b.east - b.west) * i) / (GRID - 1), latOf(j), heights[j * GRID + i]));
    uv.push(i / (GRID - 1), j / (GRID - 1));
  }
  const idx: number[] = [];
  for (let j = 0; j < GRID - 1; j += 1) for (let i = 0; i < GRID - 1; i += 1) {
    const a = j * GRID + i;
    // 위에서 볼 때 반시계 (j 는 남쪽으로 증가)
    idx.push(a, a + GRID, a + 1, a + 1, a + GRID, a + GRID + 1);
  }
  // 치마: 가장자리 꼭짓점을 아래로 내린 복사본과 잇는다
  const edge: number[] = [];
  for (let i = 0; i < GRID; i += 1) edge.push(i);
  for (let j = 1; j < GRID; j += 1) edge.push(j * GRID + GRID - 1);
  for (let i = GRID - 2; i >= 0; i -= 1) edge.push((GRID - 1) * GRID + i);
  for (let j = GRID - 2; j > 0; j -= 1) edge.push(j * GRID);
  const skirtStart = pos.length / 3;
  edge.forEach((v, k) => {
    const lon = b.west + ((b.east - b.west) * (v % GRID)) / (GRID - 1);
    pos.push(...project(lon, latOf(Math.floor(v / GRID)), heights[v] - skirt));
    uv.push(uv[v * 2], uv[v * 2 + 1]);
    const next = edge[(k + 1) % edge.length];
    const s0 = skirtStart + k;
    const s1 = skirtStart + ((k + 1) % edge.length);
    idx.push(v, s0, next, next, s0, s1);
  });
  const positions = new Float32Array(pos);
  // 법선: 격자 이웃 차이로
  const normals = new Float32Array(positions.length);
  for (let t = 0; t < idx.length; t += 3) {
    const [a, b2, c] = [idx[t], idx[t + 1], idx[t + 2]];
    const ux = positions[b2 * 3] - positions[a * 3], uy = positions[b2 * 3 + 1] - positions[a * 3 + 1], uz = positions[b2 * 3 + 2] - positions[a * 3 + 2];
    const vx = positions[c * 3] - positions[a * 3], vy = positions[c * 3 + 1] - positions[a * 3 + 1], vz = positions[c * 3 + 2] - positions[a * 3 + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (const v of [a, b2, c]) {
      normals[v * 3] += nx;
      normals[v * 3 + 1] += ny;
      normals[v * 3 + 2] += nz;
    }
  }
  for (let v = 0; v < normals.length; v += 3) {
    let l = Math.hypot(normals[v], normals[v + 1], normals[v + 2]) || 1;
    if (normals[v + 2] < 0) l = -l; // 위를 보게
    normals[v] /= l;
    normals[v + 1] /= l;
    normals[v + 2] /= l;
  }
  // 바닥 = 실제 항공사진. 타일을 2^k × 2^k 조각으로 나눠 조각마다 더 깊은 줌의 사진 한 장을 붙인다
  // 항공사진은 받기만 하면 되므로 더 잘게 (줌 16 → 줌 19 사진, 약 0.3 m)
  const k = Math.max(0, Math.min(style === 'aerial' ? (z >= 16 ? 3 : 2) : style === 'far' ? 2 : 1, GROUND_MAX_ZOOM - z)); // 타일당 바닥 그림 4장 (줌 16 → 약 1.2 m, 재질 무늬는 반복이라 가까이서도 선명)
  const parts = 2 ** k;
  const c = (GRID - 1) / parts;
  const yUpPos = toYUp(positions);
  const yUpNrm = toYUp(normals);
  const prims = await Promise.all(
    Array.from({ length: parts * parts }, async (_, s): Promise<Prim> => {
      const si = s % parts;
      const sj = Math.floor(s / parts);
      const n1 = c + 1;
      const p = new Float32Array(n1 * n1 * 3);
      const nr = new Float32Array(n1 * n1 * 3);
      const t = new Float32Array(n1 * n1 * 2);
      for (let j = 0; j <= c; j += 1) for (let i = 0; i <= c; i += 1) {
        const v = (sj * c + j) * GRID + si * c + i;
        const o = j * n1 + i;
        p.set(yUpPos.subarray(v * 3, v * 3 + 3), o * 3);
        nr.set(yUpNrm.subarray(v * 3, v * 3 + 3), o * 3);
        t[o * 2] = i / c;
        t[o * 2 + 1] = j / c;
      }
      const ix: number[] = [];
      for (let j = 0; j < c; j += 1) for (let i = 0; i < c; i += 1) {
        const a = j * n1 + i;
        ix.push(a, a + n1, a + 1, a + 1, a + n1, a + n1 + 1);
      }
      const image = style !== 'material' ? await aerialTile(z + k, x * parts + si, y * parts + sj) : await groundImage(z + k, x * parts + si, y * parts + sj);
      return { positions: p, normals: nr, uvs: t, indices: new Uint32Array(ix), image };
    }),
  );
  const complete = prims.every((p) => p.image !== null) || style === 'material';
  // 치마 (틈 가리개): 사진 없이 회색
  const mainTris = (GRID - 1) * (GRID - 1) * 6;
  prims.push({ positions: yUpPos, normals: yUpNrm, uvs: new Float32Array(uv), indices: new Uint32Array(idx.slice(mainTris)), image: null });
  return { glb: texturedGlb(prims), complete };
}

// ---------------------------------------------------------------- 건물

/** 건물 타일셋: 영역 안 건물 칸마다 타일 하나 */
export function buildingsTileset(area: Area): object {
  const dLon = area.radiusM / (111_320 * Math.cos(toRad(area.latDeg)));
  const dLat = area.radiusM / 110_540;
  const children: TileNode[] = [];
  for (let cx = Math.floor((area.lonDeg - dLon) / CELL_DEG); cx * CELL_DEG <= area.lonDeg + dLon; cx += 1) {
    for (let cy = Math.floor((area.latDeg - dLat) / CELL_DEG); cy * CELL_DEG <= area.latDeg + dLat; cy += 1) {
      children.push({
        transform: enuToEcefMatrix((cx + 0.5) * CELL_DEG, (cy + 0.5) * CELL_DEG, 0),
        boundingVolume: { region: [toRad(cx * CELL_DEG - 0.0005), toRad(cy * CELL_DEG - 0.0005), toRad((cx + 1) * CELL_DEG + 0.0005), toRad((cy + 1) * CELL_DEG + 0.0005), -60, 900] },
        // 칸 크기(약 400 m) 정도 떨어지면 내린다
        geometricError: 0,
        content: { uri: `/twin/buildings/${cx}/${cy}.glb?v=fill3` },
      });
    }
  }
  return {
    asset: { version: '1.1' },
    geometricError: 600,
    root: {
      boundingVolume: { region: [toRad(area.lonDeg - dLon - 0.01), toRad(area.latDeg - dLat - 0.01), toRad(area.lonDeg + dLon + 0.01), toRad(area.latDeg + dLat + 0.01), -60, 900] },
      geometricError: 600,
      refine: 'ADD',
      children,
    },
  };
}

/** 건물 칸 하나 → GLB (정밀 생성기 · 꼭짓점 색). 원점은 칸 가운데 해발 0 m */
export async function buildingCellGlb(cx: number, cy: number, baseUrl: string): Promise<{ glb: Uint8Array; count: number } | null> {
  const list = await fetchCell(cx, cy, baseUrl);
  const originLon = (cx + 0.5) * CELL_DEG;
  const originLat = (cy + 0.5) * CELL_DEG;
  if (!list.length) return null;
  const kx = 111_320 * Math.cos(toRad(originLat));
  // 브이월드 실사 건물이 이미 있는 자리는 건너뛴다 (빈 곳만 사내 자료로 채움)
  const taken = await vworldBoxes([cx * CELL_DEG, cy * CELL_DEG, (cx + 1) * CELL_DEG, (cy + 1) * CELL_DEG]);
  const free = list.filter((fp) => {
    let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
    for (const [x, y] of fp.ring) { w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y); }
    const lon = (x: number): number => fp.lonDeg + x / kx, lat = (y: number): number => fp.latDeg + y / 110_540;
    return !covered(taken, fp.lonDeg, fp.latDeg, [lon(w), lat(s), lon(e), lat(n)]);
  });
  const ordered = [...free].sort((a, b) => buildingHeightM(b) - buildingHeightM(a));
  // 실제 형상만: 사내 building_3d 외곽선을 실제 높이로 세운다. 외벽 무늬·색은 지어내지 않는다 (단색)
  const walls = new Map<BuildingUse, { pos: number[]; nrm: number[]; uv: number[]; ix: number[] }>();
  const roofPos: number[] = [];
  const roofIx: number[] = [];
  let count = 0;
  for (const fp of ordered) {
    const ring = fp.ring.map(([ex, ny]) => ({ lonDeg: fp.lonDeg + ex / (111_320 * Math.cos(toRad(fp.latDeg))), latDeg: fp.latDeg + ny / 110_540 }));
    if (ring.length < 3) continue;
    const ground = await heightsAt(ring);
    const bottom = Math.min(...ground) - 1;
    const top = Math.max(...ground) + Math.max(3, buildingHeightM(fp));
    const ox = (fp.lonDeg - originLon) * kx;
    const oy = (fp.latDeg - originLat) * 110_540;
    let poly: Vec2[] = fp.ring.map(([ex, ny]) => [ox + ex, oy + ny] as Vec2);
    let area = 0;
    for (let i = 0; i < poly.length; i += 1) {
      const [x0, y0] = poly[i];
      const [x1, y1] = poly[(i + 1) % poly.length];
      area += x0 * y1 - x1 * y0;
    }
    if (area < 0) poly = [...poly].reverse();
    const tri = triangulate(poly);
    if (!tri.length) continue;
    let w = walls.get(fp.use);
    if (!w) walls.set(fp.use, (w = { pos: [], nrm: [], uv: [], ix: [] }));
    let run = 0;
    // 층 줄눈이 지면 기준으로 맞도록 v 는 (높이 − 바닥) / 층고
    const vb = 0;
    const vt = (top - bottom) / FLOOR_M;
    for (let i = 0; i < poly.length; i += 1) {
      const [x0, y0] = poly[i];
      const [x1, y1] = poly[(i + 1) % poly.length];
      const len = Math.hypot(x1 - x0, y1 - y0) || 1;
      const nx = (y1 - y0) / len;
      const ny = -(x1 - x0) / len;
      const v = w.pos.length / 3;
      w.pos.push(x0, y0, bottom, x1, y1, bottom, x1, y1, top, x0, y0, top);
      for (let k = 0; k < 4; k += 1) w.nrm.push(nx, ny, 0);
      const u0 = run / BAY_M;
      const u1 = (run + len) / BAY_M;
      w.uv.push(u0, vt, u1, vt, u1, vb, u0, vb);
      w.ix.push(v, v + 1, v + 2, v, v + 2, v + 3);
      run += len;
    }
    // 지붕: 단색 콘크리트
    const r0 = roofPos.length / 3;
    for (const [x, y] of poly) roofPos.push(x, y, top);
    for (const t of tri) roofIx.push(r0 + t);
    count += 1;
  }
  if (!count) return null;
  const up = new Float32Array(roofPos.length);
  for (let i = 2; i < up.length; i += 3) up[i] = 1;
  const prims: Prim[] = [{ positions: toYUp(new Float32Array(roofPos)), normals: toYUp(up), uvs: new Float32Array((roofPos.length / 3) * 2), indices: new Uint32Array(roofIx), image: null }];
  for (const [use, w] of walls) {
    prims.push({
      positions: toYUp(new Float32Array(w.pos)), normals: toYUp(new Float32Array(w.nrm)), uvs: new Float32Array(w.uv), indices: new Uint32Array(w.ix),
      image: { type: 'image/png', body: facadePng(use) }, repeat: true,
    });
  }
  const glb = texturedGlb(prims, [0.74, 0.73, 0.7]);
  return { glb, count };
}
