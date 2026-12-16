/**
 * Cesium 공통 설정: 정적 자원 경로, ion 토큰, 지형·영상 공급자, 뷰어 생성.
 * 토큰이 없으면 지형 없는 저해상도 지구 + 격자로 동작한다 (외부 요청 없음).
 */
import {
  buildModuleUrl,
  Cartographic,
  Math as CesiumMath,
  sampleTerrainMostDetailed,
  Cesium3DTileset,
  Cartesian3,
  TextureUniform,
  UniformType,
  CesiumTerrainProvider,
  UrlTemplateImageryProvider,
  Color,
  createGooglePhotorealistic3DTileset,
  createOsmBuildingsAsync,
  CustomShader,
  CustomShaderTranslucencyMode,
  LightingModel,
  createWorldTerrainAsync,
  JulianDate,
  ShadowMap,
  ShadowMode,
  GridImageryProvider,
  ImageryLayer,
  Rectangle,
  RequestScheduler,
  Ion,
  TileMapServiceImageryProvider,
  Viewer,
  type TerrainProvider,
} from 'cesium';
import 'cesium/Build/Cesium/Widgets/widgets.css';
import { createDemTerrainProvider, DemSource } from './demTerrain';
import { applyRenderSettings, loadRenderSettings, onRenderSettingsChange } from '../render/lighting';
import { attachMapNames } from './mapNames';
import { attachRoadUse } from './roadUse';
import { attachRoofPhoto } from './roofPhoto';
import { attachAirspace } from './airspaceLayer';
import { attachForest } from './forestLayer';
import { channel } from './channel';

declare global {
  interface Window {
    CESIUM_BASE_URL?: string;
  }
}

window.CESIUM_BASE_URL = `${import.meta.env.BASE_URL}cesium/`;

const token = (import.meta.env.VITE_CESIUM_ION_TOKEN as string | undefined)?.trim() ?? '';
export const hasIonToken = token.length > 0;
if (hasIonToken) Ion.defaultAccessToken = token;

/**
 * 사내 서버 자료 (값이 있으면 Cesium ion 보다 먼저 쓴다. 폐쇄망에서도 동작한다)
 *  - VITE_TERRAIN_URL   : 지형 (quantized-mesh, layer.json 이 있는 주소)
 *  - VITE_DEM_URL       : 지형 (타일 서버의 Terrarium DEM, {z}/{x}/{y} 틀이 들어간 주소. 예: …/data/dem_korea/{z}/{x}/{y}.png)
 *                         VITE_DEM_MIN_ZOOM / VITE_DEM_MAX_ZOOM 으로 자료가 있는 확대 단계를 정한다 (기본 10 ~ 15)
 *  - VITE_IMAGERY_URL   : 바닥 영상 ({z}/{x}/{y} 틀이 들어간 주소)
 *  - VITE_BUILDINGS_URL : 건물 3D Tiles (tileset.json 주소)
 */
const env = (key: string): string => ((import.meta.env[key] as string | undefined) ?? '').trim();
export const LOCAL_DATA = {
  terrainUrl: env('VITE_TERRAIN_URL'),
  demUrl: env('VITE_DEM_URL'),
  imageryUrl: env('VITE_IMAGERY_URL'),
  buildingsUrl: env('VITE_BUILDINGS_URL'),
};
const zoomEnv = (key: string, fallback: number): number => {
  const n = Number.parseInt(env(key), 10);
  return Number.isFinite(n) && n >= 0 && n <= 22 ? n : fallback;
};
/** 사내 DEM 타일 (VITE_TERRAIN_URL 이 없을 때 쓴다) */
export const demSource: DemSource | null =
  !LOCAL_DATA.terrainUrl && LOCAL_DATA.demUrl ? new DemSource(LOCAL_DATA.demUrl, zoomEnv('VITE_DEM_MIN_ZOOM', 10), zoomEnv('VITE_DEM_MAX_ZOOM', 15)) : null;
/** 지형·건물을 어디서 받는지 (화면 표기용) */
export const terrainSourceLabel = LOCAL_DATA.terrainUrl ? '사내 지형 서버' : demSource ? '사내 DEM 타일' : hasIonToken ? 'Cesium World Terrain' : '없음 (평평한 지구)';

let terrainPromise: Promise<TerrainProvider | null> | null = null;

/** 창 하나에서 지형 공급자는 하나만 만들어 뷰어와 고도 계산이 함께 쓴다. 실패하면 null (평평한 지구) */
export function getWorldTerrain(): Promise<TerrainProvider | null> {
  terrainPromise ??= LOCAL_DATA.terrainUrl
    ? CesiumTerrainProvider.fromUrl(LOCAL_DATA.terrainUrl, { requestVertexNormals: true }).catch((err: unknown) => {
        console.warn('사내 지형 서버에서 지형을 불러오지 못해 평평한 지구로 동작합니다:', err);
        return null;
      })
    : demSource
    ? Promise.resolve(createDemTerrainProvider(demSource))
    : hasIonToken
    ? createWorldTerrainAsync().catch((err: unknown) => {
        console.warn('Cesium World Terrain 을 불러오지 못해 평평한 지구로 동작합니다:', err);
        return null;
      })
    : Promise.resolve(null);
  return terrainPromise;
}

/** 여러 지점의 지형 높이 (m). 모르는 지점은 null */
export async function sampleTerrainHeights(provider: TerrainProvider, points: Cartographic[]): Promise<Array<number | null>> {
  if (demSource) {
    const source = demSource;
    return Promise.all(points.map((c) => source.heightAt(CesiumMath.toDegrees(c.longitude), CesiumMath.toDegrees(c.latitude))));
  }
  const sampled = await sampleTerrainMostDetailed(provider, points);
  return sampled.map((c) => (Number.isFinite(c.height) ? c.height : null));
}

