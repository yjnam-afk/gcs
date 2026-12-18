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
  Cartesian2,
  Credit,
  Cartesian3,
  TextureUniform,
  UniformType,
  CesiumTerrainProvider,
  UrlTemplateImageryProvider,
  Color,
  CustomShader,
  CustomShaderTranslucencyMode,
  LightingModel,
  createWorldTerrainAsync,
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
import { attachForest, seasonMonth } from './forestLayer';
import { applyWeather, WEATHER_EVENT } from '../render/weatherScene';
import { reportPerf } from './perfReport';
import { channel } from './channel';
import { calmShadow } from './calmShadow';
import { gentleTiles, handsOn, tuneJobs } from './hands';
import { distanceM } from '../core/geo';
import type { GeoPoint } from '../core/types';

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
  // 바닥: 항공사진 위에 재질 + 실측 도로 + 계절 숲 색을 서버가 한 장으로 합쳐 준다 (사진 속 건물·차가 땅에 눌려 붙어 보이지 않게).
  // 화면 효과에서 끄면 항공사진만 보인다. 보이지 않는 겹은 받지도 않는다
  const photo = LOCAL_DATA.imageryUrl ? viewer.imageryLayers.get(0) : null;
  let paint: ImageryLayer | null = null;
  const layGround = (): void => {
    if (viewer.isDestroyed() || !photo) return;
    const old = paint;
    paint = ImageryLayer.fromProviderAsync(channel(21, 60).then((side) => new UrlTemplateImageryProvider({ url: `${side}/twin/map/{z}/{x}/{y}.jpg?m=${seasonMonth()}&v=3`, minimumLevel: 6, maximumLevel: 18, rectangle: Rectangle.fromDegrees(124, 33, 132, 39), credit: new Credit('철도 선로 © OpenStreetMap contributors', true) })), {});
    paint.show = old?.show ?? true;
    viewer.imageryLayers.add(paint, 1);
    if (old) viewer.imageryLayers.remove(old, true);
    scene.requestRender();
  };
  const scene = viewer.scene;
  layGround();
  window.addEventListener('gcs-season', layGround);
  viewer.camera.percentageChanged = Math.min(viewer.camera.percentageChanged, 0.2);
  const hillshade = demSource
    ? viewer.imageryLayers.addImageryProvider(
        new UrlTemplateImageryProvider({ url: '/twin/hillshade/{z}/{x}/{y}.png?v=2', minimumLevel: 8, maximumLevel: 15, rectangle: Rectangle.fromDegrees(124, 33, 132, 39) }),
      )
    : null;
  // 도로명·지명 (조작하는 지도에만)
  const names = options.interactive && options.city !== false ? attachMapNames(viewer) : null;
  const roadUse = options.interactive ? attachRoadUse(viewer) : null;
  if (options.interactive) attachAirspace(viewer);
  const forest = options.interactive ? attachForest(viewer) : null;

  void getWorldTerrain().then((provider) => {
    if (provider && !viewer.isDestroyed()) viewer.scene.terrainProvider = provider;
  });

  // 그림자는 한 겹으로: 엔진 기본(네 겹)은 같은 건물을 네 번 더 그려 장면마다 2,700번 그린다 (그림자 없이는 730번).
  // 그만큼 장면 수가 줄고, 건물 조각은 장면마다 조금씩 처리되므로 건물이 그만큼 늦게 나타났다
  {
    const inner = scene as unknown as { shadowMap: ShadowMap & { destroy: () => void }; context: unknown; _shadowMapCamera: unknown };
    const single = ShadowMap as unknown as new (o: object) => ShadowMap & { destroy: () => void };
    const old = inner.shadowMap;
    inner.shadowMap = new single({ context: inner.context, lightCamera: inner._shadowMapCamera, enabled: false, numberOfCascades: 1 });
    old.destroy();
    calmShadow(inner.shadowMap);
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
    if (!viewer.isDestroyed()) viewer.targetFrameRate = viewer.canvas.clientWidth > 700 ? 20 : handsOn() ? 3 : calmRate;
  }, 200);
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
        // 시동이 걸려 있다고 늘 초당 30장을 그리면 가만히 떠 있기만 해도 그래픽 카드가 쉬지 못한다 (팬이 계속 돈다)
        // → 손을 대고 있을 때만 30장, 기체가 움직이면 15장, 제자리에 떠 있으면 4장, 다 내려와 있으면 2장
        const touched = now - lastInput < 3000;
        const flying = document.body.dataset.flying === '1';
        const moving = flying && document.body.dataset.moving !== '0';
        const busy = flying || touched;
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
            if ((p.show || p.preloadWhenHidden) && !p.tilesLoaded) loading = true;
          }
          if (now - lastProgress > 15_000 && now - lastInput > 15_000) loading = false;
        }
        const hands = options.interactive && handsOn(); // 끄는 동안에는 낼 수 있는 만큼 낸다 (손을 떼면 다시 30장)
        const rate = loading || hands ? 240 : calmRate;
        if (options.interactive && viewer.targetFrameRate !== rate) viewer.targetFrameRate = rate;
        const every = loading || hands ? 0 : busy ? (options.interactive ? (touched ? 33 : moving ? 66 : 250) : handsOn() ? 300 : moving ? 120 : 400) : 500;
        if (every === 500) restedAt.set(viewer, now); // 일부러 쉬는 중: 느린 장비로 잘못 알고 화질을 낮추지 않게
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
  scene.globe.maximumScreenSpaceError = 1.5;
  // 바닥 조각은 한 장면에 5 ms 어치만 처리된다 (엔진 기본값). 서버는 조각을 5~10 ms 에 주는데, 그것을 펼치는 일이 밀려
  // 지도를 옮길 때마다 5~10초, 처음 열고 선명해지기까지 15초가 걸렸다 → 많이 밀렸을 때는 몰아서, 조금일 때는 아껴서 처리한다
  if (options.interactive) {
    type Surface = { _loadQueueTimeSlice?: number; _tileLoadQueueHigh: unknown[]; _tileLoadQueueMedium: unknown[] };
    const burstMs = 24;
    tuneJobs(scene);
    scene.preUpdate.addEventListener(() => {
      const surface = (scene.globe as unknown as { _surface?: Surface })._surface;
      if (!surface || typeof surface._loadQueueTimeSlice !== 'number') return;
      const behind = surface._tileLoadQueueHigh.length + surface._tileLoadQueueMedium.length;
      surface._loadQueueTimeSlice = document.body.dataset.mapReady !== '1' ? burstMs : behind > 8 && !handsOn() ? burstMs : 5;
    });
  }
  if (options.interactive && options.city !== false) reportPerf(viewer);
  // 바닥을 화면보다 넓게 미리 깔아 둔다: 지도를 옮긴 뒤에 바닥이 흐렸다가 선명해지면 안 된다 (옮기기 전에 깔려 있어야 한다).
  // 손을 떼고 있는 동안에만, 카메라를 뒤로 물린 것처럼 더 넓은 범위의 조각을 같은 선명도로 받아 둔다.
  // 끄는 동안에는 새로 받지 않는다 (받아 펼치는 일이 끌기를 끊기게 한다) → 이미 받아 둔 둘레가 바로 나온다.
  // 재 보니 (김천 시내, 2초 동안 500 m 옮김): 흐린 조각 평균 1.8 → 0.3 개, 한 장 그리는 시간 37 → 25 ms
  if (options.interactive) {
    type Vis = (tile: unknown, frameState: { cullingVolume: unknown }, occluders: unknown) => number;
    type Provider = { computeTileVisibility: Vis };
    const surface = (scene.globe as unknown as { _surface?: { tileProvider?: Provider } })._surface;
    const provider = surface?.tileProvider;
    if (surface && provider && typeof provider.computeTileVisibility === 'function') {
      const usualVisible = provider.computeTileVisibility.bind(provider);
      let wide: unknown = null;
      const back = new Cartesian3();
      scene.preRender.addEventListener(() => {
        wide = null;
        if (document.body.dataset.mapReady !== '1' || handsOn()) return;
        const cam = viewer.camera;
        const height = Math.max(30, cam.positionCartographic.height);
        if (height > 60_000) return;
        const range = height / Math.max(0.25, Math.sin(-cam.pitch));
        // 높이 떠서 넓게 볼 때도 둘레를 깔아 둔다 (전에는 8 km 위에서는 하지 않아, 산을 넓게 보며 옮기면 바닥이 뒤늦게 깔렸다)
        const shift = Math.min(Math.max(3000, height * 0.5), range * 1.2);
        Cartesian3.multiplyByScalar(cam.directionWC, -shift, back);
        Cartesian3.add(cam.positionWC, back, back);
        wide = cam.frustum.clone().computeCullingVolume(back, cam.directionWC, cam.upWC);
      });
      provider.computeTileVisibility = (tile, frameState, occluders) => {
        if (!wide) return usualVisible(tile, frameState, occluders);
        const keep = frameState.cullingVolume;
        frameState.cullingVolume = wide;
        try { return usualVisible(tile, frameState, occluders); } finally { frameState.cullingVolume = keep; }
      };
      // 둘레 조각을 그리기에서 빼지는 않는다: 아직 못 받은 조각을 빼면 엔진이 빈자리를 메우다가 멈춘다 (화면 밖이라 그래픽 카드가 잘라 낸다. 손을 뗀 동안만이라 부담이 작다)
    }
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
    window.setTimeout(() => { if (!viewer.isDestroyed()) { scene.globe.preloadAncestors = true; scene.globe.preloadSiblings = true; scene.requestRender(); } }, 4000);
    // 한 번 받은 바닥을 오래 쥐고 있는다 (기본 100조각이면 조금만 움직여도 버리고 다시 받는다)
    // 둘레까지 쥐고 있어야 하므로 넉넉히 잡는다
    scene.globe.tileCacheSize = 1500;
  }, { once: true });
  scene.globe.depthTestAgainstTerrain = true;
  scene.screenSpaceCameraController.enableInputs = options.interactive;
  // 더블클릭으로 개체를 추적하는 기본 동작은 끈다 (추적은 화면의 버튼으로만)
  viewer.cesiumWidget.screenSpaceEventHandler.removeInputAction(3 /* LEFT_DOUBLE_CLICK */);
  // ----- 디지털 트윈답게: 3D 건물, 햇빛, 그림자, 대기 -----
  // 지도는 원래 모습(위성 사진 + 3D Tiles 건물)이 기본. 실사 트윈은 「디지털 트윈」 창의 Unity 화면
  if (options.city !== false) {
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
    applyRenderSettings(viewer, options.interactive ? { ...s, shadows: s.shadows && !noShadows.has(viewer) } : { ...s, ssao: false, hdr: false, shadows: false, showFps: false });
    applyWeather(viewer, !!options.interactive);
    if (hillshade) hillshade.show = s.hillshade;
    if (paint && photo) { paint.show = s.paintGround; photo.show = !s.paintGround; }
    forest?.setVisible(!s.paintGround); // 합친 바닥에는 숲 색이 이미 들어 있다
    names?.setVisible(s.mapNames);
    roadUse?.setVisible(s.roadUse);
  };
  applyLook();
  if (options.look !== false) {
    onRenderSettingsChange(applyLook);
    window.addEventListener(WEATHER_EVENT, applyLook);
  }
  // 해 위치가 실제 시각을 따를 때 낮·밤 전환을 놓치지 않게 가끔 다시 맞춘다
  if (options.look !== false) window.setInterval(applyLook, 2 * 60 * 1000); // 해 뜰 녘 · 해 질 녘의 밝기가 계단지지 않게
  // 작은 화면은 일부러 초당 8장으로 그린다: 느린 것으로 잘못 알고 화질을 낮추지 않게 큰 지도만 본다
  if (options.adaptive !== false && options.interactive) watchFrameRate(viewer);
  return viewer;
}

