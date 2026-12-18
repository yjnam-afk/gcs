/**
 * 기상을 화면에 옮긴다: 구름양 → 햇빛 세기 · 그림자 짙기, 시정 → 안개, 강수 → 비·눈.
 * 값은 받은 기상 자료 그대로 쓰고(core/weather), 여기서는 그 값을 화면 세기로 바꾸는 규칙만 둔다.
 * 자료가 없으면 아무것도 바꾸지 않는다 (맑은 날로 꾸미지 않고, 설정 창의 값 그대로).
 */
import type { Viewer } from 'cesium';
import type { Weather } from '../core/weather';

export const WEATHER_EVENT = 'gcs-scene-weather';
let now: Weather | null = null;

/** 시험용: 주소에 ?wx=rain|snow|fog 를 붙이면 그 날씨로 그려 본다 (실제 자료가 아니다. 화면 확인에만 쓴다) */
const forced = ((): Weather | null => {
  const k = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('wx');
  if (k !== 'rain' && k !== 'snow' && k !== 'fog') return null;
  const snowDepthM = k === 'snow' ? 0.08 : 0;
  return { source: '시험', at: '', tempC: k === 'snow' ? -3 : 8, rainMm: k === 'fog' ? 0 : 2, cloudPct: 100, windMs: 3, windFromDeg: 0, gustMs: 5, wind80Ms: null, wind120Ms: null, visibilityM: k === 'fog' ? 600 : 4000, snowDepthM, next: [] };
})();

export const sceneWeather = (): Weather | null => forced ?? now;
/** 새 기상 자료가 오면 부른다. 달라졌을 때만 지도들이 다시 그린다 */
export function setSceneWeather(w: Weather | null): void {
  const key = (x: Weather | null): string => (x ? `${x.cloudPct}|${x.rainMm}|${x.visibilityM}|${Math.round(x.tempC)}|${Math.round((x.snowDepthM ?? 0) * 100)}` : '');
  if (key(w) === key(now)) return;
  now = w;
  window.dispatchEvent(new CustomEvent(WEATHER_EVENT));
}

/** 강수 종류: 기온이 1도 아래면 눈으로 본다 (자료에 종류가 따로 없어서 기온으로 가른다) */
export const precipKind = (w: Weather): 'none' | 'rain' | 'snow' => (w.rainMm <= 0 ? 'none' : w.tempC <= 1 ? 'snow' : 'rain');

/**
 * 비·눈: 지도 위에 얇은 그림 한 장을 얹어 그린다 (3D 입자 대신. 그래픽 카드가 약한 PC 에서도 지도가 느려지지 않게).
 * 지금 비나 눈이 온다는 것을 보여 주는 표시이고, 빗줄기 하나하나가 실제 자리에 있는 것은 아니다.
 */
interface Fall { canvas: HTMLCanvasElement; kind: 'rain' | 'snow'; count: number; stop: () => void }
const falls = new WeakMap<Viewer, Fall>();

function setPrecip(viewer: Viewer, kind: 'none' | 'rain' | 'snow', mm: number): void {
  const had = falls.get(viewer);
  const count = kind === 'none' ? 0 : Math.round(Math.min(260, (kind === 'snow' ? 90 : 110) + mm * 40));
  if (had && had.kind === kind) { had.count = count; return; }
  if (had) { had.stop(); falls.delete(viewer); }
  if (kind === 'none') return;
  const host = viewer.container as HTMLElement;
  const canvas = document.createElement('canvas');
  canvas.className = 'weather-fall';
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:1';
  host.append(canvas);
  const g = canvas.getContext('2d');
  if (!g) { canvas.remove(); return; }
  const snow = kind === 'snow';
  const drops = Array.from({ length: 260 }, () => ({ x: Math.random(), y: Math.random(), v: 0.6 + Math.random() * 0.8, s: 0.6 + Math.random() * 0.9, w: Math.random() * 6.28 }));
  let raf = 0;
  let last = 0;
  const me: Fall = { canvas, kind, count, stop: () => { window.cancelAnimationFrame(raf); canvas.remove(); } };
  const draw = (t: number): void => {
    raf = window.requestAnimationFrame(draw);
    if (viewer.isDestroyed()) { me.stop(); return; }
    if (document.hidden || t - last < 33) return; // 초당 30장이면 충분하다
    const dt = Math.min(0.1, (t - last) / 1000);
    last = t;
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    g.clearRect(0, 0, w, h);
    g.fillStyle = 'rgba(255,255,255,0.85)';
    g.strokeStyle = 'rgba(200,215,235,0.45)';
    g.lineWidth = 1;
    g.beginPath();
    for (let i = 0; i < me.count; i += 1) {
      const d = drops[i];
      d.y += (snow ? 0.09 : 1.5) * d.v * dt;
      if (snow) d.x += Math.sin(t / 900 + d.w) * 0.012 * dt;
      if (d.y > 1) { d.y -= 1; d.x = Math.random(); }
      const x = d.x * w;
      const y = d.y * h;
      if (snow) { g.moveTo(x + 1.6 * d.s, y); g.arc(x, y, 1.6 * d.s, 0, 6.283); }
      else { g.moveTo(x, y); g.lineTo(x - 2, y + 16 * d.s); }
    }
    if (snow) g.fill(); else g.stroke();
  };
  raf = window.requestAnimationFrame(draw);
  falls.set(viewer, me);
}

