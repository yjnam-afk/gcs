/**
 * 디지털 트윈 보기. 주 지도 자리에 Unity 가 그린 화면을 실시간으로 깔고(영상), 여기서 한 조작을 Unity 카메라에 보낸다.
 * 따로 뜨는 창이 아니라 지도를 바꿔 끼우는 것이라, 그 위의 GCS 창·버튼·경고는 그대로 쓴다. 버튼을 다시 누르면 원래 지도로 돌아간다.
 * Unity 쪽을 무엇으로 바꾸든 다시 적용할 것 없이 이 창에 그대로 보인다. 표현만 하며 기체·명령·경고에는 영향이 없다.
 *   누르기: 지점 고르기 · 오른쪽 누르기: 그 지점에서 할 일 (여기로 이동·정찰·공역) · 끌기: 둘러보기 · 휠: 앞뒤 · W A S D / Q E: 이동 · F: 기체 따라가기 · C: 1인칭 · G: 바닥 바꾸기 · 1–9: 기체 고르기
 */
import type { GeoPoint, Mission } from '../core/types';
import { missionPath } from '../mission/plan';
import { emit, fleetColor, h, on, setText, type MapPose, type PanelContext } from './Panel';

const TWIN_URL = (import.meta.env?.VITE_TWIN_STREAM_URL ?? 'http://localhost:5174').replace(/\/$/, '');

