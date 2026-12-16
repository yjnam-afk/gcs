/**
 * 지도가 그려지지 않게 되었을 때 스스로 되살린다.
 *  - 그래픽 장치가 화면을 잃음 (다른 프로그램이 그래픽 메모리를 다 씀 · 드라이버 재시작): 장면을 이어 쓸 수 없어 화면을 다시 연다
 *  - 그리기 오류: 엔진은 그 자리에서 멈춰 빈 화면으로 남는다 → 다시 돌리고, 되풀이되면 화면을 다시 연다
 * 다시 여는 동안에는 마지막으로 보던 화면을 깔아 두고, 만들던 임무는 그대로 되살린다. 기체와의 연결은 서버가 쥐고 있어 끊기지 않는다.
 */
import type { Viewer } from 'cesium';
import type { Session } from '../app/session';
import type { Store } from '../core/store';

const KEEP_KEY = 'gcs-recover';
const WHEN_KEY = 'gcs-recover-at';

export function watchMap(viewer: Viewer, host: HTMLElement, store: Store, session: Session): void {
  // 다시 열린 것이면 만들던 임무를 되돌려 놓는다
  try {
    const kept = window.sessionStorage.getItem(KEEP_KEY);
    if (kept) {
      window.sessionStorage.removeItem(KEEP_KEY);
      const v = JSON.parse(kept) as { draft: Parameters<Session['setDraft']>[0]; fleet: Parameters<Session['setFleetDraft']>[0]; draftSysId?: number | null; sysId: number | null };
      if (v.sysId !== null) store.state.selectedSysId = v.sysId;
      if (v.fleet) session.setFleetDraft(v.fleet);
      else if (v.draft) session.setDraft(v.draft, v.draftSysId ?? v.sysId);
    }
  } catch { /* 되살릴 것이 없다 */ }

  let reopening = false;
  const reopen = (why: string): void => {
    if (reopening) return;
    reopening = true;
    session.log('warning', null, `지도를 다시 여는 중: ${why}`);
    const cover = document.createElement('div');
    cover.className = 'map-curtain snap';
    try {
      const snap = window.localStorage.getItem('gcs-last-view');
      if (snap) cover.style.backgroundImage = `url(${snap})`;
    } catch { /* 없음 */ }
    host.append(cover);
    const recent = (JSON.parse(window.sessionStorage.getItem(WHEN_KEY) ?? '[]') as number[]).filter((t) => Date.now() - t < 120_000);
    const go = (): void => {
      // 수동 조종 중에는 다시 열지 않는다: 조종이 끊긴다. 놓으면 그때 연다
      if (store.state.manual?.here) { window.setTimeout(go, 500); return; }
      const s = store.state;
      try {
        window.sessionStorage.setItem(WHEN_KEY, JSON.stringify([...recent, Date.now()]));
        window.sessionStorage.setItem(KEEP_KEY, JSON.stringify({ draft: s.draftMission, draftSysId: s.draftSysId, fleet: s.fleetDraft, sysId: s.selectedSysId }));
      } catch { /* 저장이 막힌 환경 */ }
      window.location.reload();
    };
    if (recent.length >= 2) {
      // 2분 사이 두 번이나 되풀이되면 저절로 다시 열지 않는다 (끝없이 새로고침하지 않게)
      const button = document.createElement('button');
      button.className = 'map-reopen';
      button.textContent = '지도 다시 열기';
      button.addEventListener('click', go);
      cover.append(button);
      return;
    }
    window.setTimeout(go, 300);
  };

  viewer.canvas.addEventListener('webglcontextlost', () => reopen('그래픽 장치가 화면을 잃음'));
  viewer.scene.renderError.addEventListener((_scene: unknown, error: unknown) => console.error('[화면] 그리기 오류', error));
  // 엔진은 오류가 나면 그리기를 멈추고 오류 판을 띄운다. 멈춘 것을 보면 다시 돌린다
  let errors: number[] = [];
  window.setInterval(() => {
    if (reopening || viewer.isDestroyed() || viewer.useDefaultRenderLoop) return;
    const now = performance.now();
    errors = [...errors.filter((t) => now - t < 30_000), now];
    if (errors.length > 5) { reopen('그리기 오류가 되풀이됨'); return; }
    document.querySelectorAll('.cesium-widget-errorPanel').forEach((p) => p.remove());
    console.warn('[화면] 멈춘 지도를 다시 돌림');
    viewer.useDefaultRenderLoop = true;
  }, 200);
}
