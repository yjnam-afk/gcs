/**
 * 손이 먼저: 지도를 끌거나 돌리거나 확대하는 동안에는 조각을 받아 펼치는 일을 아껴 한다.
 * 전에는 움직이는 동안에도 장면마다 24 ms 이상을 조각 펼치기에 써서 초당 10장면으로 끊겼다. 손을 멈추면 바로 몰아서 펼친다.
 */
import type { Cesium3DTileset, Scene } from 'cesium';

const HOLD_MS = 250;
let movedAt = Number.NEGATIVE_INFINITY;
const moved = (): void => { movedAt = performance.now(); };
window.addEventListener('pointermove', (e) => { if (e.buttons) moved(); }, { passive: true, capture: true });
window.addEventListener('touchmove', moved, { passive: true, capture: true });
window.addEventListener('wheel', moved, { passive: true, capture: true });

/** 지금 지도를 움직이고 있는가 */
export const handsOn = (): boolean => performance.now() - movedAt < HOLD_MS;

interface Budget { _total: number }
interface Jobs { _budgets: Budget[]; _totalBudget: number }
/** 그래픽 카드에 올리는 일(사진 · 프로그램 · 도형)에 장면마다 쓰는 시간 (ms) */
const USUAL = [10, 10, 30];
const GENTLE = [3, 4, 4];
export function tuneJobs(scene: Scene): void {
  const jobs = (scene as unknown as { _jobScheduler?: Jobs })._jobScheduler;
  if (!jobs?._budgets) return;
  let gentle = false;
  scene.preUpdate.addEventListener(() => {
    const want = handsOn();
    if (want === gentle) return;
    gentle = want;
    const ms = gentle ? GENTLE : USUAL;
    jobs._budgets.forEach((b, i) => { b._total = ms[i]; });
    jobs._totalBudget = ms.reduce((a, b) => a + b, 0);
  });
}

/** 움직이는 동안 장면마다 펼치는 건물 조각 수 */
const OPEN_AT_ONCE = 3;
export function gentleTiles(t: Cesium3DTileset): void {
  const inner = t as unknown as { _processingQueue: unknown[]; prePassesUpdate: (f: unknown) => void };
  const usual = inner.prePassesUpdate.bind(t);
  inner.prePassesUpdate = (frameState) => {
    const queue = inner._processingQueue;
    if (!queue || queue.length <= OPEN_AT_ONCE || !handsOn()) { usual(frameState); return; }
    const later = queue.splice(OPEN_AT_ONCE);
    usual(frameState);
    queue.push(...later);
  };
}
