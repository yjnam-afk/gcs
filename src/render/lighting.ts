/**
 * 조명·대기 설정. 효과마다 따로 켜고 끌 수 있고, 브라우저에 저장된다.
 * GCS 기능(텔레메트리·명령·경고)과는 상관없는 화면 표현만 다룬다.
 */
import { DynamicAtmosphereLightingType, JulianDate, ShadowMode, Tonemapper, type Viewer } from 'cesium';

export interface RenderSettings {
  /** 해 위치: 지금 시각(한국 표준시)을 따라가거나, 직접 고른 시각 */
  sunMode: 'now' | 'manual';
  /** 직접 고를 때의 한국 표준시 (0~24, 소수 가능) */
  hourKst: number;
  /** 밤·해 질 녘에는 낮 조명으로 본다 (지금 시각을 따를 때만. 밤에 지도가 새까매지지 않게) */
  nightAsDay: boolean;
  /** 땅(위성 사진)에도 햇빛 방향 명암을 준다 (지형의 굴곡이 드러난다). 끄면 HDR 도 함께 꺼진다 */
  sunLight: boolean;
  /** 위성 사진의 대비·채도를 조금 올린다 */
  imageryBoost: boolean;
  shadows: boolean;
  softShadows: boolean;
  /** 대기 산란: 하늘색과 먼 땅의 푸른 기 */
  atmosphere: boolean;
  /** 거리 안개 */
  fog: boolean;
  fogDensity: number;
  /** HDR + 톤매핑 */
  hdr: boolean;
  tonemapper: 'PBR_NEUTRAL' | 'ACES' | 'FILMIC' | 'REINHARD';
  exposure: number;
  /** SSAO (구석·틈의 그늘) */
  ssao: boolean;
  ssaoIntensity: number;
  /** FXAA (계단 현상 줄이기) */
  fxaa: boolean;
  /** 건물 텍스처와 요철(노멀맵) */
  textures: boolean;
  normalMaps: boolean;
  /**
   * 건물이 주변 하늘·땅 빛을 실시간으로 받아 비추기 (동적 환경맵).
   * 그래픽 장치에 따라 그늘진 면이 새까맣게 나오는 일이 있어 기본은 끔 (끄면 고정된 하늘빛을 쓴다).
   */
  skyReflection: boolean;
}

export const DEFAULT_RENDER_SETTINGS: RenderSettings = {
  sunMode: 'now',
  hourKst: 14,
  nightAsDay: true,
  sunLight: true,
  imageryBoost: true,
  shadows: true,
  softShadows: true,
  atmosphere: true,
  fog: true,
  fogDensity: 2.5e-4,
  hdr: true,
  tonemapper: 'PBR_NEUTRAL',
  exposure: 1.0,
  ssao: true,
  ssaoIntensity: 2.2,
  fxaa: true,
  textures: true,
  normalMaps: true,
  skyReflection: false,
};

/** 모든 효과를 끈 상태 (비교용) */
export const PLAIN_RENDER_SETTINGS: RenderSettings = {
  ...DEFAULT_RENDER_SETTINGS,
  sunMode: 'manual',
  sunLight: false,
  imageryBoost: false,
  shadows: false,
  atmosphere: false,
  fog: false,
  hdr: false,
  ssao: false,
  fxaa: false,
  textures: false,
  normalMaps: false,
  skyReflection: false,
};

const STORAGE_KEY = 'gcs-twin-render-2';
const CHANGE_EVENT = 'gcs-render-settings';
/** 낮으로 보는 시간대 (한국 표준시). 이 밖이면 nightAsDay 가 낮 조명으로 바꾼다 */
const DAY_START_H = 8;
const DAY_END_H = 16.5;
const DAY_FALLBACK_H = 13.5;

export function loadRenderSettings(): RenderSettings {
  try {
    const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<RenderSettings> | null;
    if (saved && typeof saved === 'object') return { ...DEFAULT_RENDER_SETTINGS, ...saved };
  } catch {
    // 저장된 값이 깨졌으면 기본값
  }
  return { ...DEFAULT_RENDER_SETTINGS };
}

export function saveRenderSettings(settings: RenderSettings): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // 저장하지 못해도 화면은 그대로 동작한다
  }
}

/** 설정을 저장하고, 이 창의 모든 지도에 바로 적용되게 알린다 */
export function publishRenderSettings(settings: RenderSettings): void {
  saveRenderSettings(settings);
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
}