/**
 * 그래픽 성능이 낮은 장비(노트북 내장 그래픽 등)에서 화면이 끊기거나 깨져 보이지 않게,
 * 초당 장면 수가 낮게 이어지면 화질을 한 단계씩 낮춘다. 한 번 낮춘 것은 그 창에서 유지한다.
 *  1단계: 먼 건물·바닥을 조금 거칠게 (대개 느린 것은 그래픽 카드가 아니라 조각 수다)  2단계: 그리는 해상도를 화면 배율 1배로
 *  3단계: 해상도 75%·계단 현상 보정 끔  4단계: 그림자 끔
 */
const LOW_FPS = 18;
/** 화면이 일부러 쉰(초당 2회) 마지막 시각 */
const restedAt = new WeakMap<Viewer, number>();
/** 느려서 그림자를 끈 화면: 화면 효과 설정이 다시 적용돼도 켜지 않는다 */
const noShadows = new WeakSet<Viewer>();
/** 지금 쓰는 건물 품질 (느린 장비에서 한 번 낮추면 새로 받는 벌에도 쓴다) */
const reduced = { sse: 0 };
function watchFrameRate(viewer: Viewer): void {
  /** 새 건물 조각을 펼치는 중인가: 그동안 느린 것은 장비 탓이 아니다 */
  const unpacking = (): boolean => {
    for (let i = 0; i < viewer.scene.primitives.length; i += 1) {
      const p = viewer.scene.primitives.get(i) as unknown;
      if (p instanceof Cesium3DTileset && ((p as unknown as { _processingQueue?: unknown[] })._processingQueue?.length ?? 0) > 4) return true;
    }
    return false;
  };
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
    const rested = (restedAt.get(viewer) ?? -1) >= windowStart;
    frames = 0;
    windowStart = now;
    // 가려진 창은 브라우저가 일부러 느리게 그리므로 세지 않는다. 처음 몇 초(자료를 받는 중)도 느리다
    if (rested || document.hidden || elapsed > 6000 || now < readyAt + 12000 || !viewer.scene.globe.tilesLoaded || unpacking()) {
      lowWindows = 0;
      return;
    }
    lowWindows = fps < LOW_FPS ? lowWindows + 1 : 0;
    if (lowWindows < 2 || level >= 4) return;
    lowWindows = 0;
    level += 1;
    if (level === 1) {
      reduced.sse = CITY_SSE * 1.5;
      for (let i = 0; i < viewer.scene.primitives.length; i += 1) {
        const p = viewer.scene.primitives.get(i) as unknown;
        if (p instanceof Cesium3DTileset && p.maximumScreenSpaceError === CITY_SSE) p.maximumScreenSpaceError = reduced.sse;
      }
      viewer.scene.globe.maximumScreenSpaceError = 2.2;
    } else if (level === 2) {
      viewer.resolutionScale = Math.min(viewer.resolutionScale, 1 / dpr);
    } else if (level === 3) {
      // 해상도만 낮춘다 (셰이더를 다시 만들지 않는다)
      viewer.resolutionScale *= 0.75;
      viewer.scene.msaaSamples = 1;
    } else {
      // 마지막 수단: 그림자 끔. 셰이더를 한 번 다시 만든다
      noShadows.add(viewer);
      viewer.shadows = false;
    }
    console.info(`화면이 느려 화질을 ${level}단계 낮췄습니다 (초당 ${fps.toFixed(0)}장)`);
  });
}

