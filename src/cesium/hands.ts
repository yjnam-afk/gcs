/**
 * 손이 먼저: 새 조각을 펼치는 일(사진 올리기 · 도형 만들기)이 화면을 세우지 않게 한다.
 * 조각 40여 개가 한꺼번에 들어오면 다 펼칠 때까지 8~10초 동안 초당 3~8장면으로 떨어졌다 (지도를 연 직후, 기체가 새 자리로 갈 때).
 * 장면 사이의 간격을 보면서, 벌어지면 펼치는 양을 바로 줄이고 여유가 있으면 조금씩 늘린다.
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

/** 펼치는 데 쓸 여유 (0 = 가장 아껴서, 1 = 마음껏) */
let room = 1;
/** 지난 장면에 펼칠 것이 있었는가. 없었으면 간격이 길어도 조각 탓이 아니다 */
let opening = false;
/** 장면 간격이 이보다 길면 줄이고, 짧으면 늘린다 (ms). 손으로 움직일 때는 더 엄하게 */
const SLOW_MS = 42;
const SLOW_HANDS_MS = 36;
/** 손을 뗀 동안의 최소 여유 */
const IDLE_ROOM = ((): number => { const v = Number(new URLSearchParams(window.location.search).get('room')); return v > 0 && v <= 1 ? v : 1; })();

const ready = (): boolean => document.body.dataset.mapReady === '1';

interface Budget { _total: number }
interface Jobs { _budgets: Budget[]; _totalBudget: number }
/** 그래픽 카드에 올리는 일(사진 · 프로그램 · 도형)에 장면마다 쓰는 시간 (ms) */
const USUAL = [10, 10, 30];
const GENTLE = [2, 4, 3];
export function tuneJobs(scene: Scene): void {
  const jobs = (scene as unknown as { _jobScheduler?: Jobs })._jobScheduler;
  if (!jobs?._budgets) return;
  let last = performance.now();
  scene.preUpdate.addEventListener(() => {
    const now = performance.now();
    const gap = now - last;
    last = now;
    if (!ready()) return; // 가림막 뒤: 빨리 여는 것이 먼저다
    const slow = handsOn() ? SLOW_HANDS_MS : SLOW_MS;
    if (opening && gap > slow) room *= 0.6;
    else if (gap < slow * 0.8) room = Math.min(1, room + 0.05);
    // 손을 떼고 있으면 건물을 채우는 일이 먼저다: 여유를 이 아래로는 줄이지 않는다.
    // (전에는 장면이 조금만 늦어도 한 장면에 조각 하나씩만 펼쳐서, 1.4 km 옮긴 뒤 화면의 건물이 다 서는 데 5~10초가 걸렸다)
    if (!handsOn()) room = Math.max(room, IDLE_ROOM);
    opening = false;
    const ms = USUAL.map((m, i) => GENTLE[i] + (m - GENTLE[i]) * room);
    jobs._budgets.forEach((b, i) => { b._total = ms[i]; });
    jobs._totalBudget = ms.reduce((a, b) => a + b, 0);
  });
}

/** 장면마다 펼치는 건물 조각 수: 여유에 따라 1 ~ 이만큼 */
const OPEN_AT_ONCE = 12;
export function gentleTiles(t: Cesium3DTileset): void {
  const inner = t as unknown as { _processingQueue: { _priority: number }[]; prePassesUpdate: (f: unknown) => void };
  const usual = inner.prePassesUpdate.bind(t);
  inner.prePassesUpdate = (frameState) => {
    const queue = inner._processingQueue;
    if (queue?.length) opening = true;
    const most = 1 + Math.round(room * OPEN_AT_ONCE);
    if (!queue || queue.length <= most || !ready()) { usual(frameState); return; }
    queue.sort((a, b) => a._priority - b._priority); // 지금 화면에 쓰일 조각부터 (앞길로 미리 받은 것은 나중)
    const later = queue.splice(most);
    usual(frameState);
    queue.push(...later);
  };
}
