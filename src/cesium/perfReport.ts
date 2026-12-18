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
  window.addEventListener('gcs-map-ready', () => { readyS = (performance.now() - opened) / 1000; }, { once: true });
  scene.postRender.addEventListener(() => {
    const now = performance.now();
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
  });
  const renderer = (): string => {
    try {
      const gl = viewer.canvas.getContext('webgl2') ?? viewer.canvas.getContext('webgl');
      const ext = gl?.getExtension('WEBGL_debug_renderer_info');
      return ext && gl ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '';
    } catch { return ''; }
  };
  window.setInterval(() => {
    if (viewer.isDestroyed() || gaps.length < 5 || document.hidden) { gaps = []; blurry = 0; tiles = 0; handFrames = 0; waitingMax = 0; return; }
    const n = gaps.length;
    const sorted = gaps.slice().sort((a, b) => a - b);
    const row: Record<string, unknown> = {
      t: new Date().toISOString(), n,
      avg: Math.round(sorted.reduce((a, b) => a + b, 0) / n), p95: Math.round(sorted[Math.floor(n * 0.95)]), max: Math.round(sorted[n - 1]),
      over100: sorted.filter((g) => g > 100).length,
      hands: Math.round((handFrames / n) * 100), blurry: +(blurry / n).toFixed(1), tiles: Math.round(tiles / n), bldWait: waitingMax,
      w: viewer.canvas.width, h: viewer.canvas.height, dpr: window.devicePixelRatio, scale: +viewer.resolutionScale.toFixed(2),
      flying: document.body.dataset.flying === '1', ready: +readyS.toFixed(1),
      memMB: Math.round(((performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0) / 1e6),
    };
    if (!told) { told = true; row.gpu = renderer(); row.ua = navigator.userAgent.replace(/^.*(Chrome\/[\d.]+|Firefox\/[\d.]+|Edg\/[\d.]+).*$/, '$1'); row.cores = navigator.hardwareConcurrency; }
    gaps = []; blurry = 0; tiles = 0; handFrames = 0; waitingMax = 0;
    void fetch(`/twin/perf?d=${encodeURIComponent(JSON.stringify(row))}`, { keepalive: true }).catch(() => undefined);
  }, 5000);
}