let tileQueue: Promise<unknown> = Promise.resolve();

/**
 * 지도 위 가림막. 바닥 조각이 다 오고 건물의 첫 화면 분량이 다 오면 한 번에 걷는다 (길어도 25초).
 * buildings(tileset) 으로 건물 묶음을 알려 주고, 건물이 없으면 buildings(null).
 */
/** 건물 품질 (화면 오차, 작을수록 곱다) */
const CITY_SSE = 24;
/** 건물에 쓸 메모리 (MB). 외장 그래픽이면 넉넉히, 노트북 내장 그래픽이면 작게 */
function cityCacheMb(viewer: Viewer): number {
  const gl = viewer.canvas.getContext('webgl2');
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  const name = gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : '';
  // 건물을 쥐고 있는 양. 많이 쥘수록 돌아왔을 때 바로 보이지만, PC 메모리가 모자라면 화면 전체가 느려진다 (16 GB PC 에서 2000 MB 는 과했다)
  const ramGb = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;
  if (ramGb <= 4) return 500;
  return /NVIDIA|GeForce|Quadro|RTX|Radeon (RX|Pro)/i.test(name) ? 1300 : 800;
}
/**
 * 바닥 사진을 한꺼번에 몇 장까지 요청할지.
 * 서버는 한 장을 5~10 ms 에 주지만, 받은 것을 푸는 일은 장면 사이의 틈에만 끼어들 수 있어 한 묶음이 네댓 장면씩 걸린다.
 * 24장씩 묶으면 지도를 옮길 때마다 5초 넘게 걸렸고, 120장이면 3~4초다 (실측).
 * 회선이 느리면 줄인다: 지도를 옮긴 뒤에도 지나간 자리의 요청이 앞을 막지 않게, 1초 안에 받을 만큼만 내보낸다 (브라우저는 주소마다 6개씩 받는다)
 */
