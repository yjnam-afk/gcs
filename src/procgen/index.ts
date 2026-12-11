/**
 * 절차적 건물 생성기 입구.
 * 실제 건물 외곽선·높이·용도를 받아 메시를 만든다. 같은 입력이면 언제나 같은 결과가 나온다.
 */
import { generateApartmentSlab } from './apartmentSlab';
import { generateBox } from './box';
import { DEFAULT_PROCGEN_CONFIG, type ProcgenConfig } from './config';
import type { BuildingInput, BuildingMesh, BuildingType, HeightSource } from './types';

export * from './types';
export { DEFAULT_PROCGEN_CONFIG, type ProcgenConfig, type GroundFloor, type RailingStyle } from './config';

/** 용도로 생성기를 고른다 (1단계: 아파트만 판상형, 나머지는 상자) */
export function buildingTypeFor(input: BuildingInput): BuildingType {
  if (input.type) return input.type;
  return input.use === 'apartment' ? 'apartmentSlab' : 'box';
}

/** 원자료의 높이 결측 처리: 높이 → 층수×3.0 m → 6 m. 어느 것을 썼는지 함께 돌려준다 */
export function resolveHeight(heightM: number | null | undefined, floors: number | null | undefined): { heightM: number; floors: number; heightSource: HeightSource } {
  const f = floors && floors > 0 ? Math.round(floors) : 0;
  if (heightM && heightM > 0) return { heightM, floors: f || Math.max(1, Math.round(heightM / 3)), heightSource: 'data' };
  if (f) return { heightM: f * 3.0, floors: f, heightSource: 'floors' };
  return { heightM: 6, floors: 2, heightSource: 'default' };
}

export function generateBuilding(input: BuildingInput, config: ProcgenConfig = DEFAULT_PROCGEN_CONFIG): BuildingMesh {
  const started = performance.now();
  const type = buildingTypeFor(input);
  const body = type === 'apartmentSlab' ? generateApartmentSlab(input, config) : generateBox(input, config);
  return {
    ...body,
    stats: {
      vertices: body.positions.length / 3,
      triangles: body.indices.length / 3,
      generateMs: performance.now() - started,
    },
  };
}
