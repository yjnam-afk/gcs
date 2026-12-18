/**
 * 화면이 실제로 얼마나 빠른지 적어 둔다: 운용자의 브라우저에서 잰 값을 5초마다 우리 서버(같은 PC)의 기록 파일에 한 줄씩 남긴다.
 * 시험용 브라우저에서 잰 값과 운용자가 겪는 값이 다를 수 있어서다 (화면 크기 · 그래픽 카드 · 다른 프로그램).
 * 밖으로 보내지 않는다. 기체·임무 내용은 넣지 않고 그리기 수치만 넣는다.
 */
import { Cesium3DTileset, type Viewer } from 'cesium';
import { handsOn } from './hands';

interface SurfaceTile { data?: { imagery?: Array<{ loadingImagery?: unknown }> } }
interface Surface { _tilesToRender: SurfaceTile[] }

export function reportPerf(viewer: Viewer): void {
  const scene = viewer.scene;
  const opened = performance.now();
  let gaps: number[] = [];
  let last = performance.now();
  let blurry = 0;
  let tiles = 0;
  let handFrames = 0;
  let waitingMax = 0;
  let told = false;
  let readyS = 0;
  /** 보이는 건물 가운데 더 고운 조각을 못 받아 거친 채로 그려진 수 (장면 합) · 카메라가 가만히 있는데 보이는 건물 조각이 바뀐 장면 수 (뒤늦게 뜨는 것) */
  let coarse = 0;
  let pops = 0;
  let seenKey = '';
  let seenSel = -1;
  /** 장면 하나를 그리는 데 실제로 든 시간 (장면 사이 간격과 다르다: 쉴 때는 일부러 띄엄띄엄 그린다) */
  let costs: number[] = [];
  let began = 0;
  scene.preUpdate.addEventListener(() => { began = performance.now(); });
  window.addEventListener('gcs-map-ready', () => { readyS = (performance.now() - opened) / 1000; }, { once: true });
  scene.postRender.addEventListener(() => {
    const now = performance.now();
    if (began) costs.push(now - began);
    gaps.push(now - last);
    last = now;
    if (handsOn()) handFrames += 1;
    const surface = (scene.globe as unknown as { _surface?: Surface })._surface;
    if (surface) {
      tiles += surface._tilesToRender.length;
      for (const t of surface._tilesToRender) if (t.data?.imagery?.some((x) => x.loadingImagery)) blurry += 1;
    }
    let waiting = 0;
    for (let i = 0; i < scene.primitives.length; i += 1) {
      const p = scene.primitives.get(i) as unknown;
      if (p instanceof Cesium3DTileset && p.show) {
        const st = (p as unknown as { _statistics?: { numberOfPendingRequests: number; numberOfTilesProcessing: number } })._statistics;
        if (st) waiting += st.numberOfPendingRequests + st.numberOfTilesProcessing;
      }
    }
    waitingMax = Math.max(waitingMax, waiting);
    // bldWait 는 앞길을 미리 받는 요청까지 센다 (화면에 빈 데가 없어도 크게 나온다). 화면에 보이는 것만 따로 센다
    let sel = 0;
    for (let i = 0; i < scene.primitives.length; i += 1) {
      const p = scene.primitives.get(i) as unknown;
      if (!(p instanceof Cesium3DTileset) || !p.show) continue;
      const picked = (p as unknown as { _selectedTiles?: Array<{ _screenSpaceError: number; children: unknown[] }> })._selectedTiles ?? [];
      sel += picked.length;
      for (const t of picked) if (t._screenSpaceError > p.maximumScreenSpaceError && t.children.length > 0) coarse += 1;
    }
    const c = viewer.camera;
    const key = `${c.positionWC.x.toFixed(1)}|${c.positionWC.y.toFixed(1)}|${c.positionWC.z.toFixed(1)}|${c.heading.toFixed(3)}|${c.pitch.toFixed(3)}`;
    if (key === seenKey && seenSel >= 0 && sel !== seenSel) pops += 1;
    seenKey = key; seenSel = sel;
  });
  const renderer = (): string => {
    try {
      const gl = viewer.canvas.getContext('webgl2') ?? viewer.canvas.getContext('webgl');
      const ext = gl?.getExtension('WEBGL_debug_renderer_info');
      return ext && gl ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '';
    } catch { return ''; }
  };
  window.setInterval(() => {
    if (viewer.isDestroyed() || gaps.length < 5 || document.hidden) { costs = []; gaps = []; blurry = 0; tiles = 0; handFrames = 0; waitingMax = 0; return; }
    const n = gaps.length;
    const sorted = gaps.slice().sort((a, b) => a - b);
    const row: Record<string, unknown> = {
      t: new Date().toISOString(), n,
      avg: Math.round(sorted.reduce((a, b) => a + b, 0) / n), p95: Math.round(sorted[Math.floor(n * 0.95)]), max: Math.round(sorted[n - 1]),
      over100: sorted.filter((g) => g > 100).length,
      cost: Math.round(costs.reduce((a, b) => a + b, 0) / Math.max(1, costs.length)), costMax: Math.round(Math.max(0, ...costs)),
      alt: Math.round(viewer.camera.positionCartographic.height), lon: +((viewer.camera.positionCartographic.longitude * 180) / Math.PI).toFixed(2), lat: +((viewer.camera.positionCartographic.latitude * 180) / Math.PI).toFixed(2),
      coarse: +(coarse / n).toFixed(1), pops,
      hands: Math.round((handFrames / n) * 100), blurry: +(blurry / n).toFixed(1), tiles: Math.round(tiles / n), bldWait: waitingMax,
      w: viewer.canvas.width, h: viewer.canvas.height, dpr: window.devicePixelRatio, scale: +viewer.resolutionScale.toFixed(2),
      flying: document.body.dataset.flying === '1', ready: +readyS.toFixed(1),
      memMB: Math.round(((performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0) / 1e6),
    };
    if (!told) { told = true; row.gpu = renderer(); row.ua = navigator.userAgent.replace(/^.*(Chrome\/[\d.]+|Firefox\/[\d.]+|Edg\/[\d.]+).*$/, '$1'); row.cores = navigator.hardwareConcurrency; }
    costs = []; gaps = []; blurry = 0; tiles = 0; handFrames = 0; waitingMax = 0; coarse = 0; pops = 0;
    void fetch(`/twin/perf?d=${encodeURIComponent(JSON.stringify(row))}`, { keepalive: true }).catch(() => undefined);
  }, 5000);
}