/** 설정이 바뀔 때마다(이 창 또는 다른 창에서) 부른다 */
export function onRenderSettingsChange(handler: () => void): void {
  window.addEventListener(CHANGE_EVENT, handler);
  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_KEY) handler();
  });
}

/** 오늘 날짜의 한국 표준시 hour 시 (UTC+9, 서머타임 없음) */
export function kstDate(hourKst: number, base: Date = new Date()): Date {
  const kstNow = new Date(base.getTime() + 9 * 3600_000);
  const midnightUtc = Date.UTC(kstNow.getUTCFullYear(), kstNow.getUTCMonth(), kstNow.getUTCDate()) - 9 * 3600_000;
  return new Date(midnightUtc + hourKst * 3600_000);
}

/** 지금의 한국 표준시 (0~24) */
export function currentKstHour(now: Date = new Date()): number {
  const kst = new Date(now.getTime() + 9 * 3600_000);
  return kst.getUTCHours() + kst.getUTCMinutes() / 60;
}

export function applyRenderSettings(viewer: Viewer, s: RenderSettings): void {
  const scene = viewer.scene;

  // 해: 시계의 시각이 해의 위치를 정한다
  // 시계는 계속 흐르게 둔다 (기체 모델의 프로펠러 애니메이션이 시계를 따른다)
  const hourNow = currentKstHour();
  const night = hourNow < DAY_START_H || hourNow >= DAY_END_H;
  const sunDate = s.sunMode === 'manual' ? kstDate(s.hourKst) : night && s.nightAsDay ? kstDate(DAY_FALLBACK_H) : new Date();
  viewer.clock.currentTime = JulianDate.fromDate(sunDate);
  viewer.clock.multiplier = 1;
  viewer.clock.shouldAnimate = true;
  scene.globe.enableLighting = s.sunLight;

  viewer.shadows = s.shadows;
  viewer.terrainShadows = s.shadows ? ShadowMode.RECEIVE_ONLY : ShadowMode.DISABLED;

  // 위성 사진 보정
  const base = viewer.imageryLayers.length > 0 ? viewer.imageryLayers.get(0) : undefined;
  if (base) {
    base.brightness = s.imageryBoost ? 1.06 : 1;
    base.contrast = s.imageryBoost ? 1.12 : 1;
    base.saturation = s.imageryBoost ? 1.18 : 1;
    base.gamma = s.imageryBoost ? 1.04 : 1;
  }
  const shadowMap = viewer.shadowMap;
  shadowMap.softShadows = s.softShadows;
  shadowMap.size = 4096;
  shadowMap.maximumDistance = 1200;
  shadowMap.darkness = 0.45;
  shadowMap.normalOffset = true;

  // 대기 산란
  if (scene.skyAtmosphere) scene.skyAtmosphere.show = s.atmosphere;
  scene.globe.showGroundAtmosphere = s.atmosphere;
  scene.globe.dynamicAtmosphereLighting = s.atmosphere;
  scene.globe.dynamicAtmosphereLightingFromSun = true;
  scene.atmosphere.dynamicLighting = s.atmosphere ? DynamicAtmosphereLightingType.SUNLIGHT : DynamicAtmosphereLightingType.NONE;

  // 거리 안개
  scene.fog.enabled = s.fog;
  scene.fog.density = s.fogDensity;
  scene.fog.minimumBrightness = 0.08;

  // HDR · 톤매핑
  // 땅의 햇빛 명암을 끈 채 HDR 을 켜면 하늘이 검게 나온다 → 그 조합에서는 HDR 을 쓰지 않는다
  scene.highDynamicRange = s.hdr && s.sunLight;
  const stages = scene.postProcessStages;
  stages.tonemapper = Tonemapper[s.tonemapper];
  stages.exposure = s.exposure;

  // SSAO
  const ao = stages.ambientOcclusion;
  ao.enabled = s.ssao;
  ao.uniforms.intensity = s.ssaoIntensity;
  ao.uniforms.bias = 0.12;
  ao.uniforms.lengthCap = 0.3;
  ao.uniforms.directionCount = 8;
  ao.uniforms.stepCount = 24;
  ao.uniforms.ambientOcclusionOnly = false;

  stages.fxaa.enabled = s.fxaa;
  scene.requestRender();
}
