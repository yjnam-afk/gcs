/** 생성된 메시 → 메모리 안의 GLB (파일로 쓰지 않는다). 좌표는 z 가 위인 채로 둔다 */
import type { BuildingMesh, MaterialId } from '../procgen/types';
import { detailTextureUrl, MATERIALS, normalMapUrl } from './materials';

export interface GlbOptions {
  textures: boolean;
  normalMaps: boolean;
  /** 동적 환경맵 (주변 하늘·땅 빛 반사) */
  skyReflection?: boolean;
}

const pad4 = (n: number): number => (n + 3) & ~3;

export async function meshToGlb(mesh: BuildingMesh, options: GlbOptions): Promise<Uint8Array> {
  // 텍스처 좌표(m)를 재질별 텍스처 크기로 나눈다. 재질마다 꼭짓점 구간이 따로라 겹치지 않는다
  const uvs = new Float32Array(mesh.uvs);
  for (const group of mesh.groups) {
    const size = MATERIALS[group.material].textureSizeM ?? 1;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = group.start; i < group.start + group.count; i += 1) {
      const v = mesh.indices[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    for (let v = lo; v <= hi; v += 1) {
      uvs[v * 2] /= size;
      uvs[v * 2 + 1] /= size;
    }
  }

  const images: { uri: string }[] = [];
  const textures: { source: number; sampler: number }[] = [];
  const textureIndex = new Map<string, number>();
  const addTexture = (uri: string): number => {
    let index = textureIndex.get(uri);
    if (index === undefined) {
      index = textures.length;
      images.push({ uri });
      textures.push({ source: index, sampler: 0 });
      textureIndex.set(uri, index);
    }
    return index;
  };

  const materialIndex = new Map<MaterialId, number>();
  const materials: object[] = [];
  for (const group of mesh.groups) {
    const def = MATERIALS[group.material];
    const color = mesh.colors[group.material] ?? def.color;
    const pbr: Record<string, unknown> = {
      baseColorFactor: [color[0], color[1], color[2], def.alpha ?? 1],
      metallicFactor: def.metallic,
      roughnessFactor: def.roughness,
    };
    const material: Record<string, unknown> = { name: group.material, pbrMetallicRoughness: pbr, doubleSided: def.doubleSided === true };
    if (def.alpha !== undefined && def.alpha < 1) material.alphaMode = 'BLEND';
    if (options.textures && def.texture) {
      const detail = await detailTextureUrl(def.texture);
      if (detail) pbr.baseColorTexture = { index: addTexture(detail) };
      if (options.normalMaps) material.normalTexture = { index: addTexture(normalMapUrl(def.texture)), scale: 0.8 };
    }
    materialIndex.set(group.material, materials.length);
    materials.push(material);
  }

  const vertexCount = mesh.positions.length / 3;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.positions.length; i += 3) {
    for (let k = 0; k < 3; k += 1) {
      const v = mesh.positions[i + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  }

  const parts = [mesh.positions, mesh.normals, uvs, mesh.indices];
  const offsets: number[] = [];
  let binLength = 0;
  for (const p of parts) {
    offsets.push(binLength);
    binLength += pad4(p.byteLength);
  }

  const json = {
    asset: { version: '2.0', generator: 'gcs-twin procgen' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: mesh.groups.map((group, i) => ({
          attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
          indices: 3 + i,
          material: materialIndex.get(group.material),
          mode: 4,
        })),
      },
    ],
    materials,
    ...(textures.length > 0 ? { images, textures, samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }] } : {}),
    buffers: [{ byteLength: binLength }],
    bufferViews: [
      { buffer: 0, byteOffset: offsets[0], byteLength: mesh.positions.byteLength, target: 34962 },
      { buffer: 0, byteOffset: offsets[1], byteLength: mesh.normals.byteLength, target: 34962 },
      { buffer: 0, byteOffset: offsets[2], byteLength: uvs.byteLength, target: 34962 },
      { buffer: 0, byteOffset: offsets[3], byteLength: mesh.indices.byteLength, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: vertexCount, type: 'VEC3', min, max },
      { bufferView: 1, componentType: 5126, count: vertexCount, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: vertexCount, type: 'VEC2' },
      ...mesh.groups.map((group) => ({ bufferView: 3, byteOffset: group.start * 4, componentType: 5125, count: group.count, type: 'SCALAR' })),
    ],
  };

  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = pad4(jsonBytes.length);
  const total = 12 + 8 + jsonLength + 8 + binLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true); // 'glTF'
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true); // 'JSON'
  out.fill(0x20, 20, 20 + jsonLength);
  out.set(jsonBytes, 20);
  const binStart = 20 + jsonLength;
  view.setUint32(binStart, binLength, true);
  view.setUint32(binStart + 4, 0x004e4942, true); // 'BIN'
  parts.forEach((p, i) => out.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), binStart + 8 + offsets[i]));
  return out;
}