/**
 * 안개: 엔진의 안개는 먼 땅만 흐리게 해서, 시정 600 m 인 날에도 가까이 보면 맑은 날과 같았다.
 * 화면에 뿌연 막을 얹는다: 화면 아래(가까운 땅)와 위(먼 땅)까지의 거리로 흐린 정도를 정한다 (시정 거리에서 대비가 5%로 떨어지는 규칙)
 */
interface Haze { el: HTMLDivElement; visM: number; off: () => void }
const hazes = new WeakMap<Viewer, Haze>();
function setHaze(viewer: Viewer, visM: number | null): void {
  let h = hazes.get(viewer);
  if (visM === null || visM >= 10_000) { if (h) { h.off(); h.el.remove(); hazes.delete(viewer); } return; }
  if (!h) {
    const el = document.createElement('div');
    el.className = 'weather-haze';
    el.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:1';
    (viewer.container as HTMLElement).append(el);
    let last = 0;
    const made: Haze = { el, visM, off: () => undefined };
    const paint = (): void => {
      const t = performance.now();
      if (t - last < 200) return;
      last = t;
      const cam = viewer.camera;
      const height = Math.max(5, cam.positionCartographic.height);
      const half = ((cam.frustum as unknown as { fovy?: number }).fovy ?? 1) / 2;
      const dist = (down: number): number => (down > 0.03 ? Math.min(60_000, height / Math.sin(down)) : 60_000);
      // 0.6 까지만 가린다: 막이 기체 표시까지 덮으므로, 짙은 안개에도 기체는 보여야 한다
      const dim = (d: number): number => Math.min(0.6, 1 - Math.exp((-3 * d) / made.visM));
      const near = dim(dist(-cam.pitch + half)), mid = dim(dist(-cam.pitch)), far = dim(dist(-cam.pitch - half));
      el.style.background = `linear-gradient(to bottom, rgba(214,218,222,${far.toFixed(2)}), rgba(214,218,222,${mid.toFixed(2)}) 50%, rgba(214,218,222,${near.toFixed(2)}))`;
    };
    made.off = viewer.scene.postRender.addEventListener(paint);
    hazes.set(viewer, made);
    h = made;
  }
  h.visM = Math.max(100, visM);
}

/** 설정 창의 값을 적용한 뒤에 부른다: 기상 자료가 있으면 그 위에 덮는다. fallOnly: 비·눈만 다시 붙인다 (빛·바닥 색은 이미 바꿨다) */
export function applyWeather(viewer: Viewer, particles: boolean, fallOnly = false): void {
  const w = sceneWeather();
  if (!w) { setPrecip(viewer, 'none', 0); setHaze(viewer, null); return; }
  const scene = viewer.scene;
  if (fallOnly) {
    try { setPrecip(viewer, particles ? precipKind(w) : 'none', w.rainMm); } catch { /* 지도는 그대로 나온다 */ }
    return;
  }
  setHaze(viewer, particles ? w.visibilityM : null);
  // 쌓인 눈: 1 cm 부터 바닥이 희어지고 10 cm 면 거의 덮인다. 바닥 전체를 희게 할 뿐이다 (치운 도로·지붕은 가리지 못한다)
  const snow = Math.min(1, Math.max(0, ((w.snowDepthM ?? 0) - 0.005) / 0.1));
  if (snow > 0) {
    for (let i = 0; i < viewer.imageryLayers.length; i += 1) {
      const l = viewer.imageryLayers.get(i);
      l.saturation *= 1 - 0.8 * snow;
      l.brightness *= 1 + 0.75 * snow;
      l.contrast *= 1 - 0.45 * snow;
    }
  }
  const cloud = Math.min(1, Math.max(0, w.cloudPct / 100));
  // 구름: 흐릴수록 햇빛이 약하고 그림자가 옅다
  scene.light.intensity *= 1 - 0.45 * cloud; // 조명 설정이 방금 정한 세기(낮 2, 밤에는 더 약함)에서 줄인다
  viewer.shadowMap.darkness = 0.6 + 0.3 * cloud;
  // 시정: 10 km 아래면 그 거리에서 흐려지게 안개를 맞춘다
  if (w.visibilityM !== null && w.visibilityM < 10_000) {
    scene.fog.enabled = true;
    scene.fog.density = Math.min(4e-3, Math.max(scene.fog.density, 2.2 / Math.max(200, w.visibilityM)));
    scene.fog.minimumBrightness = 0.25;
  }
  // 비·눈은 지도가 다 뜬 뒤에 붙인다 (뜨는 동안에는 지도 받기가 먼저다). 못 붙여도 지도는 그대로 나온다
  const ready = document.body.dataset.mapReady === '1';
  if (!ready) window.addEventListener('gcs-map-ready', () => { if (!viewer.isDestroyed()) applyWeather(viewer, particles, true); }, { once: true });
  try { setPrecip(viewer, particles && ready ? precipKind(w) : 'none', w.rainMm); }
  catch (err) { console.warn('[기상] 비·눈을 그리지 못함:', err instanceof Error ? err.message : err); }
  scene.requestRender();
}