export function createViewer(container: HTMLElement, options: { interactive: boolean; city?: boolean; adaptive?: boolean; look?: boolean }): Viewer {
  // 지도·영상 자료의 출처 표기는 약관상 보여야 한다. 기본 로고 띠 대신 구석의 작은 글씨로 둔다
  const credit = document.createElement('div');
  credit.className = 'map-credit';
  container.append(credit);
  const viewer = new Viewer(container, {
    creditContainer: credit,
    msaaSamples: 2,
    animation: false,
    baseLayerPicker: false,
    fullscreenButton: false,
    geocoder: false,
    homeButton: false,
    infoBox: false,
    sceneModePicker: false,
    selectionIndicator: false,
    timeline: false,
    navigationHelpButton: false,
    navigationInstructionsInitiallyVisible: false,
    scene3DOnly: true,
    baseLayer: LOCAL_DATA.imageryUrl
      ? // 국토지리정보원 항공사진 (브이월드 Satellite) 을 우리 서버가 받아 준다. 해외 영상 서비스는 시골의 가까운 단계가 비어 있다
      new ImageryLayer(new UrlTemplateImageryProvider({ url: '/twin/ground/{z}/{x}/{y}.png?v=2', minimumLevel: 6, maximumLevel: 19, rectangle: Rectangle.fromDegrees(124, 33, 132, 39) }))
      : hasIonToken
      ? ImageryLayer.fromWorldImagery({})
      : ImageryLayer.fromProviderAsync(
          TileMapServiceImageryProvider.fromUrl(buildModuleUrl('Assets/Textures/NaturalEarthII')),
          {},
        ),
  });

  if (!hasIonToken && !LOCAL_DATA.imageryUrl) {
    // 저해상도 영상만으로는 움직임이 안 보이므로 확대 단계마다 촘촘해지는 격자를 덧씌운다
    viewer.imageryLayers.addImageryProvider(
      new GridImageryProvider({
        cells: 4,
        color: Color.fromCssColorString('#9fb4c8').withAlpha(0.55),
        glowColor: Color.TRANSPARENT,
        glowWidth: 0,
        backgroundColor: Color.TRANSPARENT,
      }),
    );
  }

  // 지형 음영: 사내 DEM 으로 계산한 그늘·볕 그림을 사진 위에 덧씌운다 (이 지형에는 법선이 없어 햇빛 명암만으로는 산이 밋밋하다)
  // 바닥을 항공사진 대신 재질 + 실측 도로로 (사진 속 건물·차가 땅에 눌려 붙어 보이지 않게). 화면 효과에서 끈다
  const paint = options.interactive
    ? ImageryLayer.fromProviderAsync(channel(21, 60).then((side) => new UrlTemplateImageryProvider({ url: `${side}/twin/paint/{z}/{x}/{y}.png?v=12`, maximumLevel: 18, rectangle: Rectangle.fromDegrees(124, 33, 132, 39) })), {})
    : null;
  if (paint) viewer.imageryLayers.add(paint);
  // 가까이 볼 때는 항공사진을 아예 깔지 않는다: 바닥 그림이 오기 전에 사진(땅에 눌려 붙은 건물·차)이 먼저 보이는 일이 없게.
  // 그림이 아직 안 온 곳은 빈 땅 색으로 보인다. 멀리서(5 km 위) 볼 때만 사진을 쓴다
  let paintOn = false;
  const photo = viewer.imageryLayers.length ? viewer.imageryLayers.get(0) : null;
  const syncBase = (): void => {
    if (!photo || !options.interactive) return;
    // 바닥 그림은 도로·포장된 곳만 덮고 숲·밭·물은 비워 둔다 → 그 자리는 실제 항공사진이 보인다. 그래서 사진은 늘 깐다
    const near = false && paintOn;
    if (photo.show === near) {
      photo.show = !near;
      scene.globe.baseColor = Color.fromCssColorString(near ? '#5d665f' : '#2b3a34');
    }
  };
  viewer.camera.percentageChanged = Math.min(viewer.camera.percentageChanged, 0.2);
  viewer.camera.changed.addEventListener(syncBase);
  const hillshade = demSource
    ? viewer.imageryLayers.addImageryProvider(
        new UrlTemplateImageryProvider({ url: '/twin/hillshade/{z}/{x}/{y}.png?v=2', minimumLevel: 8, maximumLevel: 15, rectangle: Rectangle.fromDegrees(124, 33, 132, 39) }),
      )
    : null;
  // 도로명·지명 (조작하는 지도에만)
  const names = options.interactive && options.city !== false ? attachMapNames(viewer) : null;
  const roadUse = options.interactive ? attachRoadUse(viewer) : null;
  if (options.interactive) attachAirspace(viewer);
  if (options.interactive) attachForest(viewer);

  void getWorldTerrain().then((provider) => {
    if (provider && !viewer.isDestroyed()) viewer.scene.terrainProvider = provider;
  });

  const scene = viewer.scene;
  // 그림자는 한 겹으로: 엔진 기본(네 겹)은 같은 건물을 네 번 더 그려 장면마다 2,700번 그린다 (그림자 없이는 730번).
  // 그만큼 장면 수가 줄고, 건물 조각은 장면마다 조금씩 처리되므로 건물이 그만큼 늦게 나타났다
  {
    const inner = scene as unknown as { shadowMap: ShadowMap & { destroy: () => void }; context: unknown; _shadowMapCamera: unknown };
    const single = ShadowMap as unknown as new (o: object) => ShadowMap & { destroy: () => void };
    const old = inner.shadowMap;
    inner.shadowMap = new single({ context: inner.context, lightCamera: inner._shadowMapCamera, enabled: false, numberOfCascades: 1 });
    old.destroy();
  }
  // 지도 자료를 받는 동안(느린 장비·회선에서는 몇 초~수십 초) 지구가 아직 그려지지 않은 곳으로
  // 별이 박힌 검은 우주가 비쳐 화면이 깨진 것처럼 보인다 → 별·달을 끄고 차분한 바탕색을 둔다
  if (scene.skyBox) scene.skyBox.show = false;
  if (scene.moon) scene.moon.show = false;
  scene.backgroundColor = Color.fromCssColorString('#101822');
  scene.globe.baseColor = Color.fromCssColorString('#2b3a34');
  // 받는 중임을 알린다 (다 받으면 사라진다)
  const loading = document.createElement('div');
  loading.className = 'map-loading';
  loading.textContent = '지도 자료를 받는 중…';
  container.append(loading);
  // 조각은 대부분 브라우저에 저장된 것을 다시 펼칠 뿐이다: 움직일 때마다 '받는 중'을 띄우지 않는다. 4초 넘게 밀릴 때만 조용히 알린다
  let busySince = 0;
  scene.globe.tileLoadProgressEvent.addEventListener((queued: number) => {
    if (queued <= 12) { busySince = 0; loading.classList.remove('visible'); return; }
    if (!busySince) busySince = performance.now();
    const slow = performance.now() - busySince > 4000;
    loading.classList.toggle('visible', slow);
    if (slow) loading.textContent = '지도 그리는 중';
  });
  // 고해상도 화면에서 흐려지지 않게 실제 픽셀 수로 그린다 (너무 무거워지지 않게 2배까지만)
  // 모니터 주사율(60~144회)대로 그리면 가만히 있어도 그래픽 카드가 계속 돈다 (86도까지 올라 팬이 돈다). 지도는 초당 30회, 작은 기체 시점 창은 15회면 충분하다
  // 단, 지도 조각을 받는 동안에는 제한을 풀어 둔다: 조각은 한 장면에 조금씩만 처리되므로 장면 수를 줄이면 그만큼 늦게 뜬다
  // 작은 기체 시점 창은 큰 지도와 계산 능력을 나눠 쓴다: 작게 있을 때는 초당 8회, 크게 펼치면 20회
  const calmRate = options.interactive ? 30 : 8;
  if (!options.interactive) window.setInterval(() => {
    if (!viewer.isDestroyed()) viewer.targetFrameRate = viewer.canvas.clientWidth > 700 ? 20 : calmRate;
  }, 500);
  if (!options.interactive) viewer.targetFrameRate = calmRate;
  // 쉴 때는 그리지 않는다: 기체가 다 땅에 있고 지도를 만지지도 않으면 초당 2회만 그린다 (그래픽 카드가 쉬어 팬이 멎는다)
  {
    let lastInput = performance.now();
    const touch = (): void => { lastInput = performance.now(); };
    for (const ev of ['pointerdown', 'pointermove', 'wheel', 'keydown', 'touchstart']) window.addEventListener(ev, touch, { passive: true });
    let last = 0;
    let lastProgress = performance.now();
    const watched = new WeakSet<Cesium3DTileset>();
    scene.globe.tileLoadProgressEvent.addEventListener(() => { lastProgress = performance.now(); });
    const startIdleMode = (): void => {
      if (viewer.isDestroyed()) return;
      scene.requestRenderMode = true;
      scene.maximumRenderTimeChange = Number.POSITIVE_INFINITY;
      const tick = (): void => {
        if (viewer.isDestroyed()) return;
        const now = performance.now();
        const busy = document.body.dataset.flying === '1' || now - lastInput < 3000;
        // 받을 조각이 남아 있으면 쉬지 않는다 (전에는 손을 떼고 3초 뒤 초당 2장면으로 떨어져, 남은 조각이 아주 천천히 떴다).
        // 끝내 못 받는 조각 때문에 계속 돌지 않도록, 받는 일이 15초 동안 조금도 나아가지 않으면 그만둔다
        // (전에는 '조작이 없은 지 20초'로 끊어서, 손을 대지 않고 기다리면 먼 곳 건물이 끝내 다 들어오지 않았다)
        let loading = false;
        if (options.interactive) {
          loading = !scene.globe.tilesLoaded;
          for (let i = 0; i < scene.primitives.length; i += 1) {
            const p = scene.primitives.get(i) as unknown;
            if (!(p instanceof Cesium3DTileset)) continue;
            if (!watched.has(p)) {
              watched.add(p);
              p.loadProgress.addEventListener(() => { lastProgress = performance.now(); });
              lastProgress = now;
            }
            if (p.show && !p.tilesLoaded) loading = true;
          }
          if (now - lastProgress > 15_000 && now - lastInput > 15_000) loading = false;
        }
        const rate = loading ? 240 : calmRate;
        if (options.interactive && viewer.targetFrameRate !== rate) viewer.targetFrameRate = rate;
        const every = loading ? 0 : busy ? (options.interactive ? 33 : 120) : 500;
        if (now - last >= every) { last = now; scene.requestRender(); }
        window.requestAnimationFrame(tick);
      };
      window.requestAnimationFrame(tick);
    };
    if (options.interactive) window.addEventListener('gcs-map-ready', startIdleMode, { once: true });
    else window.setTimeout(startIdleMode, 15_000);
  }
  viewer.useBrowserRecommendedResolution = false;
  viewer.resolutionScale = Math.min(1, 2 / (window.devicePixelRatio || 1));
  // 처음부터 선명한 단계로 받는다. 거칠게 띄운 뒤 선명하게 올리면 0.8초 먼저 열리지만, 그 뒤 5~6초 동안 바닥이 조각조각 바뀐다 (실측)
  const fineSse = Number(new URLSearchParams(window.location.search).get('sse') ?? 1.5);
  scene.globe.maximumScreenSpaceError = options.interactive ? Math.max(fineSse, Number(new URLSearchParams(window.location.search).get('gsse') ?? fineSse)) : fineSse;
  // 바닥 조각은 한 장면에 5 ms 어치만 처리된다 (엔진 기본값). 서버는 조각을 5~10 ms 에 주는데, 그것을 펼치는 일이 밀려
  // 지도를 옮길 때마다 5~10초, 처음 열고 선명해지기까지 15초가 걸렸다 → 많이 밀렸을 때는 몰아서, 조금일 때는 아껴서 처리한다
  if (options.interactive) {
    type Surface = { _loadQueueTimeSlice?: number; _tileLoadQueueHigh: unknown[]; _tileLoadQueueMedium: unknown[] };
    const asked = new URLSearchParams(window.location.search);
    const burstMs = Number(asked.get('burst') ?? 24);
    scene.preUpdate.addEventListener(() => {
      const surface = (scene.globe as unknown as { _surface?: Surface })._surface;
      if (!surface || typeof surface._loadQueueTimeSlice !== 'number') return;
      const behind = surface._tileLoadQueueHigh.length + surface._tileLoadQueueMedium.length;
      surface._loadQueueTimeSlice = document.body.dataset.mapReady !== '1' ? Math.max(16, burstMs) : behind > 8 ? burstMs : 5;
    });
  }
  // 가림막 뒤에서는 화면에 쓸 조각만 바로 받는다: 거친 단계를 먼저 그려 보이는 것은 가려져 있어 헛일이다
  const usualLimit = scene.globe.loadingDescendantLimit;
  if (options.interactive && options.city !== false) {
    scene.globe.loadingDescendantLimit = 100_000;
    scene.globe.preloadAncestors = false;
  }
  window.addEventListener('gcs-map-ready', () => {
    if (viewer.isDestroyed()) return;
    scene.globe.loadingDescendantLimit = usualLimit;
    // 넓게 볼 때 쓸 거친 단계는 조금 있다가 채운다 (열리자마자 채우면 그동안 조작이 끊긴다)
    window.setTimeout(() => { if (!viewer.isDestroyed()) { scene.globe.preloadAncestors = true; scene.requestRender(); } }, 4000);
    scene.globe.maximumScreenSpaceError = fineSse;
    // 한 번 받은 바닥을 오래 쥐고 있는다 (기본 100조각이면 조금만 움직여도 버리고 다시 받는다)
    scene.globe.tileCacheSize = 600;
  }, { once: true });
  { const q = new URLSearchParams(window.location.search); if (q.get('fogf')) scene.fog.screenSpaceErrorFactor = Number(q.get('fogf')); }
  scene.globe.depthTestAgainstTerrain = true;
  scene.screenSpaceCameraController.enableInputs = options.interactive;
  // 더블클릭으로 개체를 추적하는 기본 동작은 끈다 (추적은 화면의 버튼으로만)
  viewer.cesiumWidget.screenSpaceEventHandler.removeInputAction(3 /* LEFT_DOUBLE_CLICK */);
  // ----- 디지털 트윈답게: 3D 건물, 햇빛, 그림자, 대기 -----
  // ?tiles=twin : 트윈 자료 서버의 3D Tiles(Unreal 이 읽는 것과 같은 자료)로 그려 본다
  if (options.city !== false && new URLSearchParams(window.location.search).get('tiles') === 'twin') void addTwinTiles(viewer);
  // 지도는 원래 모습(위성 사진 + 3D Tiles 건물)이 기본. 실사 트윈은 「디지털 트윈」 창의 Unity 화면
  else if (options.city !== false) {
    // 큰 지도는 바닥과 건물이 다 올 때까지 가려 두었다가 한 번에 보여 준다 (조각이 하나씩 차오르는 모습을 보이지 않는다)
    const reveal = options.interactive ? curtain(viewer, container) : null;
    // 작은 기체 시점 창은 큰 지도가 다 뜬 뒤에 건물을 받는다: 같이 받으면 같은 건물을 두 벌 훑느라 큰 지도가 그만큼 늦게 뜬다
    if (options.interactive || document.body.dataset.mapReady === '1') void addCityTiles(viewer, reveal?.buildings).finally(() => reveal?.buildings(null));
    else window.addEventListener('gcs-pip-start', () => { void addCityTiles(viewer, reveal?.buildings).finally(() => reveal?.buildings(null)); }, { once: true });
  }
  // 조명·대기·그림자·후처리는 화면 효과 설정을 따른다 (지도 왼쪽의 "화면 효과"에서 하나씩 켜고 끈다)
  // 작은 기체 시점 창은 가볍게: 구석 그늘(SSAO)·HDR 을 빼고 그림자 해상도를 낮춘다
  const applyLook = (): void => {
    if (viewer.isDestroyed()) return;
    const s = loadRenderSettings();
    // 기체 시점 창은 HDR 을 쓰지 않는다 (작은 창이라 차이가 거의 없고 가볍다)
    applyRenderSettings(viewer, options.interactive ? s : { ...s, ssao: false, hdr: false, shadows: false, showFps: false });
    if (hillshade) hillshade.show = s.hillshade;
    if (paint) paint.show = s.paintGround;
    paintOn = !!paint && s.paintGround;
    syncBase();
    names?.setVisible(s.mapNames);
    roadUse?.setVisible(s.roadUse);
  };
  applyLook();
  if (options.look !== false) {
    onRenderSettingsChange(applyLook);
  }
  // 해 위치가 실제 시각을 따를 때 낮·밤 전환을 놓치지 않게 가끔 다시 맞춘다
  if (options.look !== false) window.setInterval(applyLook, 10 * 60 * 1000);
  if (options.adaptive !== false) watchFrameRate(viewer);
  return viewer;
}