const GROUND_REQUESTS = 120;
function tuneGroundRequests(): void {
  const most = GROUND_REQUESTS;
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
      if (!e.transferSize || !/\/twin\/(map|ground|hillshade)\//.test(e.name)) continue;
      recent.push(e.responseEnd - e.requestStart);
    }
    if (recent.length < 12) return;
    recent.splice(0, Math.max(0, recent.length - 40));
    const mid = [...recent].sort((a, b) => a - b)[recent.length >> 1];
    apply(Math.round(Math.min(most, Math.max(18, 6000 / Math.max(1, mid)))));
  }).observe({ type: 'resource' });
}

/** 큰 지도의 빈자리를 채우는 사내 건물 (가림막은 이것까지 다 와야 걷는다) */
let extra: Cesium3DTileset | null = null;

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
  // 화면을 그림으로 옮겨 담는 일은 한 번에 수십 ms 가 든다: 움직임이 멎고 3초 뒤에 한 번만 (따라가는 중에는 1분에 한 번)
  let captureTimer = 0;
  let capturedAt = 0;
  viewer.camera.moveEnd.addEventListener(() => {
    window.clearTimeout(captureTimer);
    captureTimer = window.setTimeout(() => {
      if (document.body.dataset.flying === '1' && performance.now() - capturedAt < 60_000) return;
      capturedAt = performance.now();
      capture();
    }, 3000);
  });
  window.addEventListener('gcs-map-ready', () => { window.setTimeout(capture, 3000); }, { once: true });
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
  const timer = window.setInterval(() => {
    const t = performance.now() - started;
    if (viewer.isDestroyed()) { window.clearInterval(timer); el.remove(); return; }
    // 바닥: 조각이 다 왔다는 신호가 1초 이어져야 믿는다 (시점이 기체로 옮겨 가는 순간에는 잠깐 다 온 것처럼 보인다)
    calm = viewer.scene.globe.tilesLoaded && t > 2500 ? calm + 1 : 0;
    if (calm >= 5 && !groundAt) groundAt = t;
    // 건물: 시점이 현장에 닿기 전에는 받을 것이 없어 '다 받음'으로 보인다 → 바닥이 다 온 뒤의 상태만 믿는다
    // 빈자리를 채우는 사내 건물까지 다 와야 연다 (연 뒤에 건물이 솟아나지 않게)
    if (city && !city.isDestroyed()) buildingsDone = calm >= 1 && city.tilesLoaded && (!extra || extra.isDestroyed() || extra.tilesLoaded);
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
    }
  }, 100);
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

