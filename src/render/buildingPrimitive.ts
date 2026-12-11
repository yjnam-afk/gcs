/** 생성된 건물을 Cesium 지형 위에 세운다 */
import {
  Axis,
  Cartesian3,
  Cartographic,
  Matrix4,
  Model,
  ShadowMode,
  Transforms,
  type TerrainProvider,
} from 'cesium';
import { pointInPolygon } from '../procgen/footprint';
import type { BuildingMesh, Vec2 } from '../procgen/types';
import { sampleTerrainHeights } from '../cesium/setup';
import { meshToGlb, type GlbOptions } from './gltf';

export interface Placement {
  /** 지역 좌표 원점의 경위도 */
  lonDeg: number;
  latDeg: number;
  /** 원점 높이 = 외곽선 아래 지형의 최고 높이 (타원체 기준 m) */
  groundMaxM: number;
}

/** 지역 좌표(동, 북 m)의 점들을 경위도로 */
export function localToCartographic(lonDeg: number, latDeg: number, points: readonly Vec2[]): Cartographic[] {
  const frame = Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(lonDeg, latDeg, 0));
  return points.map(([x, y]) => Cartographic.fromCartesian(Matrix4.multiplyByPoint(frame, new Cartesian3(x, y, 0), new Cartesian3())));
}

/**
 * 외곽선 아래 땅의 최저·최고 높이.
 * 지형 공급자는 화면과 같은 것을 쓴다 (사내 지형 서버를 지정했으면 그 자료, 아니면 Cesium World Terrain).
 * 꼭짓점, 변의 중간, 안쪽 격자를 모두 재서 경사지에서 한쪽이 뜨는 일을 막는다.
 */
export async function sampleGroundRange(
  provider: TerrainProvider | null,
  lonDeg: number,
  latDeg: number,
  footprint: readonly Vec2[],
  gridM = 4,
): Promise<{ minM: number; maxM: number; samples: number }> {
  if (!provider) return { minM: 0, maxM: 0, samples: 0 };
  const points: Vec2[] = [];
  footprint.forEach((p, i) => {
    const q = footprint[(i + 1) % footprint.length];
    const steps = Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / gridM));
    for (let k = 0; k < steps; k += 1) points.push([p[0] + ((q[0] - p[0]) * k) / steps, p[1] + ((q[1] - p[1]) * k) / steps]);
  });
  const xs = footprint.map((p) => p[0]);
  const ys = footprint.map((p) => p[1]);
  for (let x = Math.min(...xs); x <= Math.max(...xs); x += gridM) {
    for (let y = Math.min(...ys); y <= Math.max(...ys); y += gridM) {
      if (pointInPolygon(footprint, x, y)) points.push([x, y]);
    }
  }
  const sampled = await sampleTerrainHeights(provider, localToCartographic(lonDeg, latDeg, points));
  let minM = Infinity;
  let maxM = -Infinity;
  for (const h of sampled) {
    if (h === null) continue;
    if (h < minM) minM = h;
    if (h > maxM) maxM = h;
  }
  if (!Number.isFinite(minM)) return { minM: 0, maxM: 0, samples: 0 };
  return { minM, maxM, samples: sampled.length };
}

export async function createBuildingModel(mesh: BuildingMesh, place: Placement, options: GlbOptions): Promise<Model> {
  const glb = await meshToGlb(mesh, options);
  const url = URL.createObjectURL(new Blob([glb.buffer as ArrayBuffer], { type: 'model/gltf-binary' }));
  try {
    const model = await Model.fromGltfAsync({
      url,
      modelMatrix: Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(place.lonDeg, place.latDeg, place.groundMaxM)),
      // 메시가 이미 동·북·위 좌표라 축을 돌리지 않는다
      upAxis: Axis.Z,
      forwardAxis: Axis.X,
      shadows: ShadowMode.ENABLED,
      incrementallyLoadTextures: false,
    });
    model.environmentMapManager.enabled = options.skyReflection === true;
    model.readyEvent.addEventListener(() => URL.revokeObjectURL(url));
    return model;
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}
