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
  CesiumTerrainProvider,
  UrlTemplateImageryProvider,
  Color,
  createGooglePhotorealistic3DTileset,
  createOsmBuildingsAsync,
  CustomShader,
  LightingModel,
  createWorldTerrainAsync,
  JulianDate,
  ShadowMode,
  GridImageryProvider,
  ImageryLayer,
  Ion,
  TileMapServiceImageryProvider,
  Viewer,
  type TerrainProvider,
} from 'cesium';
import 'cesium/Build/Cesium/Widgets/widgets.css';
import { createDemTerrainProvider, DemSource } from './demTerrain';
import { applyRenderSettings, loadRenderSettings, onRenderSettingsChange } from '../render/lighting';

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
    msaaSamples: 4,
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
      ? new ImageryLayer(new UrlTemplateImageryProvider({ url: LOCAL_DATA.imageryUrl, maximumLevel: 19 }))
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

  void getWorldTerrain().then((provider) => {
    if (provider && !viewer.isDestroyed()) viewer.scene.terrainProvider = provider;
  });

  const scene = viewer.scene;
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
  scene.globe.tileLoadProgressEvent.addEventListener((queued: number) => {
    loading.classList.toggle('visible', queued > 12);
    if (queued > 12) loading.textContent = `지도 자료를 받는 중… (남은 조각 ${queued})`;
  });
  // 고해상도 화면에서 흐려지지 않게 실제 픽셀 수로 그린다 (너무 무거워지지 않게 2배까지만)
  viewer.useBrowserRecommendedResolution = false;
  viewer.resolutionScale = Math.min(1, 2 / (window.devicePixelRatio || 1));
  scene.globe.maximumScreenSpaceError = 1.5;
  scene.globe.depthTestAgainstTerrain = true;
  scene.screenSpaceCameraController.enableInputs = options.interactive;
  // 더블클릭으로 개체를 추적하는 기본 동작은 끈다 (추적은 화면의 버튼으로만)
  viewer.cesiumWidget.screenSpaceEventHandler.removeInputAction(3 /* LEFT_DOUBLE_CLICK */);
  // ----- 디지털 트윈답게: 3D 건물, 햇빛, 그림자, 대기 -----
  if (options.city !== false && (hasIonToken || LOCAL_DATA.buildingsUrl)) void addCityTiles(viewer);
  // 조명·대기·그림자·후처리는 화면 효과 설정을 따른다 (지도 왼쪽의 "화면 효과"에서 하나씩 켜고 끈다)
  // 작은 기체 시점 창은 가볍게: 구석 그늘(SSAO)·HDR 을 빼고 그림자 해상도를 낮춘다
  const applyLook = (): void => {
    if (viewer.isDestroyed()) return;
    const s = loadRenderSettings();
    // 기체 시점 창은 HDR 을 쓰지 않는다 (작은 창이라 차이가 거의 없고 가볍다)
    applyRenderSettings(viewer, options.interactive ? s : { ...s, ssao: false, hdr: false });
    if (!options.interactive) viewer.shadowMap.size = 2048;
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
 *  1단계: 그리는 해상도를 화면 배율 1배로  2단계: 그림자 간소화·계단 현상 보정 끔  3단계: 해상도 75%·그림자 끔
 */
const LOW_FPS = 18;
function watchFrameRate(viewer: Viewer): void {
  let frames = 0;
  let windowStart = performance.now();
  let lowWindows = 0;
  let level = 0;
  const dpr = window.devicePixelRatio || 1;
  viewer.scene.postRender.addEventListener(() => {
    frames += 1;
    const now = performance.now();
    const elapsed = now - windowStart;
    if (elapsed < 3000) return;
    const fps = (frames * 1000) / elapsed;
    frames = 0;
    windowStart = now;
    // 가려진 창은 브라우저가 일부러 느리게 그리므로 세지 않는다. 처음 몇 초(자료를 받는 중)도 느리다
    if (document.hidden || elapsed > 6000 || now < 15000) {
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
      viewer.shadowMap.softShadows = false;
      viewer.shadowMap.size = 1024;
      viewer.scene.msaaSamples = 1;
    } else {
      viewer.resolutionScale *= 0.75;
      viewer.shadows = false;
    }
    console.info(`화면이 느려 화질을 ${level}단계 낮췄습니다 (초당 ${fps.toFixed(0)}장)`);
  });
}

/**
 * 도시 3D 자료를 올린다.
 *  - 기본(`osm`): 지형 + 위성 사진 위에 건물 입체(OpenStreetMap).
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

function addCityTiles(viewer: Viewer): Promise<void> {
  const mode = new URLSearchParams(window.location.search).get('tiles') ?? 'osm';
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
    if (mode !== 'osm') {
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