/**
 * 건물 겉면. 외벽 사진은 조명 없이 그대로 보여 준다 (기본 조명으로는 해를 등진 벽이 새까맣다. 사진에 이미 명암이 들어 있다).
 * 외벽 사진이 없는 건물(국토부 자료에 덩어리 모형만 있는 곳. 다산신도시 등)은 반투명한 흰 덩어리(241,241,241 · 불투명도 0.70)로 온다.
 * 그대로 두면 면이 구분되지 않는 유령 같은 흰 상자가 된다 → 불투명하게 하고 해 방향 명암만 넣어 덩어리의 모양(면·모서리)이 읽히게 한다.
 * 외벽 무늬·창은 지어내지 않는다: 사진이 없다는 사실은 민무늬 그대로 드러난다.
 * cond: 어떤 조각에 입힐지 (브이월드: 외벽 사진이 없는 흰 덩어리만 · 사내 자료로 채운 건물: 전부)
 */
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
const WHITE_BLOCK = 'material.alpha > 0.62 && material.alpha < 0.78';

/**
 * 건물 한 벌을 관리한다: 자리를 옮기거나 원본이 바뀌거나 못 받은 조각이 있으면, 새 벌을 뒤에서 다 받은 뒤에 바꿔 끼운다.
 * (옛 건물을 먼저 치우면 도시가 통째로 사라졌다가 다시 차오른다)
 */
class CityLayer {
  current: Cesium3DTileset | null = null;
  private url = '';
  private swapping = false;
  /** 지금 벌에서 받지 못한 조각 수와 마지막으로 실패한 시각 */
  failed = 0;
  private failedAt = 0;
  private retries = 0;
  private readonly viewer: Viewer;
  private readonly cond: string;
  private readonly shaders: CustomShader[];
  private readonly options: Cesium3DTileset.ConstructorOptions;

  constructor(viewer: Viewer, cond: string, shaders: CustomShader[], options: Cesium3DTileset.ConstructorOptions) {
    this.viewer = viewer;
    this.cond = cond;
    this.shaders = shaders;
    this.options = options;
  }

  private async open(url: string): Promise<Cesium3DTileset> {
    const t = await Cesium3DTileset.fromUrl(url, this.options);
    if (reduced.sse && this.options.maximumScreenSpaceError === CITY_SSE) t.maximumScreenSpaceError = reduced.sse;
    const shader = makeShader(this.cond);
    t.customShader = shader;
    lightCounters(t);
    gentleTiles(t);
    this.shaders.push(shader);
    // 그림자는 드리우기만 한다. 받게 하면 해를 등진 벽 전체가 그늘로 처리돼 건물이 시커멓게 나온다
    t.shadows = ShadowMode.CAST_ONLY;
    t.tileFailed.addEventListener(() => {
      if (t !== this.current) return;
      this.failed += 1;
      this.failedAt = performance.now();
      showMissing();
    });
    return t;
  }

  private close(t: Cesium3DTileset): void {
    const i = this.shaders.indexOf(t.customShader as CustomShader);
    if (i >= 0) this.shaders.splice(i, 1);
    this.viewer.scene.primitives.remove(t);
  }

  /** 처음 올린다. hidden 이면 받아서 펼치기만 한다 (가림막 뒤에서 건물을 장면마다 그리면 받는 일까지 늦어진다) */
  async start(url: string, hidden: boolean): Promise<Cesium3DTileset | null> {
    const t = await this.open(url);
    if (this.viewer.isDestroyed()) return null;
    if (hidden) { t.preloadWhenHidden = true; t.show = false; }
    this.viewer.scene.primitives.add(t);
    this.current = t;
    this.url = url;
    return t;
  }