/**
 * 그래픽 성능이 낮은 장비(노트북 내장 그래픽 등)에서 화면이 끊기거나 깨져 보이지 않게,
 * 초당 장면 수가 낮게 이어지면 화질을 한 단계씩 낮춘다. 한 번 낮춘 것은 그 창에서 유지한다.
 *  1단계: 그리는 해상도를 화면 배율 1배로  2단계: 해상도 75%·계단 현상 보정 끔  3단계: 그림자 끔
 */
const LOW_FPS = 18;
function watchFrameRate(viewer: Viewer): void {
  let frames = 0;
  let windowStart = performance.now();
  let lowWindows = 0;
  let level = 0;
  const dpr = window.devicePixelRatio || 1;
  // 현장을 다 불러오기 전에는 재지 않는다: 그때는 원래 느리고, 그림자 설정을 바꾸면 셰이더를 전부 다시 만들어 더 느려진다
  let readyAt = Number.POSITIVE_INFINITY;
  window.addEventListener('gcs-map-ready', () => { readyAt = performance.now(); }, { once: true });
  viewer.scene.postRender.addEventListener(() => {
    frames += 1;
    const now = performance.now();
    const elapsed = now - windowStart;
    if (elapsed < 3000) return;
    const fps = (frames * 1000) / elapsed;
    frames = 0;
    windowStart = now;
    // 가려진 창은 브라우저가 일부러 느리게 그리므로 세지 않는다. 처음 몇 초(자료를 받는 중)도 느리다
    if (document.hidden || elapsed > 6000 || now < readyAt + 12000 || !viewer.scene.globe.tilesLoaded) {
      lowWindows = 0;
      return;
    }
    lowWindows = fps < LOW_FPS ? lowWindows + 1 : 0;
    if (lowWindows < 2 || level >= 3) return;
    lowWindows = 0;
    level += 1;
    if (level === 1) {
      viewer.resolutionScale = Math.min(viewer.resolutionScale, 1 / dpr);
    } else if (level === 2) {
      // 해상도만 낮춘다 (셰이더를 다시 만들지 않는다)
      viewer.resolutionScale *= 0.75;
      viewer.scene.msaaSamples = 1;
    } else {
      // 마지막 수단: 그림자 끔. 셰이더를 한 번 다시 만든다
      viewer.shadows = false;
    }
    console.info(`화면이 느려 화질을 ${level}단계 낮췄습니다 (초당 ${fps.toFixed(0)}장)`);
  });
}