export function mountTwinPanel(ctx: PanelContext, parent: HTMLElement): void {
  const el = h('div', 'twin-panel');
  const toggle = h('button', 'tool-button twin-toggle', '트윈');
  const body = h('div', 'twin-body');
  const view = h('div', 'twin-view');
  view.tabIndex = 0;
  const img = h('img', 'twin-image');
  img.alt = '디지털 트윈 화면';
  img.draggable = false;
  const status = h('div', 'twin-status', 'Unity 연결 중…');
  const bar = h('div', 'twin-bar');
  const hint = h('span', 'twin-hint', '오른쪽 누르기 여기로 이동 · 끌기 둘러보기 · 휠 앞뒤 · WASD/QE 이동');
  const key = (label: string, k: string, title: string): HTMLButtonElement => {
    const b = h('button', 'tool-button twin-key', label);
    b.title = title;
    b.addEventListener('click', () => { send({ t: 'key', k }); view.focus(); });
    return b;
  };
  const back = h('button', 'tool-button twin-key', '지도로');
  back.title = '원래 지도로 돌아가기';
  back.addEventListener('click', () => toggle.click());
  bar.append(hint, key('따라가기 F', 'F', '기체 따라가기 켜고 끄기'), key('1인칭 C', 'C', '기체 카메라 시점'), key('바닥 G', 'G', '바닥: 재질 ↔ 항공사진'), back);
  view.append(img, status);
  body.append(view, bar);
  el.append(toggle);
  parent.append(el);
  // 주 지도 자리(지도 캔버스 바로 위, 지도 도구·GCS 창들보다 아래)에 끼운다
  const mapRoot = (document.querySelector('.slot-main .cesium-host') ?? document.querySelector('.cesium-host'))?.parentElement ?? document.body;
  mapRoot.append(body);
  const setOpen = (open: boolean): void => {
    el.classList.toggle('open', open);
    body.classList.toggle('open', open);
    toggle.classList.toggle('active', open);
    setText(toggle, open ? '트윈 ●' : '트윈');
  };

  const send = (msg: object): void => {
    void fetch(`${TWIN_URL}/input`, { method: 'POST', body: JSON.stringify(msg), keepalive: true }).catch(() => undefined);
  };

  // ---- 영상: 열려 있을 때만 받는다 (닫으면 Unity 도 송출을 쉰다)
  let retry: number | undefined;
  const connect = (): void => {
    window.clearTimeout(retry);
    if (!el.classList.contains('open')) return;
    setText(status, 'Unity 연결 중…');
    status.hidden = false;
    img.src = `${TWIN_URL}/stream?t=${Date.now()}`;
  };
  img.addEventListener('load', () => { status.hidden = true; });
  img.addEventListener('error', () => {
    if (!el.classList.contains('open')) return;
    setText(status, 'Unity 화면을 받지 못했습니다. Unity 에서 Play 가 켜져 있는지 확인하세요. (다시 시도 중)');
    status.hidden = false;
    retry = window.setTimeout(connect, 2000);
  });
  const disconnect = (): void => {
    window.clearTimeout(retry);
    img.removeAttribute('src');
  };

  // ---- 조작
  let dragging = false;
  let accX = 0;
  let accY = 0;
  let moved = 0;
  /** 화면의 한 점 → 실제 좌표 (Unity 가 그 방향으로 지형·건물에 선을 쏘아 찾는다). 영상은 꽉 채워 잘라 그리므로 그만큼 되돌린다 */
  const pick = async (clientX: number, clientY: number): Promise<GeoPoint | null> => {
    const box = view.getBoundingClientRect();
    const iw = img.naturalWidth || 16;
    const ih = img.naturalHeight || 9;
    const scale = Math.max(box.width / iw, box.height / ih);
    const u = ((clientX - box.left) - (box.width - iw * scale) / 2) / (iw * scale);
    const v = ((clientY - box.top) - (box.height - ih * scale) / 2) / (ih * scale);
    try {
      const r = await fetch(`${TWIN_URL}/pick?x=${u.toFixed(5)}&y=${v.toFixed(5)}`);
      const j = await r.json() as { ok: boolean; lon: number; lat: number };
      return j.ok && Number.isFinite(j.lat) && Number.isFinite(j.lon) ? { latDeg: j.lat, lonDeg: j.lon } : null;
    } catch { return null; }
  };
  view.addEventListener('contextmenu', (e) => e.preventDefault());
  view.addEventListener('pointerdown', (e) => {
    emit(ctx.bus, 'twin-menu-close', null);
    moved = 0;
    dragging = e.button === 0;
    view.setPointerCapture(e.pointerId);
    view.focus();
  });
  view.addEventListener('pointerup', (e) => {
    dragging = false;
    view.releasePointerCapture(e.pointerId);
    if (moved > 5) return; // 끈 것이지 누른 것이 아니다
    const right = e.button === 2;
    if (!right && !ctx.store.state.pickingGoto && !ctx.store.state.pickingPoint && !ctx.store.state.pickingRecon) return;
    const box = view.getBoundingClientRect();
    const x = e.clientX - box.left;
    const y = e.clientY - box.top;
    void pick(e.clientX, e.clientY).then((point) => { if (point) emit(ctx.bus, 'twin-pick', { point, x, y, right }); });
  });
  view.addEventListener('pointermove', (e) => {
    moved += Math.abs(e.movementX) + Math.abs(e.movementY);
    if (dragging) { accX += e.movementX; accY += e.movementY; }
  });
  // 이동 목표를 트윈 화면에도 세운다
  on<(GeoPoint & { altMslM: number }) | null>(ctx.bus, 'goto-target', (t) => {
    send(t ? { t: 'mark', lon: t.lonDeg, lat: t.latDeg, h: t.altMslM } : { t: 'mark', h: -9999 });
  });
  ctx.store.subscribe((state) => view.classList.toggle('picking', state.pickingGoto || state.pickingPoint !== null || state.pickingRecon !== null));
  // 임무 경로(올린 것·만드는 중)를 트윈 화면에도 그린다. Unity 를 다시 켜도 나오게 몇 초마다 다시 보낸다
  const sendPaths = (): void => {
    if (!el.classList.contains('open')) return;
    const entry = ctx.store.selected;
    const home = entry?.info.home ?? null;
    const base = home ? home.altMslM + (entry?.datumOffsetM ?? 0) : 0;
    const pts = (mission: Mission | null | undefined): number[] =>
      home && mission ? missionPath(mission).flatMap((it) => [it.lonDeg, it.latDeg, base + it.altRelM]) : [];
    // 올라가 있는 임무는 지도처럼 모든 기체 것을 기체 색으로 보인다 (한 대뿐이면 기본색)
    const all = Object.values(ctx.store.state.vehicles);
    send({ t: 'path', id: 'mission', pts: all.length > 1 ? [] : pts(entry?.mission) });
    for (const v of all) {
      const vHome = v.info.home;
      const vBase = vHome ? vHome.altMslM + v.datumOffsetM : 0;
      const line = all.length > 1 && vHome && v.mission ? missionPath(v.mission).flatMap((it) => [it.lonDeg, it.latDeg, vBase + it.altRelM]) : [];
      send({ t: 'path', id: `m${v.info.sysId}`, color: fleetColor(ctx.store.state.vehicles, v.info.sysId), pts: line });
    }
    send({ t: 'path', id: 'draft', pts: pts(ctx.store.state.draftMission) });
    // 군집 임무: 기체마다 맡은 몫을 지도와 같은 색으로. 지난번보다 줄었으면 남은 선을 지운다
    const fleet = ctx.store.state.fleetDraft ?? [];
    fleet.forEach((item, i) => {
      const v = ctx.store.state.vehicles[item.sysId];
      const vHome = v?.info.home;
      const vBase = vHome ? vHome.altMslM + v.datumOffsetM : 0;
      send({ t: 'path', id: `fleet${i}`, color: fleetColor(ctx.store.state.vehicles, item.sysId), pts: vHome ? missionPath(item.mission).flatMap((it) => [it.lonDeg, it.latDeg, vBase + it.altRelM]) : [] });
    });
    for (let i = fleet.length; i < fleetShown; i += 1) send({ t: 'path', id: `fleet${i}`, pts: [] });
    fleetShown = fleet.length;
  };
  let fleetShown = 0;
  let pathKey = '';
  ctx.store.subscribe((state) => {
    const entry = ctx.store.selected;
    const key = [state.selectedSysId, Object.values(state.vehicles).map((v) => `${v.info.sysId}:${v.mission?.createdAtMs ?? 0}`).join(','), entry?.mission?.createdAtMs, entry?.mission?.items.length, state.draftMission?.createdAtMs, state.draftMission?.items.length, entry?.info.home?.altMslM,
      state.fleetDraft?.map((it) => `${it.sysId}:${it.mission.createdAtMs}`).join(',')].join('|');
    if (key !== pathKey) { pathKey = key; sendPaths(); }
  });
  window.setInterval(sendPaths, 4000);
  view.addEventListener('wheel', (e) => { e.preventDefault(); send({ t: 'zoom', d: e.deltaY < 0 ? 1 : -1 }); }, { passive: false });
  const held = new Set<string>();
  view.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if ('wasdqe'.includes(k) && k.length === 1) { held.add(k); e.preventDefault(); e.stopPropagation(); return; }
    if (!e.repeat && (k === 'f' || k === 'c' || k === 'g' || /^[1-9]$/.test(k))) { send({ t: 'key', k: k.toUpperCase() }); e.preventDefault(); e.stopPropagation(); }
  });
  view.addEventListener('keyup', (e) => { held.delete(e.key.toLowerCase()); });
  view.addEventListener('blur', () => { held.clear(); dragging = false; });
  window.setInterval(() => {
    if (!el.classList.contains('open')) return;
    if (accX || accY) { send({ t: 'look', dx: accX, dy: accY }); accX = 0; accY = 0; }
    const f = (held.has('w') ? 1 : 0) - (held.has('s') ? 1 : 0);
    const r = (held.has('d') ? 1 : 0) - (held.has('a') ? 1 : 0);
    const u = (held.has('e') ? 1 : 0) - (held.has('q') ? 1 : 0);
    if (f || r || u) send({ t: 'move', f, r, u });
  }, 33);

  // ---- 지도와 같은 자리 보기: 트윈을 열면 지도에서 보던 자리·각도로 열고, 지도로 돌아가면 트윈에서 보던 자리로 돌아간다
  const syncFromMap = (): void => {
    let pose: MapPose | null = null;
    emit(ctx.bus, 'map-pose-request', (p: MapPose) => { pose = p; });
    const p = pose as MapPose | null;
    if (p) send({ t: 'view', lon: p.lonDeg, lat: p.latDeg, h: p.heightM, dx: p.headingDeg, dy: -p.pitchDeg, d: p.fovYDeg });
  };
  const syncToMap = (): void => {
    void fetch(`${TWIN_URL}/status`)
      .then((r) => r.json() as Promise<{ cam?: { lon: number; lat: number; h: number; yaw: number; pitch: number } | null }>)
      .then((j) => {
        if (j.cam) emit(ctx.bus, 'map-pose-set', { lonDeg: j.cam.lon, latDeg: j.cam.lat, heightM: j.cam.h, headingDeg: j.cam.yaw, pitchDeg: -j.cam.pitch, fovYDeg: 0 } satisfies MapPose);
      })
      .catch(() => undefined);
  };

  toggle.addEventListener('click', () => {
    const wasOpen = el.classList.contains('open');
    if (wasOpen) syncToMap();
    else syncFromMap();
    setOpen(!wasOpen);
    if (el.classList.contains('open')) {
      connect();
      sendPaths();
      view.focus();
    } else disconnect();
  });
}