  /** 새 벌을 뒤에서 받아 바꿔 끼운다. 1분 안에 다 오지 않으면 그만두고 지금 것을 그대로 둔다 */
  async swap(url: string, hideOld = false): Promise<boolean> {
    if (this.swapping || this.viewer.isDestroyed()) return false;
    this.swapping = true;
    let next: Cesium3DTileset | null = null;
    const old = this.current;
    const oldShown = old?.show ?? false;
    try {
      if (hideOld && old) { old.show = false; old.preloadWhenHidden = false; }
      next = await this.open(url);
      if (this.viewer.isDestroyed()) return false;
      next.preloadWhenHidden = true;
      next.show = false;
      this.viewer.scene.primitives.add(next);
      const until = performance.now() + 60_000;
      let calm = 0;
      while (calm < 3) {
        await new Promise((r) => window.setTimeout(r, 400));
        if (this.viewer.isDestroyed()) return false;
        if (performance.now() > until) { this.close(next); return false; }
        calm = next.tilesLoaded ? calm + 1 : 0;
      }
      next.show = true;
      if (this.current) this.close(this.current);
      this.current = next;
      this.url = url;
      this.failed = 0;
      showMissing();
      this.viewer.scene.requestRender();
      return true;
    } catch (err) {
      console.warn('건물을 새로 받지 못했습니다 (지금 것을 그대로 둡니다):', err);
      if (next && !this.viewer.isDestroyed()) this.close(next);
      return false;
    } finally {
      // 바꾸지 못했으면 숨겨 둔 옛 것을 다시 보인다
      if (hideOld && old && this.current === old && !this.viewer.isDestroyed()) old.show = oldShown;
      this.swapping = false;
    }
  }

  /** 못 받은 조각이 있으면 실패가 멎고 20초 뒤 다시 받는다 (엔진은 한 번 실패한 조각을 다시 묻지 않는다). 거듭 실패하면 간격을 늘린다 */
  async heal(): Promise<void> {
    if (!this.failed || performance.now() - this.failedAt < 20_000 * 2 ** Math.min(this.retries, 4)) return;
    this.retries += 1;
    if (await this.swap(this.url) && !this.failed) this.retries = 0;
    else this.failedAt = performance.now();
  }
}

/**
 * 엔진은 건물 묶음의 집계를 장면마다 세 번씩 통째로 베끼는데, 그 안에 사진 수백 장의 번호표가 들어 있다 (장면의 3~5 %).
 * 베낀 쪽에서는 번호표를 쓰지 않으므로, 베낄 때만 비어 보이게 한다
 */
function lightCounters(t: Cesium3DTileset): void {
  const st = (t as unknown as { _statistics?: { texturesReferenceCounterById?: object } })._statistics;
  if (st?.texturesReferenceCounterById) st.texturesReferenceCounterById = new Proxy({}, { ownKeys: () => [] });
}

const layers: CityLayer[] = [];
let cityDown = false;
/** 건물이 덜 온 것을 화면에 알린다: 빈 땅으로 보이는 것이 정말 빈 땅인지 자료를 못 받은 것인지 알 수 있어야 한다 */
function showMissing(): void {
  const n = layers.reduce((sum, l) => sum + l.failed, 0);
  let el = document.querySelector<HTMLElement>('.map-missing');
  if (!n && !cityDown) { el?.remove(); return; }
  if (!el) {
    el = document.createElement('div');
    el.className = 'map-missing';
    document.body.append(el);
  }
  el.textContent = cityDown ? '건물을 받지 못함 · 다시 받는 중' : '건물 일부를 받지 못함 · 다시 받는 중';
}

/**
 * 건물을 올린다: 브이월드 3차원 입체모형(국토부, 실사 외벽) + 거기 없는 건물은 사내 건물 자료(실제 바닥 모양·높이).
 * 받지 못하면 다른 자료의 상자나 지어낸 무늬로 대신하지 않고, 못 받았다고 알린 뒤 다시 받는다.
 */