/**
 * 도시 3D 자료를 올린다.
 *  - 기본(`real`): 지형 + 위성 사진 위에 실사 건물 (브이월드 3차원 입체모형, 트윈 자료 서버가 중계).
 *  - `?tiles=osm`: 건물 상자(OpenStreetMap)에 계산한 외벽 무늬.
 *    지면이 매끈하고, 카메라가 땅 밑으로 들어가지 않는다.
 *  - `?tiles=photo`: 실사 3D 타일만 (건물까지 입체로 제공되는 해외 지역용).
 *    국내는 실사 타일이 거친 메시에 사진만 입힌 것이라 도로·교량이 울퉁불퉁하게 보인다.
 *  - `?tiles=city`: 실사 3D 타일 지면 + 건물 입체
 * 한 화면에 뷰어가 둘(지도, 기체 시점)이라 요청이 겹치면 실패하므로 차례로 만든다.
 */
let tileQueue: Promise<unknown> = Promise.resolve();

/**
 * 건물 상자(외곽선을 높이만큼 세운 것)에 입히는 겉면.
 * 자료에 겉면 사진이 없으므로 층·창을 계산해 그린다. 건물 번호로 외벽 색·층고·창 간격을 달리하고,
 * 창마다 밝기를 달리하며(커튼·불 꺼진 방), 비스듬히 볼수록 유리에 하늘이 비친다.
 * 빛은 하늘빛(푸른 기) + 햇빛(따뜻한 기)으로 나눠 해를 등진 벽도 어둡게 죽지 않는다.
 * 조각 셰이더에서는 눈 좌표 값만 쓸 수 있다 (normalMC 를 쓰면 타일 전체가 뜨지 않는다).
 */
const OSM_FACADE_SHADER = `
  void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
    vec3 nEC = normalize(fsInput.attributes.normalEC);
    vec3 originEC = (czm_modelView * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
    vec3 earthEC = (czm_view * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
    vec3 upEC = normalize(originEC - earthEC);
    vec3 rel = fsInput.attributes.positionEC - originEC;
    vec3 viewDir = normalize(-fsInput.attributes.positionEC);
    float facing = dot(nEC, upEC);
    float sun = max(dot(nEC, czm_sunDirectionEC), 0.0);
    float id = float(fsInput.featureIds.featureId_0);
    float tone = fract(sin(id * 12.9898) * 43758.5453);
    float tone2 = fract(sin(id * 78.233) * 12543.123);
    float far = clamp(length(fsInput.attributes.positionEC) / 1600.0, 0.0, 1.0);
    vec3 color;
    if (facing > 0.6) {
      // 옥상: 녹색 방수 도장, 회색 콘크리트, 갈색 지붕
      color = tone2 < 0.42 ? vec3(0.34, 0.50, 0.40) : tone2 < 0.82 ? vec3(0.58, 0.58, 0.56) : vec3(0.50, 0.42, 0.37);
      color *= 0.94 + 0.10 * tone;
    } else if (facing < -0.6) {
      color = vec3(0.30);
    } else {
      float h = dot(rel, upEC);
      float along = dot(rel, normalize(cross(upEC, nEC)));
      float floorH = 2.9 + 0.5 * tone2;
      float bayW = 3.1 + 1.3 * fract(tone * 5.7);
      float fy = fract(h / floorH);
      float fx = fract(along / bayW);
      vec2 cell = vec2(floor(along / bayW), floor(h / floorH));
      float cellRand = fract(sin(dot(cell, vec2(127.1, 311.7)) + id) * 43758.5453);
      float win = smoothstep(0.20, 0.25, fy) * (1.0 - smoothstep(0.78, 0.83, fy))
                * smoothstep(0.11, 0.15, fx) * (1.0 - smoothstep(0.85, 0.89, fx));
      float slabLine = 1.0 - smoothstep(0.0, 0.045, fy);
      // 외벽: 밝은 회백색, 베이지, 연회색, 벽돌색, 어두운 유리 건물
      vec3 wall = tone < 0.34 ? vec3(0.84, 0.83, 0.80)
        : tone < 0.62 ? vec3(0.82, 0.76, 0.66)
          : tone < 0.80 ? vec3(0.72, 0.73, 0.74)
            : tone < 0.92 ? vec3(0.62, 0.46, 0.38) : vec3(0.34, 0.40, 0.47);
      wall *= 0.94 + 0.12 * fract(tone * 7.31);
      wall *= 1.0 - 0.12 * slabLine;
      // 유리: 창마다 밝기가 다르고, 일부는 커튼이 쳐져 밝다. 비스듬히 볼수록 하늘이 비친다
      vec3 glassCol = mix(vec3(0.09, 0.13, 0.19), vec3(0.26, 0.35, 0.45), cellRand * 0.7);
      if (cellRand > 0.80) glassCol = mix(glassCol, vec3(0.74, 0.71, 0.64), 0.65);
      float fresnel = pow(1.0 - max(dot(nEC, viewDir), 0.0), 3.0);
      glassCol = mix(glassCol, vec3(0.60, 0.72, 0.86), 0.18 + 0.55 * fresnel);
      // 멀리서는 무늬가 자글거리므로 평균색으로 섞는다
      float g = mix(win, 0.36, far);
      color = mix(wall, mix(glassCol, vec3(0.30, 0.38, 0.47), far), g);
    }
    vec3 ambient = mix(vec3(0.66, 0.69, 0.75), vec3(0.78, 0.81, 0.86), max(facing, 0.0));
    material.diffuse = color * (ambient + vec3(1.0, 0.95, 0.86) * sun * 0.48);
    material.alpha = 1.0;
  }`;

