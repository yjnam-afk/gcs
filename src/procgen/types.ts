/**
 * 절차적 건물 생성기의 입출력.
 * 이 폴더(src/procgen)는 DOM 과 Cesium 을 쓰지 않는다 → Web Worker 와 Node(테스트)에서 그대로 돈다.
 *
 * 좌표: 건물마다 지역 좌표를 쓴다. x = 동쪽, y = 북쪽, z = 위 (단위 m).
 *       z = 0 은 외곽선 아래 지형의 가장 높은 곳(groundMaxM)이다.
 */
export type Vec2 = [number, number];

/** 건물 용도 (원자료의 용도 코드를 묶은 것) */
export type BuildingUse = 'apartment' | 'villa' | 'commercial' | 'industrial' | 'other';

/** 생성기 종류. 1단계에서는 판상형 아파트와 단순 상자만 있다 */
export type BuildingType = 'apartmentSlab' | 'box';

/** 높이를 어디서 얻었는지 (원자료 높이 / 층수×3 m / 기본 6 m) */
export type HeightSource = 'data' | 'floors' | 'default';

export interface BuildingInput {
  /** 건물 고유 번호. 같은 번호면 언제나 같은 건물이 나온다 */
  id: string;
  /** 바깥 외곽선 (지역 좌표 m). 방향은 어느 쪽이든 되고, 끝점을 되풀이하지 않아도 된다 */
  footprint: Vec2[];
  /** 안쪽 빈 곳 (중정). 판상형 생성기는 아직 쓰지 않는다 */
  holes?: Vec2[][];
  /** 지면에서 벽 꼭대기까지 높이 m */
  heightM: number;
  /** 지상 층수 */
  floors: number;
  use: BuildingUse;
  /** 외곽선 아래 지형의 가장 낮은 높이와 가장 높은 높이 (해발 m). 경사지에서 기단 깊이를 정한다 */
  groundMinM: number;
  groundMaxM: number;
  heightSource?: HeightSource;
  /** 생성기를 직접 고를 때 (없으면 용도로 정한다) */
  type?: BuildingType;
}

/** 재질 구분. 렌더러가 이 이름으로 색·텍스처를 붙인다 */
export const MATERIAL_IDS = [
  'wall',
  'sideWall',
  'accent',
  'glass',
  'frame',
  'balconySlab',
  'railing',
  'railingGlass',
  'roof',
  'roofEquipment',
  'plinth',
] as const;
export type MaterialId = (typeof MATERIAL_IDS)[number];

export type Rgb = [number, number, number];

export interface MeshGroup {
  material: MaterialId;
  /** indices 배열 안에서의 시작 위치와 개수 */
  start: number;
  count: number;
}

export interface BuildingMesh {
  type: BuildingType;
  positions: Float32Array;
  normals: Float32Array;
  /** 단위 m (가로 = 벽을 따라간 거리, 세로 = 높이). 렌더러가 텍스처 크기로 나눈다 */
  uvs: Float32Array;
  indices: Uint32Array;
  groups: MeshGroup[];
  /** 건물마다 고른 색 (선형 0~1). 없는 재질은 렌더러의 기본색 */
  colors: Partial<Record<MaterialId, Rgb>>;
  /** 실제 최저·최고 z (m). 최고는 옥탑까지 포함하므로 충돌 검사에는 이 값을 쓴다 */
  bounds: { minZ: number; maxZ: number };
  stats: { vertices: number; triangles: number; generateMs: number };
  /** 생성하면서 정한 것 (화면 표기·검증용) */
  info: Record<string, string | number>;
}