function addCityTiles(viewer: Viewer, onBuildings?: (t: Cesium3DTileset | null) => void): Promise<void> {
  const run = async (): Promise<void> => {
    if (viewer.isDestroyed()) return;
    if (LOCAL_DATA.buildingsUrl) {
      // 사내 건물 3D Tiles 가 있으면 그것만 쓴다
      const tileset = await Cesium3DTileset.fromUrl(LOCAL_DATA.buildingsUrl);
      if (viewer.isDestroyed()) return;
      tileset.shadows = ShadowMode.CAST_ONLY;
      viewer.scene.primitives.add(tileset);
      return;
    }
    tuneGroundRequests();
    if (new URLSearchParams(window.location.search).get('debug') === '1') (window as unknown as { __gcsRequests?: unknown }).__gcsRequests = RequestScheduler;
    const options: Cesium3DTileset.ConstructorOptions = {
      // 건물 품질은 처음부터 끝까지 하나로 고정한다. 처음에 거칠게 받거나 움직일 때 낮추면 건물 모양이 바뀌며 튀어나온다
      maximumScreenSpaceError: CITY_SSE,
      cacheBytes: cityCacheMb(viewer) * 1024 * 1024,
      // 엔진 기본값은 시점이 움직이는 동안 가장자리·작은 조각의 요청을 미룬다. 드론을 따라가면 시점이 늘 움직여 건물이 끝내 안 왔다
      cullRequestsWhileMoving: false,
      // 거친 단계를 차례로 다 받지 않고 필요한 단계로 건너뛴다 (받는 양이 약 30 % 준다)
      skipLevelOfDetail: true,
      foveatedScreenSpaceError: false,
      // 기본값(켜짐)이면 낮게 기울여 볼 때 먼 쪽 건물을 일부러 덜 받는다 → 화면에 보이는데도 건물이 비어 보인다. 끈다
      dynamicScreenSpaceError: false,
      // 조각마다 아래 조각까지 화면 안인지 거듭 따지는 검사: 조각이 많은 도심에서는 덜 그리는 것보다 따지는 데 더 든다 (장면의 10 %)
      cullWithChildrenBounds: false,
      // 외벽 사진을 조명 없이 그대로 보여 주므로 하늘빛 반사 계산은 쓰이지 않는다. 켜 두면 그 계산용 프로그램을 만드느라 첫 화면이 3초쯤 멈춘다
      environmentMapOptions: { enabled: false },
    };
    const shaders: CustomShader[] = [];
    attachRoofPhoto(viewer, shaders);
    // 건물은 전용 통로(포트 +20)로 받는다: 바닥 타일과 요청 자리를 다투지 않는다. 통로가 없으면(개발 서버 등) 같은 주소로 받는다
    const base = `${await channel(20)}/twin/vworld3d/`;
    // 자리는 주소의 길에 적는다. ?lon= 으로 적으면 엔진이 그 꼬리를 건물 조각 주소마다 붙여, 자리를 옮길 때마다 저장해 둔 조각을 두고 새로 받는다
    const at = lastPlace() ?? await Promise.race([firstPlace, new Promise<null>((r) => window.setTimeout(() => r(null), 2500))]);
    const areaBase = at ? `${base}area/${at.lonDeg.toFixed(2)}_${at.latDeg.toFixed(2)}/` : null;
    // 지금 쓰는 합친 목록의 자리. 보는 곳이 멀어지면 그 자리 것으로 바꿔 끼운다 (아래 followCity)
    let areaNow = areaBase;
    const askRev = (ms: number): Promise<string | null> => areaNow
      ? fetch(`${areaNow}area-rev`, { signal: AbortSignal.timeout(ms) }).then((r) => r.json() as Promise<{ rev: string | null }>).then((r) => r.rev, () => null)
      : Promise.resolve(null);
    // 미리 합쳐 둔 구역 목록이 있으면 그것으로 연다 (원본은 목록 수백 개·조각 10만 개를 매번 다시 읽어야 한다)
    let rev = await askRev(3000);
    let hidden = !!onBuildings;
    const city = new CityLayer(viewer, WHITE_BLOCK, shaders, options);
    for (let wait = 5000; ; wait = Math.min(60_000, wait * 2)) {
      try {
        const t = await city.start(rev && areaBase ? `${areaBase}area-${rev}.json` : `${base}LoDALL.json`, hidden && document.body.dataset.mapReady !== '1');
        if (!t) return;
        cityDown = false;
        showMissing();
        onBuildings?.(t);
        break;
      } catch (err) {
        console.warn('실사 건물(브이월드)을 받지 못했습니다:', err);
        if (viewer.isDestroyed()) return;
        cityDown = true;
        showMissing();
        hidden = false;
        onBuildings?.(null); // 가림막이 건물을 기다리지 않게 한다 (지도부터 쓸 수 있게)
        await new Promise((r) => window.setTimeout(r, wait));
      }
    }
    layers.push(city);

    // 브이월드에 없는 건물(새로 지은 아파트 등)은 사내 건물 자료로 빈 자리만 채운다. 둘레 3 km 씩이라, 보는 곳이 옮겨 가면 따라 옮긴다
    const fill = new CityLayer(viewer, 'true', shaders, { cullRequestsWhileMoving: false, foveatedScreenSpaceError: false });
    layers.push(fill);
    let centre: GeoPoint | null = null;
    const fillUrl = (p: GeoPoint): string => `/twin/buildings/at/${p.lonDeg.toFixed(2)}_${p.latDeg.toFixed(2)}/tileset.json`;
    const follow = async (p: GeoPoint | null): Promise<void> => {
      if (!p || !inKorea(p) || (centre && distanceM(centre, p) < 1500)) return;
      const before = centre;
      centre = p;
      const ok = fill.current ? await fill.swap(fillUrl(p)) : await fill.start(fillUrl(p), false).then((t) => { if (t) extra = t; return !!t; }, () => false);
      if (fill.current) extra = fill.current;
      if (!ok) centre = before; // 다음에 다시
    };
    void follow(at ?? lookingAt(viewer));
    // 합쳐 둔 건물 목록은 한 자리 둘레 8 km 뿐이다. 전에는 처음 연 자리 것만 계속 써서, 10 km 만 옮겨도 원본 목록을
    // 한 단계씩 따라 내려가며 받느라 건물이 15~20초 동안 하나씩 튀어나왔다 → 옮긴 자리의 합친 목록을 뒤에서 다 받아 한 번에 바꿔 끼운다
    let cityAt: GeoPoint | null = rev ? at : null;
    let cityBusy = false;
    const followCity = async (p: GeoPoint | null): Promise<void> => {
      if (!p || !inKorea(p) || cityBusy || !city.current) return;
      const far = cityAt ? distanceM(cityAt, p) : Number.POSITIVE_INFINITY;
      if (far < 5000) return;
      cityBusy = true;
      try {
        const next = `${base}area/${p.lonDeg.toFixed(2)}_${p.latDeg.toFixed(2)}/`;
        const r = await fetch(`${next}area-rev`, { signal: AbortSignal.timeout(5000) }).then((x) => x.json() as Promise<{ rev: string | null }>).then((x) => x.rev, () => null);
        if (!r) return; // 그 자리 목록을 서버가 아직 합치는 중: 다음 번에 다시 묻는다
        // 아주 멀리 옮겼으면 옛 자리 건물은 어차피 화면에 없다: 하나씩 차오르지 않게 숨겨 두고 다 되면 한 번에 보인다
        if (await city.swap(`${next}area-${r}.json`, cityAt !== null && far > 8000)) { cityAt = p; areaNow = next; rev = r; }
      } finally {
        cityBusy = false;
      }
    };
    // 옮기기를 멈추면 바로 살핀다 (4초마다 도는 것만 기다리면 그동안 옛 목록으로 하나씩 차오른다)
    viewer.camera.moveEnd.addEventListener(() => { if (!viewer.isDestroyed()) void followCity(lookingAt(viewer)); });
    const timer = window.setInterval(() => {
      if (viewer.isDestroyed()) { window.clearInterval(timer); return; }
      if (document.hidden) return;
      void follow(lookingAt(viewer));
      void followCity(lookingAt(viewer));
      for (const l of layers) void l.heal();
    }, 4000);

    // 원본 건물이 바뀌면 열려 있는 화면에도 반영한다 (바뀌지 않은 조각은 저장된 것을 쓴다)
    if (onBuildings) window.setInterval(() => {
      if (viewer.isDestroyed() || document.hidden || !rev || !areaNow || cityBusy) return;
      const asked = areaNow;
      void askRev(10_000).then(async (now) => {
        if (!now || now === rev || asked !== areaNow || !(await city.swap(`${asked}area-${now}.json`))) return;
        rev = now;
        console.info('[화면] 바뀐 건물을 반영했습니다');
      });
    }, 120_000);
  };
  const next = tileQueue.then(run);
  tileQueue = next.catch((err: unknown) => console.warn('건물을 올리지 못했습니다:', err));
  return next;
}