/** 트윈 자료 서버(/twin/)의 지형·건물 3D Tiles. 지구 표면 대신 이 지형을 쓴다 */
async function addTwinTiles(viewer: Viewer): Promise<void> {
  try {
    const terrain = await Cesium3DTileset.fromUrl('/twin/terrain/tileset.json');
    const buildings = await Cesium3DTileset.fromUrl('/twin/buildings/tileset.json');
    if (viewer.isDestroyed()) return;
    buildings.shadows = ShadowMode.CAST_ONLY;
    viewer.scene.primitives.add(terrain);
    viewer.scene.primitives.add(buildings);
    // 같은 DEM 으로 만든 지구 표면과 겹쳐 깜빡이므로 지구 표면은 숨긴다 (미리 보기 전용: 지도 클릭 위치 고르기는 안 된다)
    viewer.scene.globe.show = false;
  } catch (err) {
    console.warn('트윈 자료 서버의 3D Tiles 를 불러오지 못했습니다:', err);
  }
}

/**
 * 지도 위 가림막. 바닥 조각이 다 오고 건물의 첫 화면 분량이 다 오면 한 번에 걷는다 (길어도 25초).
 * buildings(tileset) 으로 건물 묶음을 알려 주고, 건물이 없으면 buildings(null).
 */
/** 건물 품질 (화면 오차, 작을수록 곱다) */
const CITY_SSE = 24;
/** 건물에 쓸 메모리 (MB). 외장 그래픽이면 넉넉히, 노트북 내장 그래픽이면 작게 */
function cityCacheMb(viewer: Viewer): number {
  const asked = Number(new URLSearchParams(window.location.search).get('cache'));
  if (asked > 0) return asked;
  const gl = viewer.canvas.getContext('webgl2');
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  const name = gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : '';
  return /NVIDIA|GeForce|Quadro|RTX|Radeon (RX|Pro)/i.test(name) ? 2000 : 1200;
}
/**
 * 바닥 사진을 한꺼번에 몇 장까지 요청할지.
 * 서버는 한 장을 5~10 ms 에 주지만, 받은 것을 푸는 일은 장면 사이의 틈에만 끼어들 수 있어 한 묶음이 네댓 장면씩 걸린다.
 * 24장씩 묶으면 지도를 옮길 때마다 5초 넘게 걸렸고, 120장이면 3~4초다 (실측).
 * 회선이 느리면 줄인다: 지도를 옮긴 뒤에도 지나간 자리의 요청이 앞을 막지 않게, 1초 안에 받을 만큼만 내보낸다 (브라우저는 주소마다 6개씩 받는다)
 */
