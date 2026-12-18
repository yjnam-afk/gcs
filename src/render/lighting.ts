/**
 * 조명·대기 설정. 효과마다 따로 켜고 끌 수 있고, 브라우저에 저장된다.
 * GCS 기능(텔레메트리·명령·경고)과는 상관없는 화면 표현만 다룬다.
 */
import { Cartesian3, Color, DirectionalLight, DynamicAtmosphereLightingType, JulianDate, Math as CesiumMath, ShadowMode, SunLight, Tonemapper, type Viewer } from 'cesium';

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
  /** 지형 음영: 능선·골짜기가 드러나게 그늘·볕을 덧씌운다 */
  hillshade: boolean;
  /** 도로명·지명 이름표와 큰길 선 */
  mapNames: boolean;
  /** 실측 차로·보도 겹쳐 보기 (정밀도로지도) */
  roadUse: boolean;
  /** 바닥을 항공사진 대신 재질 + 실측 도로로 */
  paintGround: boolean;
  /** 본 구역: 비행 중 카메라가 훑은 띠 */
  coverage: boolean;
  /** 화면 구석에 초당 프레임 수 표시 (무거운 효과 찾기) */
  showFps: boolean;
}

export const DEFAULT_RENDER_SETTINGS: RenderSettings = {
  sunMode: 'now',
  hourKst: 14,
  nightAsDay: true,
  sunLight: true,
  imageryBoost: false,
  shadows: true,
  softShadows: true,
  atmosphere: true,
  fog: true,
  fogDensity: 2.5e-4,
  hdr: false,
  tonemapper: 'PBR_NEUTRAL',
  exposure: 1.0,
  ssao: false,
  ssaoIntensity: 2.2,
  fxaa: true,
  textures: true,
  normalMaps: true,
  skyReflection: false,
  hillshade: false,
  mapNames: true,
  roadUse: false,
  paintGround: true,
  coverage: true,
  showFps: false,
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

const STORAGE_KEY = 'gcs-twin-render-4';
const CHANGE_EVENT = 'gcs-render-settings';
/**
 * 해의 높이 (도, 지평선 위가 +). 날짜·시각·자리로 계산한다 (천문 근사식, 오차 1도 안쪽).
 * 일출·일몰은 이 값이 0 을 지나는 때다: 계절과 자리에 따라 저절로 달라진다 (12월 김천 일몰 17:13쯤, 6월은 19:40쯤)
 */
export function sunElevationDeg(date: Date, latDeg: number, lonDeg: number): number {
  const rad = Math.PI / 180;
  const d = date.getTime() / 86_400_000 - 10_957.5; // 2000-01-01 12:00 UTC 부터의 날 수
  const g = (357.529 + 0.98560028 * d) * rad;
  const lambda = (280.459 + 0.98564736 * d + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad;
  const tilt = (23.439 - 0.00000036 * d) * rad;
  const rightAscension = Math.atan2(Math.cos(tilt) * Math.sin(lambda), Math.cos(lambda));
  const declination = Math.asin(Math.sin(tilt) * Math.sin(lambda));
  const siderealDeg = (18.697374558 + 24.06570982441908 * d) * 15 + lonDeg;
  const hourAngle = siderealDeg * rad - rightAscension;
  const lat = latDeg * rad;
  return Math.asin(Math.sin(lat) * Math.sin(declination) + Math.cos(lat) * Math.cos(declination) * Math.cos(hourAngle)) / rad;
}
/** 해가 이 높이(도) 위면 완전한 낮, 그만큼 아래면 완전한 밤으로 본다 (그 사이가 해 뜰 녘 · 해 질 녘) */
const TWILIGHT_DEG = 6;
/** 낮의 정도: 1 = 낮, 0 = 밤 */
export const dayness = (elevationDeg: number): number => Math.min(1, Math.max(0, (elevationDeg + TWILIGHT_DEG) / (2 * TWILIGHT_DEG)));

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
  // 지금 시각을 그대로 따른다: 해가 지면 하늘이 어두워지고 그림자가 사라진다 (일출·일몰은 날짜와 자리로 계산한다).
  // 「밤에도 보이게」가 켜져 있으면 땅과 건물은 어둑하게만 낮춘다 — 밤에 지도가 새까매지면 운용할 수 없다
  const sunDate = s.sunMode === 'manual' ? kstDate(s.hourKst) : new Date();
  const at = viewer.camera.positionCartographic;
  const here = at && at.height < 2_000_000 ? { lat: CesiumMath.toDegrees(at.latitude), lon: CesiumMath.toDegrees(at.longitude) } : { lat: 36.5, lon: 127.8 };
  const day = dayness(sunElevationDeg(sunDate, here.lat, here.lon));
  const keepVisible = s.nightAsDay;
  const sunUp = day >= 1;
  viewer.clock.currentTime = JulianDate.fromDate(sunDate);
  viewer.clock.multiplier = 1;
  viewer.clock.shouldAnimate = true;
  // 해가 낮게 깔리면 햇빛 명암만으로는 땅이 검게 꺼진다 → 그때부터는 명암을 끄고 밝기를 직접 낮춘다
  scene.globe.enableLighting = s.sunLight && (!keepVisible || sunUp);
  if (keepVisible && !sunUp) {
    // 건물·기체: 해 대신 위에서 내려오는 약한 빛 (밤에는 푸르스름하게)
    const down = Cartesian3.negate(Cartesian3.normalize(viewer.camera.positionWC, new Cartesian3()), new Cartesian3());
    scene.light = new DirectionalLight({ direction: down, color: Color.lerp(new Color(0.62, 0.7, 0.95, 1), Color.WHITE, day, new Color()), intensity: 0.4 + 1.6 * day });
  } else {
    if (!(scene.light instanceof SunLight)) scene.light = new SunLight();
    scene.light.intensity = 2;
  }
  // 밤에도 색이 죽지 않게: 전에는 밝기 42% · 채도 65% 로 낮춰 지도가 거무튀튀했다
  const nightDim = keepVisible ? 0.66 + 0.34 * day : 1;
  scene.debugShowFramesPerSecond = s.showFps;

  // 그림자는 지도가 다 뜬 뒤에 켠다: 받는 동안 켜 두면 건물을 장면마다 한 번 더 훑어 뜨는 시간이 늘어난다
  const mapReady = document.body.dataset.mapReady === '1';
  const shadowsOn = s.shadows && (sunUp || !keepVisible);
  viewer.shadows = shadowsOn && mapReady;
  viewer.terrainShadows = shadowsOn && mapReady ? ShadowMode.RECEIVE_ONLY : ShadowMode.DISABLED;
  if (!mapReady && shadowsOn) {
    window.addEventListener('gcs-map-ready', () => {
      if (viewer.isDestroyed()) return;
      viewer.shadows = true;
      viewer.terrainShadows = ShadowMode.RECEIVE_ONLY;
      viewer.scene.requestRender();
    }, { once: true });
  }

  // 위성 사진 보정
  for (let i = 0; i < viewer.imageryLayers.length; i += 1) {
    const base = viewer.imageryLayers.get(i);
    // 항공사진은 그대로 두면 물 빠진 색이다: 늘 조금 살리고, 「사진 보정」을 켜면 더 살린다
    base.brightness = (s.imageryBoost ? 1.1 : 1.06) * nightDim;
    base.contrast = s.imageryBoost ? 1.12 : 1.04;
    base.saturation = (s.imageryBoost ? 1.4 : 1.3) * (keepVisible ? 0.9 + 0.1 * day : 1);
    // 어두운 데(검은 도로 · 그늘 · 겨울 숲)를 들어 올린다: 지도가 거무튀튀해 보이는 것은 어두운 쪽이 뭉쳐서다
    base.gamma = s.imageryBoost ? 1.32 : 1.25;
  }
  const shadowMap = viewer.shadowMap;
  shadowMap.softShadows = s.softShadows;
  shadowMap.size = 4096;
  shadowMap.maximumDistance = 1200;
  shadowMap.darkness = 0.6; // 그늘진 차도가 새까맣게 꺼져 '빈 곳'처럼 보이지 않게
  shadowMap.normalOffset = true;

  // 대기 산란
  if (scene.skyAtmosphere) {
    scene.skyAtmosphere.show = s.atmosphere;
    // 「밤에도 보이게」에서는 땅의 햇빛 명암을 끄는데, 그러면 하늘이 해와 상관없이 늘 한낮 색으로 그려진다
    // → 하늘은 해 높이에 맞춰 직접 어둡게 한다 (땅은 어둑한데 하늘만 환하지 않게)
    const dark = keepVisible && !sunUp ? 1 - day : 0;
    scene.skyAtmosphere.brightnessShift = -0.82 * dark;
    scene.skyAtmosphere.saturationShift = -0.15 * dark;
  }
  // 땅에 대기색을 덧입히면 항공사진이 청록으로 물든다: 사진 색 그대로 둔다
  scene.globe.showGroundAtmosphere = false;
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