/** 처음 여는 브라우저에는 지난번 자리가 없다: 기체가 있는 자리를 기다려 그곳의 합쳐 둔 건물 목록으로 연다 (원본 목록은 훨씬 느리다) */
let tellFirst: (p: GeoPoint) => void = () => undefined;
const firstPlace = new Promise<GeoPoint>((r) => { tellFirst = r; });
export const placeKnown = (p: GeoPoint): void => { if (inKorea(p)) tellFirst({ lonDeg: p.lonDeg, latDeg: p.latDeg }); };

const inKorea = (p: GeoPoint): boolean => p.lonDeg > 123 && p.lonDeg < 133 && p.latDeg > 32 && p.latDeg < 40;
/** 지난번에 보던 자리 */
function lastPlace(): GeoPoint | null {
  try {
    const c = JSON.parse(window.localStorage.getItem('gcs-last-cam') ?? 'null') as { lon: number; lat: number } | null;
    const p = c ? { lonDeg: c.lon, latDeg: c.lat } : null;
    return p && inKorea(p) ? p : null;
  } catch { return null; }
}
/** 지금 보는 자리 (화면 가운데가 땅에 닿는 점). 너무 높아 건물이 보이지 않으면 null */
function lookingAt(viewer: Viewer): GeoPoint | null {
  const c = viewer.camera.positionCartographic;
  if (c.height > 8000) return null;
  const hit = viewer.camera.pickEllipsoid(new Cartesian2(viewer.canvas.clientWidth / 2, viewer.canvas.clientHeight / 2));
  const at = hit ? Cartographic.fromCartesian(hit) : c;
  const p = { lonDeg: CesiumMath.toDegrees(at.longitude), latDeg: CesiumMath.toDegrees(at.latitude) };
  const under = { lonDeg: CesiumMath.toDegrees(c.longitude), latDeg: CesiumMath.toDegrees(c.latitude) };
  // 낮게 기울여 보면 화면 가운데가 수십 km 밖이다: 그때는 카메라 둘레
  return distanceM(p, under) > 3000 ? under : p;
}