const GROUND_REQUESTS = 120;
function tuneGroundRequests(): void {
  const asked = Number(new URLSearchParams(window.location.search).get('req'));
  const most = asked > 0 ? asked : GROUND_REQUESTS;
  const apply = (n: number): void => {
    RequestScheduler.requestsByServer[window.location.host] = n;
    RequestScheduler.maximumRequests = n + 120;
  };
  apply(most);
  if (typeof PerformanceObserver === 'undefined') return;
  const recent: number[] = [];
  new PerformanceObserver((list) => {
    for (const e of list.getEntries() as PerformanceResourceTiming[]) {
      // 브라우저에 저장된 것은 회선을 말해 주지 않는다. 서버가 새로 만드느라 늦은 것이 섞여도 흔들리지 않게 가운데값을 본다
      if (!e.transferSize || !/\/twin\/(ground|hillshade)\//.test(e.name)) continue;
      recent.push(e.responseEnd - e.requestStart);
    }
    if (recent.length < 12) return;
    recent.splice(0, Math.max(0, recent.length - 40));
    const mid = [...recent].sort((a, b) => a - b)[recent.length >> 1];
    apply(Math.round(Math.min(most, Math.max(18, 6000 / Math.max(1, mid)))));
  }).observe({ type: 'resource' });
}

/** 큰 지도에 함께 올라가는 다른 건물 자료 */
const extra: Cesium3DTileset[] = [];

function curtain(viewer: Viewer, container: HTMLElement): { buildings: (t: Cesium3DTileset | null) => void } {
  const el = document.createElement('div');
  el.className = 'map-curtain';
  el.innerHTML = '<div class="map-curtain-box"><div class="map-curtain-title">현장을 불러오는 중</div><div class="map-curtain-note"></div><div class="map-curtain-bar"><i></i></div></div>';
  // 새로고침: 직전 화면을 바로 띄워 두고, 뒤에서 장면이 다 조립되면 바꿔 끼운다 (자료는 캐시에서 오지만 3D 장면 조립에 10초 넘게 걸린다)
  try {
    const snap = window.localStorage.getItem('gcs-last-view');
    if (snap) { el.style.backgroundImage = `url(${snap})`; el.classList.add('snap'); }
  } catch { /* 없음 */ }
  const shot = document.createElement('canvas');
  const capture = (): void => {
    if (viewer.isDestroyed() || !el.classList.contains('done')) return;
    const remove = viewer.scene.postRender.addEventListener(() => {
      remove();
      try {
        const src = viewer.canvas;
        const k = Math.min(1, 1280 / src.width);
        shot.width = Math.round(src.width * k);
        shot.height = Math.round(src.height * k);
        shot.getContext('2d')?.drawImage(src, 0, 0, shot.width, shot.height);
        window.localStorage.setItem('gcs-last-view', shot.toDataURL('image/jpeg', 0.7));
      } catch { /* 저장 못 해도 동작은 한다 */ }
    });
    viewer.scene.requestRender();
  };
  window.setInterval(capture, 4000);
  container.append(el);
  const note = el.querySelector('.map-curtain-note') as HTMLElement;
  const bar = el.querySelector('.map-curtain-bar i') as HTMLElement;
  const started = performance.now();
  // 지난번 화면을 보여 주는 동안에도 조작을 막지 않는다: 만지는 순간 사진을 걷고 진짜 지도를 보여 준다
  // 건물은 받기만 하고 그리지 않다가(addCityTiles) 보여 줄 때 켠다
  const showCity = (): void => { if (city && !city.isDestroyed()) city.show = true; };
  let lifted = false;
  const lift = (): void => { lifted = true; showCity(); if (!el.classList.contains('done')) el.classList.add('done'); };
  for (const ev of ['wheel', 'pointerdown', 'touchstart'] as const) el.addEventListener(ev, lift, { passive: true });
  let buildingsKnown = false;
  let buildingsDone = false;
  let city: Cesium3DTileset | null = null;
  let groundAt = 0;
  let buildingsAt = 0;
  let calm = 0;
  let queued = 0;
  let peak = 1;
  viewer.scene.globe.tileLoadProgressEvent.addEventListener((n: number) => {
    queued = n;
    peak = Math.max(peak, n);
  });
  // 나중에 쓸 그리기 프로그램(그림자 · 수직으로 내려다보기 · 높이 재기)을 가려져 있는 동안 미리 만들어 둔다.
  // 처음 쓰는 순간에 만들면 비행 중에 화면이 3~5초 멈췄다 (Chrome 이 한 번 만든 것은 저장해 두므로 다음부터는 거의 공짜다)
  let warmed = false;
  const warm = (): void => {
    warmed = true;
    showCity();
    const t0 = performance.now();
    const scene = viewer.scene;
    const cam = viewer.camera;
    const keep = { destination: Cartesian3.clone(cam.positionWC), orientation: { heading: cam.heading, pitch: cam.pitch, roll: cam.roll } };
    const tracked = viewer.trackedEntity;
    const shadowsWere = viewer.shadows;
    const terrainShadowsWere = viewer.terrainShadows;
    try {
      viewer.shadows = true;
      viewer.terrainShadows = ShadowMode.RECEIVE_ONLY;
      scene.render();
      if (!tracked) {
        cam.setView({ destination: keep.destination, orientation: { heading: keep.orientation.heading, pitch: -Math.PI / 2, roll: 0 } });
        scene.render();
        cam.setView(keep);
      }
    } catch { /* 미리 만들지 못해도 쓰는 순간에 만들어진다 */ }
    viewer.shadows = shadowsWere;
    viewer.terrainShadows = terrainShadowsWere;
    console.info(`[화면] 그리기 준비 ${((performance.now() - t0) / 1000).toFixed(1)}초`);
  };
  // 높이 재기용 프로그램은 경로 점검 때에야 쓰인다: 화면을 먼저 보여 주고, 손이 쉬는 틈에 하나씩 만든다
  const warmPicking = (): void => {
    const picked = ((city as unknown as { _selectedTiles?: { boundingSphere: { center: Cartesian3 } }[] } | null)?._selectedTiles ?? []).slice(0, 4);
    const points = picked.map((p) => Cartographic.fromCartesian(p.boundingSphere.center));
    let touched = performance.now();
    const touch = (): void => { touched = performance.now(); };
    for (const ev of ['pointerdown', 'pointermove', 'wheel', 'keydown'] as const) window.addEventListener(ev, touch, { passive: true });
    const step = (): void => {
      if (viewer.isDestroyed()) return;
      const at = performance.now() - touched > 1500 && viewer.scene.globe.tilesLoaded ? points.shift() : undefined;
      if (at) { try { viewer.scene.sampleHeight(at); } catch { /* 쓰는 순간에 만들어진다 */ } }
      if (points.length) window.setTimeout(step, 400);
      else for (const ev of ['pointerdown', 'pointermove', 'wheel', 'keydown'] as const) window.removeEventListener(ev, touch);
    };
    window.setTimeout(step, 3000);
  };
  const timer = window.setInterval(() => {
    const t = performance.now() - started;
    if (viewer.isDestroyed()) { window.clearInterval(timer); el.remove(); return; }
    // 바닥: 조각이 다 왔다는 신호가 1초 이어져야 믿는다 (시점이 기체로 옮겨 가는 순간에는 잠깐 다 온 것처럼 보인다)
    calm = viewer.scene.globe.tilesLoaded && t > 2500 ? calm + 1 : 0;
    if (calm >= 5 && !groundAt) groundAt = t;
    // 건물: 시점이 현장에 닿기 전에는 받을 것이 없어 '다 받음'으로 보인다 → 바닥이 다 온 뒤의 상태만 믿는다
    // 빈자리를 채우는 사내 건물까지 다 와야 연다 (연 뒤에 건물이 솟아나지 않게)
    if (city && !city.isDestroyed()) buildingsDone = calm >= 1 && city.tilesLoaded && extra.every((x) => x.isDestroyed() || x.tilesLoaded);
    if (buildingsDone && !buildingsAt) buildingsAt = t;
    if (!warmed && city && !city.isDestroyed() && calm >= 1 && !el.classList.contains('done')
      && ((city as unknown as { _selectedTiles?: unknown[] })._selectedTiles?.length ?? 0) > 10) warm();
    const groundPart = groundAt ? 1 : Math.max(0, 1 - queued / peak) * 0.9;
    bar.style.width = Math.round((groundPart * 0.5 + (buildingsDone ? 0.5 : buildingsKnown ? 0.2 : 0)) * 100) + '%';
    note.textContent = !groundAt ? `바닥 · 지형 (남은 조각 ${queued})` : !buildingsDone ? '건물' : '';
    if ((calm >= 5 && buildingsDone) || t > 25_000) {
      window.clearInterval(timer);
      console.info(`[화면] 바닥 ${(groundAt / 1000).toFixed(1)}초 · 건물 ${(buildingsAt / 1000).toFixed(1)}초 · 공개 ${(t / 1000).toFixed(1)}초`);
      showCity();
      el.classList.add('done');
      document.body.dataset.mapReady = '1';
      window.dispatchEvent(new Event('gcs-map-ready'));
      window.setTimeout(() => el.remove(), 450);
      warmPicking();
    }
  }, 200);
  return {
    buildings: (tileset) => {
      if (buildingsKnown) return;
      buildingsKnown = true;
      if (!tileset) { buildingsDone = true; return; }
      city = tileset;
      if (lifted) showCity();
    },
  };
}

function addCityTiles(viewer: Viewer, onBuildings?: (t: Cesium3DTileset | null) => void): Promise<void> {
  const mode = new URLSearchParams(window.location.search).get('tiles') ?? 'real';
  const run = async (): Promise<void> => {
    if (viewer.isDestroyed() || mode === 'none') return;
    if (LOCAL_DATA.buildingsUrl) {
      // 사내 건물 3D Tiles 가 있으면 그것만 쓴다
      try {
        const tileset = await Cesium3DTileset.fromUrl(LOCAL_DATA.buildingsUrl);
        if (viewer.isDestroyed()) return;
        // 그림자는 드리우기만 한다. 받게 하면 해를 등진 벽 전체가 그늘로 처리돼 건물이 시커멓게 나온다 (벽의 명암은 겉면 계산이 맡는다)
      tileset.shadows = ShadowMode.CAST_ONLY;
        viewer.scene.primitives.add(tileset);
      } catch (err) {
        console.warn('사내 건물 3D Tiles 를 불러오지 못했습니다:', err);
      }
      return;
    }
    if (mode === 'real') {
      // 기본: 브이월드 3차원 입체모형 (국토부, 실사 외벽). 트윈 화면과 같은 건물이다. 못 받으면 아래의 건물 상자로
      try {
        // 바닥과 건물을 같이 받는다 (가림막 뒤에서 둘 다 끝나야 보여 주므로 순서를 둘 까닭이 없다)
        // 이 서버로 한 번에 12개까지 요청한다. 3개로 묶었을 때는 바닥이 끝날 때까지 건물이 기다려 다 뜨는 데 25초 걸렸고, 12개면 17초다 (다산동, 실측)
        tuneGroundRequests();
        if (new URLSearchParams(window.location.search).get('debug') === '1') (window as unknown as { __gcsRequests?: unknown }).__gcsRequests = RequestScheduler;
        // 건물은 전용 통로(포트 +20)로 받는다: 바닥 타일과 요청 자리를 다투지 않는다. 통로가 없으면(개발 서버 등) 같은 주소로 받는다
        let cityUrl = `${await channel(20)}/twin/vworld3d/LoDALL.json`;
        // 미리 합쳐 둔 구역 목록이 있으면 그것으로 연다 (원본은 목록 수백 개·조각 10만 개를 매번 다시 읽어야 한다)
        const here = ((): { lon: number; lat: number } | null => {
          try {
            const c = JSON.parse(window.localStorage.getItem('gcs-last-cam') ?? 'null') as { lon: number; lat: number } | null;
            return c && Number.isFinite(c.lon) && Number.isFinite(c.lat) ? c : null;
          } catch { return null; }
        })();
        const areaQuery = here ? `?lon=${here.lon.toFixed(2)}&lat=${here.lat.toFixed(2)}` : '';
        const cityBase = cityUrl.slice(0, cityUrl.lastIndexOf('/') + 1);
        const firstRev = new URLSearchParams(window.location.search).get('area') === '0' ? null
          : await fetch(`${cityBase}area-rev${areaQuery}`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json() as Promise<{ rev: string | null }>).then((r) => r.rev, () => null);
        if (firstRev) cityUrl = `${cityBase}area.json${areaQuery}`;
        const tilesetOptions = {
          // 건물 품질은 처음부터 끝까지 하나로 고정한다. 처음에 거칠게 받거나 움직일 때 낮추면 건물 모양이 바뀌며 튀어나온다
          maximumScreenSpaceError: Number(new URLSearchParams(window.location.search).get('bsse') ?? CITY_SSE),
          cacheBytes: cityCacheMb(viewer) * 1024 * 1024,
          // 엔진 기본값은 시점이 움직이는 동안 가장자리·작은 조각의 요청을 미룬다. 드론을 따라가면 시점이 늘 움직여 건물이 끝내 안 왔다
          cullRequestsWhileMoving: false,
          // 거친 단계를 차례로 다 받지 않고 필요한 단계로 건너뛴다 (받는 양이 약 30 % 준다)
          skipLevelOfDetail: new URLSearchParams(window.location.search).get('nskip') !== '1',
          foveatedScreenSpaceError: false,
          // 기본값(켜짐)이면 낮게 기울여 볼 때 먼 쪽 건물을 일부러 덜 받는다 → 화면에 보이는데도 건물이 비어 보인다. 끈다
          dynamicScreenSpaceError: false,
          ...(new URLSearchParams(window.location.search).get('dsse') ? { dynamicScreenSpaceError: true, dynamicScreenSpaceErrorDensity: 6e-4, dynamicScreenSpaceErrorFactor: Number(new URLSearchParams(window.location.search).get('dsse')) } : {}),
          // 외벽 사진을 조명 없이 그대로 보여 주므로 하늘빛 반사 계산은 쓰이지 않는다. 켜 두면 그 계산용 프로그램을 만드느라 첫 화면이 3초쯤 멈춘다
          environmentMapOptions: { enabled: false },
        };
        let tileset = await Cesium3DTileset.fromUrl(cityUrl, tilesetOptions);
        if (viewer.isDestroyed()) return;
        // 외벽 사진을 그대로 보여 준다. 기본 조명으로는 해를 등진 벽이 새까맣게 나온다 (사진에 이미 명암이 들어 있다)
        // 외벽 사진이 없는 건물(국토부 자료에 덩어리 모형만 있는 곳. 다산신도시 등)은 반투명한 흰 덩어리(241,241,241 · 불투명도 0.70)로 온다.
        // 그대로 두면 면이 구분되지 않는 유령 같은 흰 상자가 된다 → 불투명하게 하고 해 방향 명암만 넣어 덩어리의 모양(면·모서리)이 읽히게 한다.
        // 외벽 무늬·창은 지어내지 않는다: 사진이 없다는 사실은 민무늬 그대로 드러난다.
        // cond: 어떤 조각에 입힐지 (브이월드: 외벽 사진이 없는 흰 덩어리만 · 사내 자료로 채운 건물: 전부)
        const makeShader = (cond: string): CustomShader => new CustomShader({
          uniforms: {
            u_photo: { type: UniformType.SAMPLER_2D, value: new TextureUniform({ typedArray: new Uint8Array([0, 0, 0, 0]), width: 1, height: 1 }) },
            u_photoOrigin: { type: UniformType.VEC3, value: new Cartesian3(0, 0, 0) },
            u_photoEast: { type: UniformType.VEC3, value: new Cartesian3(1, 0, 0) },
            u_photoNorth: { type: UniformType.VEC3, value: new Cartesian3(0, 1, 0) },
            u_photoSize: { type: UniformType.FLOAT, value: 0 },
          },
          lightingModel: LightingModel.UNLIT,
          // 불투명 단계에서 그린다: 반투명 단계에서는 깊이를 쓰지 않아 건물 뒤쪽 면이 비쳐 보인다
          translucencyMode: CustomShaderTranslucencyMode.OPAQUE,
          fragmentShaderText: `
            void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
              if (${cond}) {
                vec3 p = fsInput.attributes.positionEC;
                vec3 n = normalize(cross(dFdx(p), dFdy(p)));
                float sun = max(dot(n, czm_lightDirectionEC), 0.0);
                float sky = 0.5 + 0.5 * dot(n, normalize(czm_normal3D * vec3(0.0, 0.0, 1.0)));
                vec3 base = vec3(0.86, 0.85, 0.82) * (0.40 + 0.48 * sun + 0.12 * sky);
                // 그 자리의 항공사진 화소 (지붕은 사진 그대로, 벽은 살짝 어둡게)
                vec3 d = p - u_photoOrigin;
                vec2 uv = vec2(dot(d, u_photoEast), -dot(d, u_photoNorth)) / max(u_photoSize, 1.0) + 0.5;
                if (u_photoSize > 0.0 && uv.x > 0.0 && uv.x < 1.0 && uv.y > 0.0 && uv.y < 1.0) {
                  vec4 photo = texture(u_photo, uv);
                  float up = abs(dot(n, normalize(cross(u_photoEast, u_photoNorth))));
                  if (photo.a > 0.5) {
                    // 벽: 사진 한 줄이 세로로 늘어지지 않게 둘레 12 m 를 고르게 섞고 채도를 낮춘다 (벽 사진 자료는 없다)
                    float o = 14.0 / u_photoSize;
                    vec3 around = (photo.rgb + texture(u_photo, uv + vec2(o, o)).rgb + texture(u_photo, uv + vec2(-o, o)).rgb + texture(u_photo, uv + vec2(o, -o)).rgb + texture(u_photo, uv + vec2(-o, -o)).rgb) / 5.0;
                    around = (around * 5.0 + texture(u_photo, uv + vec2(o, 0.0)).rgb + texture(u_photo, uv + vec2(-o, 0.0)).rgb + texture(u_photo, uv + vec2(0.0, o)).rgb + texture(u_photo, uv + vec2(0.0, -o)).rgb) / 9.0;
                    vec3 wall = mix(around, vec3(dot(around, vec3(0.299, 0.587, 0.114))), 0.8) * (0.55 + 0.4 * sun);
                    // 층 선: 벽에 2.9 m 마다 가는 선 (우리나라 공동주택의 흔한 층고. 건물마다 잰 값은 아니다). 멀리서는 자글거려 뺀다
                    float alt = dot(d, normalize(cross(u_photoEast, u_photoNorth)));
                    float slab = 1.0 - smoothstep(0.0, 0.07, fract(alt / 2.9));
                    wall *= 1.0 - 0.26 * slab * (1.0 - smoothstep(250.0, 700.0, length(p)));
                    base = mix(wall, photo.rgb, smoothstep(0.5, 0.9, up));
                  }
                }
                material.diffuse = base;
                material.alpha = 1.0;
              }
            }`,
        });
        const cityShader = makeShader('material.alpha > 0.62 && material.alpha < 0.78');
        const photoShaders = [cityShader];
        tileset.customShader = cityShader;
        attachRoofPhoto(viewer, photoShaders);
        // 브이월드에 없는 건물(새로 지은 아파트 등)은 사내 건물 자료(building_3d: 실제 바닥 모양과 높이)로 빈 자리만 채운다
        void Cesium3DTileset.fromUrl('/twin/buildings/tileset.json').then((fill) => {
          if (viewer.isDestroyed()) return;
          const fillShader = makeShader('true');
          fill.customShader = fillShader;
          photoShaders.push(fillShader);
          fill.shadows = ShadowMode.CAST_ONLY;
          fill.cullRequestsWhileMoving = false;
          fill.foveatedScreenSpaceError = false;
          viewer.scene.primitives.add(fill);
          extra.push(fill);
        }).catch((err: unknown) => console.warn('사내 건물 자료로 빈 자리를 채우지 못했습니다:', err));
        tileset.shadows = ShadowMode.CAST_ONLY;
        // 가림막 뒤에서는 받아서 펼치기만 한다. 보이지 않는 건물을 장면마다 그리면 장면이 0.1~0.4초씩 걸려 받는 일까지 늦어졌다
        if (onBuildings && document.body.dataset.mapReady !== '1' && new URLSearchParams(window.location.search).get('hide') !== '0') {
          tileset.preloadWhenHidden = true;
          tileset.show = false;
        }
        viewer.scene.primitives.add(tileset);
        onBuildings?.(tileset);
        // 원본 건물이 바뀌면 열려 있는 화면에도 반영한다: 새 목록을 뒤에서 다 받은 뒤에 바꿔 끼운다 (바뀌지 않은 조각은 저장된 것을 쓴다)
        if (firstRev && onBuildings) {
          let rev = firstRev;
          let swapping = false;
          window.setInterval(() => {
            if (swapping || viewer.isDestroyed() || document.hidden) return;
            void fetch(`${cityBase}area-rev${areaQuery}`).then((r) => r.json() as Promise<{ rev: string | null }>).then(async (r) => {
              if (!r.rev || r.rev === rev) return;
              swapping = true;
              const next = await Cesium3DTileset.fromUrl(`${cityUrl}${areaQuery ? '&' : '?'}r=${r.rev}`, tilesetOptions);
              const shader = makeShader('material.alpha > 0.62 && material.alpha < 0.78');
              photoShaders.push(shader);
              next.customShader = shader;
              next.shadows = ShadowMode.CAST_ONLY;
              next.maximumScreenSpaceError = tileset.maximumScreenSpaceError;
              const old = tileset;
              let swapped = false;
              const finish = (): void => {
                if (swapped || viewer.isDestroyed()) return;
                swapped = true;
                viewer.scene.primitives.remove(old);
                tileset = next;
                rev = r.rev as string;
                swapping = false;
                console.info('[화면] 바뀐 건물을 반영했습니다');
              };
              next.initialTilesLoaded.addEventListener(finish);
              window.setTimeout(finish, 30_000);
              viewer.scene.primitives.add(next);
            }).catch(() => { swapping = false; });
          }, 120_000);
        }
        return;
      } catch (err) {
        console.warn('실사 건물(브이월드)을 불러오지 못해 건물 상자로 대신합니다:', err);
      }
      if (!hasIonToken) return;
    } else if (mode !== 'osm') {
      try {
        const tileset = await createGooglePhotorealistic3DTileset({ onlyUsingWithGoogleGeocoder: true });
        if (viewer.isDestroyed()) return;
        viewer.scene.primitives.add(tileset);
        viewer.scene.globe.show = false; // 실사 3D 타일은 지형까지 포함한다
        if (mode === 'photo') return;
      } catch (err) {
        console.warn('실사 3D 타일을 불러오지 못해 건물 상자로 대신합니다:', err);
      }
    }
    try {
      const tileset = await createOsmBuildingsAsync({ defaultColor: Color.fromCssColorString('#e6e9ee') });
      if (viewer.isDestroyed()) return;
      // 건물 자료에는 겉면 사진이 없어 그대로 두면 흰 상자로 보인다.
      // 층·창 무늬를 계산해 입히고, 해 방향 음영만 얹는다 (기본 조명은 해를 등진 벽이 새까맣게 나온다).
      tileset.customShader = new CustomShader({
        lightingModel: LightingModel.UNLIT,
        fragmentShaderText: OSM_FACADE_SHADER,
      });
      // 그림자는 드리우기만 한다. 받게 하면 해를 등진 벽 전체가 그늘로 처리돼 건물이 시커멓게 나온다 (벽의 명암은 겉면 계산이 맡는다)
      tileset.shadows = ShadowMode.CAST_ONLY;
      viewer.scene.primitives.add(tileset);
    } catch (err) {
      console.warn('3D 건물 자료를 불러오지 못했습니다:', err);
    }
  };
  const next = tileQueue.then(run);
  tileQueue = next.catch(() => undefined);
  return next;
}

/** 그 지역의 오전 10시 반쯤 햇빛으로 맞춘다 (지형의 굴곡과 그림자가 잘 보이는 시간) */
export function setSunForLongitude(viewer: Viewer, lonDeg: number): void {
  const now = new Date();
  const utcHour = (((10.5 - lonDeg / 15) % 24) + 24) % 24;
  const date = new Date(Date.UTC(now.getUTCFullYear(), 4, 20, Math.floor(utcHour), Math.round((utcHour % 1) * 60)));
  viewer.clock.currentTime = JulianDate.fromDate(date);
}
