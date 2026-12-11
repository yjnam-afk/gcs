/**
 * 생성기 치수·확률·색. 코드에 숫자를 박지 않고 여기서만 바꾼다. 단위는 m (색은 선형 0~1).
 */
import type { Rgb } from './types';

export type GroundFloor = 'auto' | 'pilotis' | 'entrance';
export type RailingStyle = 'glass' | 'bars' | 'solid';

export interface CommonConfig {
  /** 기단이 1층 바닥까지 올라오는 높이 (지형 최고점 기준) */
  plinthHeightM: number;
  /** 기단을 지형 최저점보다 더 묻는 깊이. 경사지에서 건물이 뜨지 않게 한다 */
  plinthEmbedM: number;
}

export interface ApartmentSlabConfig {
  /** 발코니가 붙는 정면이 바라보는 방위 (북 0°, 시계 방향). 국내 판상형은 대개 남향 */
  frontAzimuthDeg: number;
  /** 이 길이 이하의 변은 창 없는 측벽으로 본다 */
  sideMaxLenM: number;
  /** 정면·배면 한 칸(베이)의 목표 폭 */
  bayWidthM: number;
  /** 한 세대가 차지하는 칸 수, 계단실 하나가 맡는 세대 수 */
  baysPerUnit: number;
  unitsPerCore: number;
  /** 층고 허용 범위 (자료의 높이÷층수가 벗어나면 층수를 다시 잡는다) */
  floorHeightMinM: number;
  floorHeightMaxM: number;

  /** 1층: 필로티 / 출입구 / 자동(확률) */
  groundFloor: GroundFloor;
  pilotisChance: number;
  columnSizeM: number;
  /** 필로티일 때 계단실(코어) 덩어리의 폭 여유와 깊이 */
  coreWidthM: number;
  coreDepthM: number;
  entranceDoorWidthM: number;
  entranceDoorHeightM: number;
  canopyDepthM: number;
  canopyThicknessM: number;

  /** 발코니 */
  balconyDepthM: number;
  balconySlabThicknessM: number;
  /** 세대 사이 칸막이 벽 두께 (0 이면 만들지 않는다) */
  balconyFinThicknessM: number;
  railingStyle: RailingStyle;
  railingHeightM: number;
  railingRailM: number;
  railingPostSpacingM: number;
  /** 'bars' 일 때 살 간격 */
  railingBarSpacingM: number;
  /** 'solid' 일 때 아래 막힌 부분 높이 */
  railingSolidHeightM: number;

  /** 창 */
  windowRecessM: number;
  frontWindowWidthRatio: number;
  frontWindowSillM: number;
  frontWindowHeightM: number;
  backWindowWidthM: number;
  backWindowSillM: number;
  backWindowHeightM: number;
  stairWindowWidthM: number;
  stairWindowSillM: number;
  stairWindowHeightM: number;
  mullionWidthM: number;

  /** 옥상 */
  parapetHeightM: number;
  parapetThicknessM: number;
  machineRoomWidthM: number;
  machineRoomDepthM: number;
  machineRoomHeightM: number;
  machineRoomSetbackM: number;
  roofLidOverhangM: number;
  roofLidThicknessM: number;
  /** 물탱크: 계단실 몇 개마다 하나 */
  waterTankEveryCores: number;
  waterTankSizeM: [number, number, number];
  waterTankLegM: number;

  /** 색 (건물 번호로 하나씩 고른다) */
  wallColors: Rgb[];
  accentColors: Rgb[];
}

export interface ProcgenConfig {
  common: CommonConfig;
  apartmentSlab: ApartmentSlabConfig;
}

export const DEFAULT_PROCGEN_CONFIG: ProcgenConfig = {
  common: {
    plinthHeightM: 0.45,
    plinthEmbedM: 1.5,
  },
  apartmentSlab: {
    frontAzimuthDeg: 160,
    sideMaxLenM: 16,
    bayWidthM: 3.9,
    baysPerUnit: 2,
    unitsPerCore: 2,
    floorHeightMinM: 2.6,
    floorHeightMaxM: 3.3,

    groundFloor: 'auto',
    pilotisChance: 0.45,
    columnSizeM: 0.6,
    coreWidthM: 5.2,
    coreDepthM: 6.0,
    entranceDoorWidthM: 1.8,
    entranceDoorHeightM: 2.2,
    canopyDepthM: 1.8,
    canopyThicknessM: 0.18,

    balconyDepthM: 1.4,
    balconySlabThicknessM: 0.2,
    balconyFinThicknessM: 0.18,
    railingStyle: 'glass',
    railingHeightM: 1.2,
    railingRailM: 0.05,
    railingPostSpacingM: 1.3,
    railingBarSpacingM: 0.15,
    railingSolidHeightM: 0.7,

    windowRecessM: 0.14,
    frontWindowWidthRatio: 0.74,
    frontWindowSillM: 0.12,
    frontWindowHeightM: 2.15,
    backWindowWidthM: 1.8,
    backWindowSillM: 0.95,
    backWindowHeightM: 1.3,
    stairWindowWidthM: 1.1,
    stairWindowSillM: 1.0,
    stairWindowHeightM: 1.1,
    mullionWidthM: 0.07,

    parapetHeightM: 1.2,
    parapetThicknessM: 0.2,
    machineRoomWidthM: 4.6,
    machineRoomDepthM: 5.6,
    machineRoomHeightM: 3.3,
    machineRoomSetbackM: 0.0,
    roofLidOverhangM: 0.25,
    roofLidThicknessM: 0.18,
    waterTankEveryCores: 2,
    waterTankSizeM: [3.2, 2.6, 2.0],
    waterTankLegM: 0.5,

    wallColors: [
      [0.86, 0.85, 0.82],
      [0.84, 0.8, 0.72],
      [0.8, 0.82, 0.84],
      [0.88, 0.84, 0.78],
      [0.78, 0.78, 0.76],
    ],
    accentColors: [
      [0.3, 0.36, 0.44],
      [0.5, 0.33, 0.25],
      [0.26, 0.4, 0.36],
      [0.45, 0.42, 0.38],
      [0.56, 0.44, 0.24],
    ],
  },
};
