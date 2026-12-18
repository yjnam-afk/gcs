/** 3인칭 지도: 기체 3D 모델, 지나온 궤적, 임무 경로, 이륙 지점 */
import {
  BoundingSphere,
  Intersect,
  Ellipsoid,
  IntersectionTests,
  Ray,
  type Plane,
  Cesium3DTileset,
  KeyboardEventModifier,
  CameraEventType,
  ClassificationType, HeightReference, PolygonHierarchy, ConstantPositionProperty, ConstantProperty, CallbackPositionProperty, CallbackProperty, Cartesian2, Cartesian3, Cartographic, Color, HeadingPitchRange,
  HorizontalOrigin, LabelStyle, Math as CesiumMath, Matrix4, type PerspectiveFrustum, PolylineDashMaterialProperty, Quaternion,
  ScreenSpaceEventHandler, ScreenSpaceEventType, ShadowMode, VerticalOrigin, type Entity, type Viewer,
  NearFarScalar,
} from 'cesium';
import { displayPose } from '../core/interp';
import { groupMembers, saveTargets, vehicleName, type VehicleEntry } from '../core/store';
import { obstaclesAround, pointName } from '../core/obstacles';
import { swathSpacingM } from '../mission/recon';
import { loadRenderSettings, onRenderSettingsChange } from '../render/lighting';
import type { GeoPoint, HomePosition, Mission } from '../core/types';
import { isFlying } from '../core/flight';
import { distanceM, offsetM } from '../core/geo';
import { parseCoordinate, toMgrs } from '../core/coords';
import { droneModelUri } from '../cesium/droneModel';
import { profileFor } from '../core/profiles';
import { contactName, identify, IDENTITY_LABEL, type Identity } from '../core/traffic';
import { poseOrientation, posePosition } from '../cesium/pose';
import { createViewer, placeKnown, sampleTerrainHeights } from '../cesium/setup';
import { missionPath } from '../mission/plan';
import { watchMap } from '../cesium/recover';
import { createTrails, type Trail } from '../cesium/trails';
import { handsOn } from '../cesium/hands';
import { preloadAhead, type View } from '../cesium/preload';
import { missionRoute, pointsAlong, type RoutePoint } from '../core/route';
import { createPathEditor } from './PathEditor';
import { createDroneMenu } from './DroneMenu';
import { closeOnPressOutside, emit, fleetColor, formatDistance, h, isTyping, on, setText, type MapPose, type Panel, type PanelContext } from './Panel';

interface VehicleVisual {
  entity: Entity;
  position: Cartesian3;
  orientation: Quaternion;
  ground: Cartesian3;
  trail: Trail;
  labelText: string;
  /** 만든 다음 프레임부터 true. Cesium 이 개체를 받아들인 뒤에만 추적 대상으로 삼을 수 있다 */
  ready: boolean;
}

const SELECTED = Color.fromCssColorString('#ffd23f');
const OTHER = Color.fromCssColorString('#ffffff');
const BEHIND = Color.fromCssColorString('#00d5ff');
const MISSION = Color.fromCssColorString('#4fd1ff');
const DRAFT = Color.fromCssColorString('#ffb347');

const FENCE = Color.fromCssColorString('#38dcff');
const ZONE_PROHIBITED = Color.fromCssColorString('#ff4d5e');
const ZONE_RESTRICTED = Color.fromCssColorString('#ffb020');
const RALLY = Color.fromCssColorString('#c79bff');
const VIEWSHED = Color.fromCssColorString('#3df07c');

export function createMapView(ctx: PanelContext): Panel {
  const el = h('div', 'panel map-view');
  const canvasHost = h('div', 'cesium-host');
  el.append(canvasHost);
  const viewer: Viewer = createViewer(canvasHost, { interactive: true });
  const stopAsking = ctx.store.subscribe(() => {
    const f = ctx.store.selected?.frame;
    if (f) { placeKnown(f); window.setTimeout(() => stopAsking(), 0); }
  });
  watchMap(viewer, canvasHost, ctx.store, ctx.session);
  // 개발 중 화면 검증용 (배포 빌드에는 들어가지 않는다)
  if (import.meta.env.DEV || new URLSearchParams(window.location.search).get('debug') === '1') (window as unknown as { __gcsViewer?: unknown }).__gcsViewer = viewer;
  if (import.meta.env.DEV || new URLSearchParams(window.location.search).get('debug') === '1') { (window as unknown as { __gcsSession?: unknown }).__gcsSession = ctx.session; (window as unknown as { __gcsBus?: unknown }).__gcsBus = ctx.bus; }
  const { scene } = viewer;

  const tools = h('div', 'map-tools');
  const followButton = h('button', 'tool-button follow-toggle active', '따라가기');
  followButton.title = '켜면 선택한 기체가 화면 가운데에 머뭅니다';
  // 지점 고르기: 지도를 눌러도 되고, 좌표(위경도 · 도분초 · MGRS · UTM)를 쳐 넣어도 된다
  const pickHint = h('div', 'pick-hint');
  const pickText = h('span', 'pick-text', '지도에서 누르기');
  /** 구역을 끄는 동안 안내 줄에 보일 크기 */
  let sizingText = '';
  const pickInput = document.createElement('input');
  pickInput.className = 'pick-input';
  pickInput.type = 'search';
  pickInput.placeholder = '또는 좌표 · MGRS 입력 후 Enter';
  pickHint.append(pickText, pickInput);
  tools.append(followButton);
  el.append(tools, pickHint);

  const visuals = new Map<number, VehicleVisual>();
  let follow = true;
  /** 끌어서 보내는 중인 기체 */
  let sending: { id: number; from: { x: number; y: number }; moved: boolean } | null = null;
  // 새로고침해도 보던 자리 그대로: 마지막 시점과 따라가기 여부를 기억한다
  interface SavedCam { lon: number; lat: number; h: number; heading: number; pitch: number; follow: boolean; vLon?: number; vLat?: number }
  let savedCam: SavedCam | null = null;
  try { savedCam = JSON.parse(window.localStorage.getItem('gcs-last-cam') ?? 'null') as SavedCam | null; } catch { savedCam = null; }
  if (savedCam && savedCam.follow === false) follow = false;
  // 기체의 첫 위치가 오기를 기다리지 않고 바로 지난번 자리로 간다: 그동안(약 10초) 지구 전체 화면에서 아무것도 받지 않고 있었다
  if (savedCam && Number.isFinite(savedCam.lon) && Number.isFinite(savedCam.lat) && savedCam.h > 0 && savedCam.h < 100_000) {
    viewer.camera.setView({ destination: Cartesian3.fromDegrees(savedCam.lon, savedCam.lat, savedCam.h), orientation: { heading: savedCam.heading, pitch: savedCam.pitch, roll: 0 } });
  }
  window.setInterval(() => {
    if (!framedOnce || viewer.isDestroyed()) return;
    const c = viewer.camera.positionCartographic;
    const at = ctx.store.selected?.frame;
    try {
      window.localStorage.setItem('gcs-last-cam', JSON.stringify({ lon: CesiumMath.toDegrees(c.longitude), lat: CesiumMath.toDegrees(c.latitude), h: c.height, heading: viewer.camera.heading, pitch: viewer.camera.pitch, follow, vLon: at?.lonDeg, vLat: at?.latDeg }));
    } catch { /* 저장 못 해도 동작은 한다 */ }
  }, 2000);

  // 조작: 왼쪽 끌기 = 이동 · 오른쪽 끌기 = 돌리기/기울이기 · 휠 = 확대 (흔한 3D 지도와 같게)
  {
    const ctl = viewer.scene.screenSpaceCameraController;
    ctl.tiltEventTypes = [CameraEventType.RIGHT_DRAG, CameraEventType.MIDDLE_DRAG, CameraEventType.PINCH, { eventType: CameraEventType.LEFT_DRAG, modifier: KeyboardEventModifier.CTRL }];
    ctl.zoomEventTypes = [CameraEventType.PINCH]; // 휠은 아래에서 직접 다룬다
    ctl.lookEventTypes = [];
    // 기울이다가 시야가 땅 밑으로 내려가지 않게: 지평선 아래로는 못 기울이고, 그래도 땅에 닿으면 땅 위로 밀어 올린다
    ctl.enableCollisionDetection = true;
    ctl.maximumTiltAngle = CesiumMath.toRadians(84);
    ctl.minimumZoomDistance = 8;
    const MIN_ABOVE_M = 4;
    const MAX_PITCH = CesiumMath.toRadians(-6);
    const scratchUp = new Cartesian3();
    let groundWas = Number.POSITIVE_INFINITY;
    let groundAtMs = 0;
    viewer.scene.preRender.addEventListener(() => {
      const camera = viewer.camera;
      // 자유 시점: 지평선 위(하늘)로는 고개를 들지 못한다. 넘어가면 지도가 화면 아래로 사라진다
      if (Matrix4.equals(camera.transform, Matrix4.IDENTITY) && camera.pitch > MAX_PITCH) camera.setView({ orientation: { heading: camera.heading, pitch: MAX_PITCH, roll: 0 } });
      const carto = camera.positionCartographic;
      // 땅 높이 재기는 비싸다(장면마다 재면 끄는 동안 장면의 5~10%가 여기에 든다): 땅에서 150 m 넘게 떠 있으면 0.25초에 한 번만 잰다
      const tNow = performance.now();
      if (carto.height > groundWas + 150 && tNow - groundAtMs < 250) return;
      const ground = viewer.scene.globe.getHeight(carto);
      if (ground === undefined) return;
      groundWas = ground; groundAtMs = tNow;
      const lack = ground + MIN_ABOVE_M - carto.height;
      if (lack <= 0) return;
      if (Matrix4.equals(camera.transform, Matrix4.IDENTITY)) {
        // 자유 시점: 그 자리에서 수직으로 올린다
        viewer.scene.globe.ellipsoid.geodeticSurfaceNormal(camera.positionWC, scratchUp);
        Cartesian3.add(camera.position, Cartesian3.multiplyByScalar(scratchUp, lack, scratchUp), camera.position);
      } else {
        // 기체를 따라가는 중: 기체를 계속 바라보면서 카메라만 올린다 (기체 기준 좌표의 z 가 위쪽)
        camera.position.z += lack;
        Cartesian3.normalize(Cartesian3.negate(camera.position, camera.direction), camera.direction);
        Cartesian3.normalize(Cartesian3.cross(camera.direction, Cartesian3.UNIT_Z, camera.right), camera.right);
        Cartesian3.normalize(Cartesian3.cross(camera.right, camera.direction, camera.up), camera.up);
      }
    });
    // 따라가는 중의 휠: 기체까지의 거리를 늘리고 줄인다. 엔진 기본 동작은 화면 가운데에 걸린 물체(앞을 가린 건물)까지만 다가가서,
    // 건물 사이에 있는 기체는 79 m 앞에서 확대가 막혔다
    let wantRange = 0;
    // 자유 시점의 휠: 마우스가 가리킨 땅 쪽으로 한 칸에 약 17 % 씩 다가가고 물러난다.
    // 엔진 기본 휠은 장면 수에 따라 움직이는 양이 달라져, 화면이 무거우면 열 칸을 돌려도 20 % 밖에 안 움직였다
    let pivot: Cartesian3 | null = null;
    /** 아직 덜 움직인 양 (자연로그 배율. 음수면 다가가기) */
    let owed = 0;
    let zoomAt = 0;
    const FREE_MIN_M = 25;
    const FREE_MAX_M = 2_000_000;
    /** 확대(음수)·축소(양수). power 는 자연로그 배율, at 은 화면 위의 자리 (없으면 지도 가운데) */
    const zoomBy = (power: number, at?: { x: number; y: number }): void => {
      if (viewer.trackedEntity && !Matrix4.equals(viewer.camera.transform, Matrix4.IDENTITY)) {
        const now = Cartesian3.magnitude(viewer.camera.position);
        wantRange = Math.min(30_000, Math.max(12, (wantRange || now) * Math.exp(power)));
        viewer.scene.requestRender();
        return;
      }
      viewer.camera.cancelFlight();
      const now = performance.now();
      if (!pivot || now - zoomAt > 250) {
        const r = viewer.canvas.getBoundingClientRect();
        // 건물이 앞에 있으면 건물 겉면까지만 다가간다. 땅만 보고 잡으면 건물을 뚫고 뒤쪽 땅까지 들어가 뭉갠 화면만 남는다
        const hitAt = (x: number, y: number): Cartesian3 | undefined => {
          const spot = new Cartesian2(x, y);
          const ray = viewer.camera.getPickRay(spot);
          const ground = ray ? viewer.scene.globe.pick(ray, viewer.scene) : undefined;
          const solid = viewer.scene.pickPositionSupported ? viewer.scene.pickPosition(spot) : undefined;
          if (!solid) return ground;
          const eye = viewer.camera.positionWC;
          return !ground || Cartesian3.distance(eye, solid) < Cartesian3.distance(eye, ground) ? solid : ground;
        };
        const hit = (at ? hitAt(at.x - r.left, at.y - r.top) : undefined) ?? hitAt(r.width / 2, r.height / 2) ?? hitAt(r.width / 2, r.height * 0.85);
        if (!hit) return;
        pivot = Cartesian3.clone(hit);
      }
      zoomAt = now;
      owed += power;
      viewer.scene.requestRender();
    };
    const wheelPower = (e: WheelEvent): number => {
      const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
      // 터치패드 오므리기는 ctrl 이 붙은 아주 작은 휠로 온다: 손가락이 벌어진 만큼 그대로 커지게 한다
      if (e.ctrlKey && Math.abs(dy) < 50) return dy * 0.01;
      return Math.max(-240, Math.min(240, dy)) * 0.0016;
    };
    canvasHost.addEventListener('wheel', (e) => {
      e.preventDefault();
      e.stopPropagation();
      zoomBy(wheelPower(e), { x: e.clientX, y: e.clientY });
    }, { capture: true, passive: false });
    // 지도 위에 떠 있는 것(작은 화면·아래 단추·상태 줄·알림) 위에서 휠을 굴려도 지도가 움직인다. 스스로 스크롤되는 목록은 건드리지 않는다
    window.addEventListener('wheel', (e) => {
      const on = e.target as HTMLElement | null;
      if (compact || !on?.closest?.('.slot-pip, .dock, .dock-status, .dock-corner, .alert-layer, .alert-card, .top-bar, .map-tools, .map-zoom, .manual-bar')) return;
      for (let p: HTMLElement | null = on; p && p !== document.body; p = p.parentElement) {
        if (p.scrollHeight > p.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(p).overflowY)) return;
      }
      e.preventDefault();
      zoomBy(wheelPower(e));
    }, { capture: true, passive: false }); // 작은 화면(엔진)이 휠을 먼저 삼키므로 그보다 앞에서 받는다
    // 확대·축소 단추: 한 번 누르면 한 단계, 누르고 있으면 계속
    const zoomBox = h('div', 'map-zoom');
    for (const [sign, text, name] of [[-1, '+', '확대'], [1, '−', '축소']] as const) {
      const b = h('button', 'map-zoom-button', text);
      b.title = `${name} (${text === '+' ? '+' : '-'} 키)`;
      b.setAttribute('aria-label', name);
      let hold = 0;
      const stop = (): void => { window.clearTimeout(hold); hold = 0; };
      const again = (): void => { zoomBy(sign * 0.14); hold = window.setTimeout(again, 90); };
      b.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        stop();
        zoomBy(sign * 0.4);
        hold = window.setTimeout(again, 380);
      });
      for (const ev of ['pointerup', 'pointerleave', 'pointercancel'] as const) b.addEventListener(ev, stop);
      window.addEventListener('blur', stop);
      // 키보드(Tab 뒤 Enter)로 누른 것은 pointerdown 이 없다
      b.addEventListener('click', (e) => { if (e.detail === 0) zoomBy(sign * 0.4); });
      zoomBox.append(b);
    }
    el.append(zoomBox);
    let zoomFrame = 0;
    viewer.scene.preUpdate.addEventListener(() => {
      const t = performance.now();
      const dt = Math.min(200, t - zoomFrame);
      zoomFrame = t;
      if (!owed || !pivot) return;
      if (!Matrix4.equals(viewer.camera.transform, Matrix4.IDENTITY)) { owed = 0; return; }
      // 지난 시간만큼 나아간다: 장면이 느려도 같은 시간에 같은 만큼 움직인다
      const part = Math.abs(owed) < 0.004 ? owed : owed * (1 - Math.exp(-dt / 70));
      owed = part === owed ? 0 : owed - part;
      const away = Cartesian3.subtract(viewer.camera.position, pivot, new Cartesian3());
      const d = Cartesian3.magnitude(away);
      const next = Math.min(FREE_MAX_M, Math.max(Math.min(FREE_MIN_M, d), d * Math.exp(part)));
      Cartesian3.multiplyByScalar(away, next / d, away);
      Cartesian3.add(pivot, away, viewer.camera.position);
      if (owed) viewer.scene.requestRender();
    });
    viewer.scene.preUpdate.addEventListener(() => {
      if (!wantRange) return;
      const camera = viewer.camera;
      if (!viewer.trackedEntity || Matrix4.equals(camera.transform, Matrix4.IDENTITY)) { wantRange = 0; return; }
      const now = Cartesian3.magnitude(camera.position);
      const next = now + (wantRange - now) * 0.35;
      const done = Math.abs(wantRange - next) < Math.max(0.2, wantRange * 0.004);
      Cartesian3.multiplyByScalar(camera.position, (done ? wantRange : next) / now, camera.position);
      if (done) wantRange = 0;
      viewer.scene.requestRender();
    });
    // 따라가는 중에 지도를 끌면 따라가기를 풀고 바로 움직인다 (따라가기 단추를 먼저 끌 필요가 없다)
    let downAt: { x: number; y: number } | null = null;
    viewer.canvas.addEventListener('pointerdown', (e) => { downAt = e.button === 0 && !e.shiftKey && !sending ? { x: e.clientX, y: e.clientY } : null; });
    viewer.canvas.addEventListener('pointermove', (e) => {
      if (!downAt || !follow || Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) < 8) return;
      follow = false;
      applyFollow();
    });
    window.addEventListener('pointerup', () => { downAt = null; });
    window.addEventListener('keydown', (e) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'f' || e.key === 'F') { follow = !follow; applyFollow(); }
      if (!compact && (e.key === '+' || e.key === '=')) zoomBy(-0.4);
      if (!compact && (e.key === '-' || e.key === '_')) zoomBy(0.4);
      // N: 북쪽이 위로
      if (e.key === 'n' || e.key === 'N') {
        const c = viewer.camera.positionCartographic;
        viewer.camera.flyTo({ destination: Cartesian3.fromRadians(c.longitude, c.latitude, c.height), orientation: { heading: 0, pitch: viewer.camera.pitch, roll: 0 }, duration: 0.5 });
      }
    });

    // Shift + 끌기: 네모 안의 기체를 한 묶음으로 고른다
    const box = h('div', 'select-box');
    viewer.container.append(box);
    let from: { x: number; y: number } | null = null;
    viewer.canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !e.shiftKey) return;
      const r = viewer.canvas.getBoundingClientRect();
      from = { x: e.clientX - r.left, y: e.clientY - r.top };
      ctl.enableInputs = false;
      viewer.canvas.setPointerCapture(e.pointerId);
    });
    viewer.canvas.addEventListener('pointermove', (e) => {
      if (!from) return;
      const r = viewer.canvas.getBoundingClientRect();
      const x = e.clientX - r.left;
      const y = e.clientY - r.top;
      box.style.cssText = `display:block;left:${Math.min(x, from.x)}px;top:${Math.min(y, from.y)}px;width:${Math.abs(x - from.x)}px;height:${Math.abs(y - from.y)}px`;
    });
    // 끌다가 창 밖에서 놓치는 등 중간에 끊기면 조작을 되살린다 (안 그러면 이동·확대가 통째로 막힌 채 남는다)
    viewer.canvas.addEventListener('pointercancel', () => { if (from) { from = null; box.style.display = 'none'; ctl.enableInputs = true; } });
    viewer.canvas.addEventListener('pointerup', (e) => {
      if (!from) return;
      const r = viewer.canvas.getBoundingClientRect();
      const x0 = Math.min(from.x, e.clientX - r.left);
      const x1 = Math.max(from.x, e.clientX - r.left);
      const y0 = Math.min(from.y, e.clientY - r.top);
      const y1 = Math.max(from.y, e.clientY - r.top);
      from = null;
      box.style.display = 'none';
      ctl.enableInputs = true;
      if (x1 - x0 < 6 || y1 - y0 < 6) return;
      const ids: number[] = [];
      for (const [id, v] of visuals) {
        const p = viewer.scene.cartesianToCanvasCoordinates(v.position);
        if (p && p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1) ids.push(id);
      }
      if (!ids.length) return;
      ids.sort((a, b) => a - b);
      ctx.session.selectGroup(ids);
      // 묶었으면 바로 시킬 수 있게 연다
      droneMenu.open(ids[0]);
    });
  }
  let compact = false;
  let framedOnce = false;

  // ----- 드론을 직접 눌러 고르고 시킨다 -----
  const scratchTo = new Cartesian3();
  /** 화면에서 기체가 보이는 자리. 카메라 뒤이거나 화면 밖이면 null */
  function screenOf(sysId: number): { x: number; y: number } | null {
    const v = visuals.get(sysId);
    if (!v?.ready) return null;
    const cam = viewer.camera;
    if (Cartesian3.dot(Cartesian3.subtract(v.position, cam.positionWC, scratchTo), cam.directionWC) <= 0) return null;
    const p = viewer.scene.cartesianToCanvasCoordinates(v.position);
    return p && p.x >= 0 && p.y >= 0 && p.x <= viewer.canvas.clientWidth && p.y <= viewer.canvas.clientHeight ? { x: p.x, y: p.y } : null;
  }
  /** 그 자리에서 가장 가까운 기체. 작은 점을 정확히 맞추지 않아도 잡히게 한다 */
  function vehicleNear(x: number, y: number, withinPx: number): number | null {
    let best: number | null = null;
    let far = withinPx;
    for (const id of visuals.keys()) {
      const p = screenOf(id);
      const d = p ? Math.hypot(p.x - x, p.y - y) : Infinity;
      if (d < far) { far = d; best = id; }
    }
    return best;
  }
  const droneMenu = createDroneMenu(ctx, el, screenOf);
  viewer.scene.postRender.addEventListener(() => droneMenu.follow());
  const pathEditor = createPathEditor(ctx, viewer, el, canvasHost, { blocked: () => compact || pickingNow(), vehicleNear });

  // 날고 있는 기체를 끌어다 놓으면 그 자리로 보낸다. 놓은 뒤에는 「지점 이동」과 똑같이 지형·공역을 점검하고 확인을 받는다
  const sendLine = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  sendLine.setAttribute('class', 'send-line');
  sendLine.innerHTML = '<line/><circle r="9"/>';
  const sendTip = h('div', 'send-tip');
  el.append(sendLine, sendTip);
  const pickingNow = (): boolean => {
    const s = ctx.store.state;
    return s.pickingGoto || s.pickingPoint !== null || s.pickingRecon !== null || !!s.pickingPath;
  };
  const canSend = (id: number): boolean => {
    const v = ctx.store.state.vehicles[id];
    return !!v && v.link !== 'lost' && isFlying(v.frame) && ctx.store.state.server === 'ok';
  };
  const local = (e: PointerEvent): { x: number; y: number } => {
    const r = viewer.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const endSend = (): void => {
    if (!sending) return;
    sending = null;
    sendLine.classList.remove('on');
    sendTip.classList.remove('on');
    viewer.scene.screenSpaceCameraController.enableInputs = !compact;
  };
  canvasHost.addEventListener('pointerdown', (e) => {
    if (compact || e.button !== 0 || e.shiftKey || e.ctrlKey || pickingNow()) return;
    const at = local(e);
    const id = vehicleNear(at.x, at.y, 22);
    if (id === null || !canSend(id)) return;
    sending = { id, from: at, moved: false };
    viewer.scene.screenSpaceCameraController.enableInputs = false;
  }, true);
  window.addEventListener('pointermove', (e) => {
    if (!sending) {
      if (e.buttons === 0 && e.target === viewer.canvas && !compact) {
        const at = local(e);
        canvasHost.classList.toggle('on-drone', !pickingNow() && vehicleNear(at.x, at.y, 22) !== null);
      }
      return;
    }
    const at = local(e);
    if (!sending.moved && Math.hypot(at.x - sending.from.x, at.y - sending.from.y) < 8) return;
    if (!sending.moved) { sending.moved = true; droneMenu.close(); ctx.session.select(sending.id); }
    const start = screenOf(sending.id) ?? sending.from;
    const line = sendLine.querySelector('line')!;
    line.setAttribute('x1', String(start.x)); line.setAttribute('y1', String(start.y));
    line.setAttribute('x2', String(at.x)); line.setAttribute('y2', String(at.y));
    const dot = sendLine.querySelector('circle')!;
    dot.setAttribute('cx', String(at.x)); dot.setAttribute('cy', String(at.y));
    sendLine.classList.add('on');
    const ray = viewer.camera.getPickRay(new Cartesian2(at.x, at.y));
    const ground = ray ? viewer.scene.globe.pick(ray, viewer.scene) : undefined;
    const f = ctx.store.state.vehicles[sending.id]?.frame;
    let far = '';
    if (ground && f) {
      const c = Cartographic.fromCartesian(ground);
      far = formatDistance(distanceM({ latDeg: f.latDeg, lonDeg: f.lonDeg }, { latDeg: CesiumMath.toDegrees(c.latitude), lonDeg: CesiumMath.toDegrees(c.longitude) }));
    }
    setText(sendTip, `${vehicleName(sending.id)} 보내기${far ? ` · ${far}` : ''}`);
    sendTip.style.transform = `translate(${at.x + 18}px, ${at.y - 14}px)`;
    sendTip.classList.add('on');
  });
  window.addEventListener('pointerup', (e) => {
    const s = sending;
    if (!s) return;
    endSend();
    // 단추·창 위에 놓으면 취소로 본다
    if (!s.moved || !canSend(s.id) || document.elementFromPoint(e.clientX, e.clientY) !== viewer.canvas) return;
    const at = local(e);
    const point = pointAt(new Cartesian2(at.x, at.y));
    if (point) emit<GeoPoint>(ctx.bus, 'goto-picked', point);
  });
  window.addEventListener('pointercancel', endSend);
  window.addEventListener('blur', endSend);
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || (!sending && !droneMenu.isOpen())) return;
    endSend();
    droneMenu.close();
    e.stopImmediatePropagation();
  }, true);

  /** 명령을 받을 기체들 (고른 한 대 또는 묶음). 지도에서 같은 색으로 보인다 */
  let chosen = new Set<number>();
  ctx.store.subscribe((s) => { chosen = new Set(s.groupAll ? groupMembers(s).map((v) => v.info.sysId) : s.selectedSysId !== null ? [s.selectedSysId] : []); });

  const newTrail = createTrails(viewer);
  function ensureVisual(entry: VehicleEntry): VehicleVisual {
    const sysId = entry.info.sysId;
    let v = visuals.get(sysId);
    if (v) return v;
    const visual: VehicleVisual = {
      entity: undefined as unknown as Entity,
      position: new Cartesian3(), orientation: new Quaternion(), ground: new Cartesian3(),
      trail: newTrail(), labelText: '', ready: false,
    };
    visual.entity = viewer.entities.add({
      id: `vehicle-${sysId}`,
      position: new CallbackPositionProperty(() => visual.position, false),
      orientation: new CallbackProperty(() => visual.orientation, false),
      // 강 쪽이 아니라 도심 건물이 배경에 들어오도록 북동쪽 위에서 내려다본다
      viewFrom: new Cartesian3(300, 380, 210),
      model: {
        uri: droneModelUri(profileFor(entry.info.vehicleType).key), minimumPixelSize: 64, maximumScale: 160, shadows: ShadowMode.ENABLED,
        // 윤곽선: 고른 기체만. 윤곽선은 모형을 한 번 더 그리는 일이라 30대 모두에 두르면 화면이 느려진다 (나머지는 자리 점으로 보인다)
        silhouetteColor: SELECTED,
        silhouetteSize: new CallbackProperty(() => (chosen.has(sysId) ? 2 : 0), false),
        // 하늘빛 반사 계산은 끈다: 작은 기체 모형에서는 차이가 안 보이는데, 그 계산용 프로그램을 만드느라 첫 화면이 몇 초 멈춘다
        environmentMapOptions: { enabled: false },
        // 프로펠러는 시동이 걸렸을 때만 돈다
        runAnimations: new CallbackProperty(() => ctx.store.state.vehicles[sysId]?.frame?.armed ?? false, false),
      },
      // 건물·산에 가려도 보이는 자리 표시: 모형은 건물 뒤로 숨을 수 있지만 이 점은 늘 위에 그린다
      point: {
        pixelSize: new CallbackProperty(() => (chosen.has(sysId) ? 13 : 9), false),
        color: new CallbackProperty(() => (chosen.has(sysId) ? SELECTED : BEHIND), false),
        outlineColor: Color.BLACK, outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY,
        // 아주 가까이서는 모형이 크게 보이므로 점을 흐리게 한다
        translucencyByDistance: new NearFarScalar(40, 0, 140, 1),
      },
      label: {
        text: new CallbackProperty(() => visual.labelText, false),
        font: '700 16px "Segoe UI", "Malgun Gothic", sans-serif',
        fillColor: new CallbackProperty(() => (chosen.has(sysId) ? SELECTED : OTHER), false),
        outlineColor: Color.BLACK, outlineWidth: 3, style: LabelStyle.FILL_AND_OUTLINE,
        showBackground: true, backgroundColor: Color.fromCssColorString('#0b1118').withAlpha(0.9),
        backgroundPadding: new Cartesian2(7, 4),
        pixelOffset: new Cartesian2(0, -34), verticalOrigin: VerticalOrigin.BOTTOM,
        horizontalOrigin: HorizontalOrigin.CENTER, disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    });
    visuals.set(sysId, visual);
    v = visual;
    return v;
  }

  scene.preUpdate.addEventListener(() => {
    const now = performance.now();
    const state = ctx.store.state;
    for (const v of visuals.values()) v.ready = true;
    const entries = Object.values(state.vehicles);
    const many = entries.length > 6;
    for (const entry of entries) {
      const pose = displayPose(entry, now);
      if (!pose || !entry.frame) continue;
      const v = ensureVisual(entry);
      posePosition(pose, v.position);
      poseOrientation(pose, v.orientation);
      const f = entry.frame;
      const groundH = f.terrainM === null ? 0 : f.terrainM + entry.datumOffsetM;
      Cartesian3.fromDegrees(pose.lonDeg, pose.latDeg, groundH, undefined, v.ground);
      const lost = entry.link === 'lost' ? ' · 연결 끊김' : '';
      // 여러 대(7대 이상)면 고른 기체만 자세히, 나머지는 번호만 (이름표가 서로 덮는다)
      const crowd = many && entry.info.sysId !== state.selectedSysId;
      v.labelText = crowd ? `${entry.info.sysId}${lost}` : `${vehicleName(entry.info.sysId)} · ${f.mode} · ${f.altRelM.toFixed(0)} m${lost}`;
      v.trail.move(v.position, v.ground);
    }
    const selected = ctx.store.selected;
    if (selected?.frame && !framedOnce) {
      framedOnce = true;
      const v = visuals.get(selected.info.sysId);
      const near = savedCam && v ? Cartesian3.distance(Cartesian3.fromDegrees(savedCam.lon, savedCam.lat, 0), v.position) < 30_000
        // 운용 장소가 바뀌었으면(기체가 지난번 자리에서 3 km 넘게 떨어져 있으면) 지난번 시점을 버리고 기체가 있는 새 장소로 간다
        && Cartesian3.distance(Cartesian3.fromDegrees(savedCam.vLon ?? savedCam.lon, savedCam.vLat ?? savedCam.lat, 0), v.position) < 3000 : false;
      if (savedCam && !follow && near) {
        viewer.camera.setView({ destination: Cartesian3.fromDegrees(savedCam.lon, savedCam.lat, savedCam.h), orientation: { heading: savedCam.heading, pitch: savedCam.pitch, roll: 0 } });
      } else if (savedCam && v && Cartesian3.distance(Cartesian3.fromDegrees(savedCam.lon, savedCam.lat, 0), v.position) < 2500) {
        // 따라가던 중이었고 기체가 그 근처에 있다: 이미 그 자리를 받아 두었으니 시점을 다시 잡지 않고 그대로 따라간다
        follow = true;
      } else if (v) {
        follow = true;
        viewer.camera.lookAt(v.position, new HeadingPitchRange(CesiumMath.toRadians(218), CesiumMath.toRadians(Number(new URLSearchParams(window.location.search).get('pitch') ?? -24)), Number(new URLSearchParams(window.location.search).get('range') ?? 520)));
        viewer.camera.lookAtTransform(Matrix4.IDENTITY);
      }
    }
    applyFollow();
  });

  /** 앞길에 아직 못 받은 건물이 있는가 */
  let aheadPending = false;
  // 건물을 다 받지 못했으면 빈 하늘로 보이는 곳을 믿지 않게 알린다
  const missing = h('div', 'map-missing', '건물 받는 중 · 빈 곳을 믿지 마세요');
  el.append(missing);
  let missingSince = 0;
  window.setInterval(() => {
    if (viewer.isDestroyed() || document.body.dataset.mapReady !== '1') return;
    // 화면에 보이는 것과, 날고 있을 때의 앞길만 본다. 보이지 않는 둘레를 천천히 미리 받는 것은 빈 곳이 아니다
    let waiting = aheadPending && document.body.dataset.flying === '1';
    for (let i = 0; i < viewer.scene.primitives.length && !waiting; i += 1) {
      const t = viewer.scene.primitives.get(i) as unknown;
      if (!(t instanceof Cesium3DTileset) || !t.show || t.tilesLoaded) continue;
      // 받는 중인 조각 가운데 화면 안에 들어오는 것이 있는가
      type Tile = { boundingSphere: BoundingSphere };
      const q = t as unknown as { _requestedTilesInFlight?: Tile[]; _processingQueue?: Tile[] };
      const cam = viewer.camera;
      const view = cam.frustum.computeCullingVolume(cam.positionWC, cam.directionWC, cam.upWC);
      waiting = [...(q._requestedTilesInFlight ?? []), ...(q._processingQueue ?? [])].some((tile) => view.computeVisibility({ intersectPlane: (plane: Plane) => BoundingSphere.intersectPlane(tile.boundingSphere, plane) } as never) !== Intersect.OUTSIDE);
    }
    const now = performance.now();
    missingSince = waiting ? missingSince || now : 0;
    missing.classList.toggle('on', missingSince > 0 && now - missingSince > 1200); // 잠깐씩 지나가는 것은 알리지 않는다
  }, 300);

  // 지도에 점을 찍는 작업(경로·수색 중심·랠리·이동 지점) 중에는 위에서 수직으로 내려다본다:
  // 기울여 보면 건물·산에 가려 찍는 자리가 어긋난다. 작업이 끝나면 보던 자리·각도로 돌아간다
  let wasPicking = false;
  let beforePick: { pitch: number; follow: boolean } | null = null;
  let tiltToken = 0;
  /**
   * 화면 가운데의 땅을 축으로, 거리와 방향은 그대로 두고 기울기만 부드럽게 바꾼다.
   * (날아가듯 옮기면 멀어졌다 다가오며 화면이 출렁인다. 보던 자리가 가운데에 그대로 있어야 자연스럽다)
   */
  /**
   * 화면의 한 점이 가리키는 땅. 그 자리의 땅 조각이 아직 안 왔으면 이륙 지점 높이의 평면으로 구한다:
   * 엔진은 그려진 땅만 찾으므로, 지도를 받는 중에 누른 경유점이 아무 말 없이 버려지고 지도도 세워지지 않았다
   */
  function groundAt(position: Cartesian2): Cartesian3 | undefined {
    const ray = viewer.camera.getPickRay(position);
    if (!ray) return undefined;
    const drawn = viewer.scene.globe.pick(ray, viewer.scene);
    if (drawn) return drawn;
    const entry = ctx.store.selected;
    const level = (entry?.info.home?.altMslM ?? 0) + (entry?.datumOffsetM ?? 0);
    const r = Ellipsoid.WGS84.radii;
    const hit = IntersectionTests.rayEllipsoid(ray, new Ellipsoid(r.x + level, r.y + level, r.z + level));
    return hit && hit.start > 0 && hit.start < 100_000 ? Ray.getPoint(ray, hit.start) : undefined;
  }
  function tiltTo(pitch: number, ms: number, done?: () => void, about?: Cartesian3): void {
    const cam = viewer.camera;
    const token = (tiltToken += 1);
    cam.cancelFlight();
    const canvas = viewer.scene.canvas;
    const hit = about ?? groundAt(new Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2));
    if (!hit) { done?.(); return; }
    const centre = Cartesian3.clone(hit);
    const range = Math.min(20_000, Math.max(80, Cartesian3.distance(cam.positionWC, centre)));
    const heading = cam.heading;
    const from = cam.pitch;
    // 시계가 아니라 그린 장면을 따라 나아간다: 한 장면이 오래 걸려도 각도를 건너뛰지 않는다 (건너뛰면 지도가 사라졌다 나타난 것처럼 보인다)
    let done01 = 0;
    let last = performance.now();
    const step = (): void => {
      if (token !== tiltToken || viewer.isDestroyed()) return;
      const now = performance.now();
      done01 += Math.min(now - last, 80) / ms;
      last = now;
      const k = Math.min(1, done01);
      const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2; // 천천히 출발해 천천히 멈춘다
      cam.lookAt(centre, new HeadingPitchRange(heading, from + (pitch - from) * e, range));
      cam.lookAtTransform(Matrix4.IDENTITY);
      viewer.scene.requestRender();
      if (k < 1) window.requestAnimationFrame(step);
      else done?.();
    };
    window.requestAnimationFrame(step);
  }
  function enterTopDown(): void {
    const cam = viewer.camera;
    if (cam.pitch < CesiumMath.toRadians(-80)) { beforePick = null; return; }
    beforePick = { pitch: cam.pitch, follow };
    // 기체를 따라가던 중이면 기체를 가운데 두고 꺾는다.
    // (화면 가운데의 땅을 축으로 삼으면, 비스듬히 볼 때는 그 땅이 기체 한참 뒤라서 꺾고 나면 엉뚱한 곳이 가운데에 온다)
    const id = ctx.store.state.selectedSysId;
    const at = follow && id !== null ? visuals.get(id)?.entity.position?.getValue(viewer.clock.currentTime) : undefined;
    follow = false;
    applyFollow();
    cam.lookAtTransform(Matrix4.IDENTITY);
    tiltTo(CesiumMath.toRadians(-89.5), 900, undefined, at ? Cartesian3.clone(at) : undefined);
  }
  function leaveTopDown(): void {
    const b = beforePick;
    beforePick = null;
    if (!b) return;
    // 작업하며 옮겨 간 자리는 그대로 두고 기울기만 되돌린다. 따라가던 중이었으면 그 뒤에 다시 따라간다
    tiltTo(b.pitch, 900, () => { if (b.follow) { follow = true; applyFollow(); } });
  }

  function applyFollow(): void {
    const id = ctx.store.state.selectedSysId;
    const visual = follow && id !== null ? visuals.get(id) : undefined;
    const target = visual?.ready ? visual.entity : undefined;
    if (viewer.trackedEntity !== target) {
      // 다른 기체로 옮겨 가도 보던 거리·방향을 지킨다 (안 그러면 누를 때마다 배율이 처음 값으로 돌아간다)
      if (target && viewer.trackedEntity && !Matrix4.equals(viewer.camera.transform, Matrix4.IDENTITY)) target.viewFrom = new ConstantPositionProperty(Cartesian3.clone(viewer.camera.position));
      viewer.trackedEntity = target;
    }
    followButton.classList.toggle('active', follow);
  }
  followButton.addEventListener('click', () => {
    follow = !follow;
    applyFollow();
  });

  // ----- 앞길의 건물 미리 받기 -----
  // 따라가는 기체가 6~60초 뒤에 있을 자리에서 지금과 같은 각도로 볼 화면들. 임무를 만들어 두었으면 이륙하기 전에 그 길 전체를 받는다
  /**
   * 지금 화면의 둘레. 전에는 기체를 따라갈 때만 미리 받아서, 지도를 손으로 조금만 옮겨도 건물 70~100조각이 비었고 다 차는 데 5~14초가 걸렸다.
   * 보던 자리와 카메라 둘레를 먼저, 그다음 옮겨 가던 쪽부터 사방을 받는다. 임무 창이 열려 있으면 곧 지도를 세우므로 똑바로 내려다본 모습도 받는다
   */
  let lastFocus: Cartesian3 | null = null;
  const heading2 = new Cartesian3();
  /** 카메라가 옮겨 가는 빠르기 (m/s, 땅과 나란한 성분). 끄는 동안 가는 쪽 앞을 먼저 받는 데 쓴다 */
  let eyeWas: Cartesian3 | null = null;
  let eyeAt = 0;
  const drift = new Cartesian3();
  /** 마우스가 가리키는 자리: 휠로 확대하면 그리로 들어간다 */
  let pointerAt: Cartesian2 | null = null;
  viewer.canvas.addEventListener('pointermove', (e) => { pointerAt = new Cartesian2(e.offsetX, e.offsetY); });
  viewer.canvas.addEventListener('pointerleave', () => { pointerAt = null; });
  /**
   * 확대해 들어갈 자리. 높은 데서는 건물이 거의 안 보여 받아 둔 것이 없으므로, 확대하면 건물이 그제야 하나씩 섰다.
   * 가리키는 자리(없으면 화면 가운데)로 절반 · 4분의 1 · 8분의 1 · 16분의 1 거리까지 들어간 화면을 미리 받는다
   */
  const zoomInViews = (eye: Cartesian3, camUp: Cartesian3): View[] => {
    const target = (pointerAt && groundAt(pointerAt)) ?? groundAt(new Cartesian2(viewer.canvas.clientWidth / 2, viewer.canvas.clientHeight / 2));
    if (!target) return [];
    const far = Cartesian3.distance(eye, target);
    if (far < 700 || far > 60_000) return [];
    const to = Cartesian3.normalize(Cartesian3.subtract(target, eye, new Cartesian3()), new Cartesian3());
    const out: View[] = [];
    for (const part of [0.5, 0.25, 0.125, 0.0625]) {
      const d = far * part;
      if (d < 300 || d > 5000) continue;
      // 휠 확대는 가리키는 자리를 화면의 같은 곳에 둔 채 들어간다: 눈에서 그 자리로 가는 줄 위를 따라간다
      const at = Cartesian3.add(eye, Cartesian3.multiplyByScalar(to, far - d, new Cartesian3()), new Cartesian3());
      out.push({ position: at, direction: Cartesian3.clone(viewer.camera.directionWC), up: camUp, center: target, radiusM: Math.min(2600, Math.max(350, d * 1.2)) });
    }
    return out;
  };
  const aroundView = (): View[] => {
    const cam = viewer.camera;
    const focus = groundAt(new Cartesian2(viewer.canvas.clientWidth / 2, viewer.canvas.clientHeight / 2));
    const eye = Cartesian3.clone(cam.positionWC);
    const up = Ellipsoid.WGS84.geodeticSurfaceNormal(eye, new Cartesian3());
    const flat = (v: Cartesian3): Cartesian3 => Cartesian3.subtract(v, Cartesian3.multiplyByScalar(up, Cartesian3.dot(v, up), new Cartesian3()), new Cartesian3());
    const right = Cartesian3.normalize(flat(cam.rightWC), new Cartesian3());
    const ahead = Cartesian3.cross(up, right, new Cartesian3());
    const height = Math.max(50, cam.positionCartographic.height);
    if (height > 6000) return zoomInViews(eye, Cartesian3.clone(cam.upWC)); // 건물이 거의 보이지 않는 높이: 확대해 들어갈 자리만
    // 낮게 기울여 보면 화면 가운데가 아주 멀다: 그때는 앞쪽 1.5 km 를 본다
    const far = focus ? Cartesian3.distance(eye, focus) : Number.POSITIVE_INFINITY;
    const centre = focus && far < 5000 ? focus : Cartesian3.add(eye, Cartesian3.multiplyByScalar(ahead, 1500, new Cartesian3()), new Cartesian3());
    const range = Math.min(far, 5000);
    const reach = Math.min(1800, Math.max(350, range * 0.9));
    const dir = Cartesian3.clone(cam.directionWC);
    const camUp = Cartesian3.clone(cam.upWC);
    if (lastFocus && Cartesian3.distance(lastFocus, centre) > reach * 0.05) { Cartesian3.subtract(centre, lastFocus, heading2); lastFocus = centre; }
    lastFocus ??= centre;
    // 화면 맨 위가 닿는 곳까지가 둘레다. 화면 가운데까지의 거리로 잡으면, 지도를 돌렸을 때 위쪽 블록이 통째로 빈다
    const fovY = (cam.frustum as PerspectiveFrustum).fovy ?? 0.6;
    const ground = Math.min(height, range);
    const dip = -(cam.pitch + fovY / 2);
    const edge = Math.min(2600, Math.max(reach, (dip > 0.05 ? ground / Math.tan(Math.min(dip, 1.5)) : 2600) * 1.15));
    const views: View[] = [{ position: eye, direction: dir, up: camUp, center: eye, radiusM: edge }];
    // 옮겨 가는 중이면 가는 쪽 앞(2초 · 4초 · 6초 뒤에 있을 자리)이 먼저다.
    // 전에는 움직일 때마다 '지금 자리'부터 다시 받아서, 끄는 동안에는 앞쪽을 끝내 받지 못했다 (1.5 km 를 끌면 장면의 30%에서 건물이 덜 와 있고, 멈춘 뒤에도 4초 넘게 걸렸다)
    const tNow = performance.now();
    if (eyeWas && tNow - eyeAt > 100) {
      const v = flat(Cartesian3.subtract(eye, eyeWas, new Cartesian3()));
      Cartesian3.multiplyByScalar(v, 1000 / (tNow - eyeAt), v);
      Cartesian3.lerp(drift, v, 0.6, drift);
    }
    if (!eyeWas || tNow - eyeAt > 100) { eyeWas = eye; eyeAt = tNow; }
    const speed = Cartesian3.magnitude(drift);
    if (speed > 25 && speed < 3000) {
      const lead = [6, 4, 2].map((sec) => {
        const move = Cartesian3.multiplyByScalar(drift, Math.min(sec, 2600 / speed), new Cartesian3());
        const at = Cartesian3.add(eye, move, new Cartesian3());
        return { position: at, direction: dir, up: camUp, center: at, radiusM: edge };
      });
      for (const l of lead) views.unshift(l);
    }
    if (speed <= 25) views.push(...zoomInViews(eye, camUp));
    const s = ctx.store.state;
    if (cam.pitch > CesiumMath.toRadians(-75) && (document.body.classList.contains('mission-open') || s.pickingGoto || s.pickingPath || s.pickingRecon)) {
      views.unshift({ position: Cartesian3.add(centre, Cartesian3.multiplyByScalar(up, range, new Cartesian3()), new Cartesian3()), direction: Cartesian3.negate(up, new Cartesian3()), up: ahead, center: centre, radiusM: reach });
    }
    const ways = [ahead, right, Cartesian3.negate(right, new Cartesian3()), Cartesian3.negate(ahead, new Cartesian3())];
    ways.sort((a, b) => Cartesian3.dot(b, heading2) - Cartesian3.dot(a, heading2));
    for (const w of ways) {
      const move = Cartesian3.multiplyByScalar(w, reach * 0.8, new Cartesian3());
      views.push({ position: Cartesian3.add(eye, move, new Cartesian3()), direction: dir, up: camUp, center: Cartesian3.add(eye, move, new Cartesian3()), radiusM: edge });
    }
    return views;
  };
  preloadAhead(viewer, () => {
    if (document.body.dataset.mapReady === '1' && (!follow || ctx.store.selected?.frame === undefined)) return aroundView();
    const entry = ctx.store.selected;
    const f = entry?.frame;
    if (!entry || !f || document.body.dataset.mapReady !== '1') return [];
    const draft = (ctx.store.state.draftSysId === entry.info.sysId ? ctx.store.state.draftMission : null) ?? ctx.store.state.fleetDraft?.find((it) => it.sysId === entry.info.sysId)?.mission ?? null;
    const here: RoutePoint = { latDeg: f.latDeg, lonDeg: f.lonDeg, altRelM: f.altRelM };
    const flying = isFlying(f);
    const plan = !flying && draft ? draft : !flying ? entry.mission : null;
    const route = flying ? ctx.session.routeOf(entry.info.sysId) : plan ? [here, ...missionRoute(plan, 0, entry.info.home)] : [];
    // 맨 앞은 지금 있는 곳의 둘레: 방향을 바꿔도 건물이 이미 있게
    const step = flying ? [8, 16, 25, 35, 50].map((t) => Math.max(4, f.groundSpeedMs) * t) : Array.from({ length: 12 }, (_, i) => (i + 1) * 120);
    const cam = viewer.camera;
    const from = Cartesian3.fromDegrees(here.lonDeg, here.latDeg, here.altRelM);
    // 따라가는 중이 아니면 카메라가 기체와 함께 움직이지 않는다: 다시 따라갈 때를 위해 기체 둘레만 본다
    const base = follow ? cam.positionWC : null;
    if (!base) return [];
    const ahead = [here, ...pointsAlong(route, step)].map((p, i) => {
      const center = Cartesian3.fromDegrees(p.lonDeg, p.latDeg, p.altRelM);
      const move = Cartesian3.subtract(center, from, new Cartesian3());
      return { position: Cartesian3.add(base, move, move), direction: Cartesian3.clone(cam.directionWC), up: Cartesian3.clone(cam.upWC), center, radiusM: i === 0 ? 750 : 600 };
    });
    // 나는 중에는 앞길이 먼저, 땅에 있으면 화면 둘레가 먼저 (지도를 돌려 보고 임무를 짜는 때다)
    const ring = aroundView();
    return flying ? [...ahead, ...ring.slice(0, 2)] : [...ring, ...ahead];
  }, (pending) => { aheadPending = pending; });

  // ----- 임무 경로·이륙 지점 -----
  let missionEntities: Entity[] = [];
  let missionKey = '';

  function drawMission(mission: Mission, home: HomePosition, offset: number, color: Color, dashed: boolean): void {
    const path = missionPath(mission);
    const positions = path.map((it) => Cartesian3.fromDegrees(it.lonDeg, it.latDeg, home.altMslM + offset + it.altRelM));
    if (positions.length >= 2) {
      missionEntities.push(viewer.entities.add({
        polyline: {
          positions, width: dashed ? 3 : 4,
          material: dashed ? new PolylineDashMaterialProperty({ color, dashLength: 14 }) : color,
          depthFailMaterial: color.withAlpha(0.35),
        },
      }));
    }
    path.forEach((it, i) => {
      const number = mission.items.indexOf(it) + 1;
      missionEntities.push(viewer.entities.add({
        position: positions[i],
        point: { pixelSize: 9, color, outlineColor: Color.BLACK, outlineWidth: 1, disableDepthTestDistance: Number.POSITIVE_INFINITY },
        label: {
          text: it.kind === 'TAKEOFF' ? `${number} 이륙` : it.kind === 'LAND' ? `${number} 착륙` : `${number}`,
          font: '12px "Segoe UI", "Malgun Gothic", sans-serif', fillColor: color,
          outlineColor: Color.BLACK, outlineWidth: 3, style: LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cartesian2(0, -14), disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      }));
    });
  }

  function refreshStatic(): void {
    const state = ctx.store.state;
    const entry = ctx.store.selected;
    const home = entry?.info.home ?? null;
    const offset = entry?.datumOffsetM ?? 0;
    // 만드는 중인 경로는 주인 기체의 이륙 지점 높이로 그린다 (다른 기체를 골라 보는 중이라도)
    const owner = state.draftMission ? state.vehicles[state.draftSysId ?? -1] ?? entry : null;
    const key = [
      owner?.info.sysId, owner?.info.home?.altMslM, owner?.datumOffsetM.toFixed(1),
      state.selectedSysId, entry?.mission?.createdAtMs, entry?.mission?.items.length, state.draftMission?.createdAtMs,
      state.fleetDraft?.map((it) => `${it.sysId}:${it.mission.createdAtMs}:${state.vehicles[it.sysId]?.info.home?.altMslM ?? ''}`).join(','),
      Object.values(state.vehicles).map((v) => `${v.info.sysId}:${v.mission?.createdAtMs ?? ''}:${v.mission?.items.length ?? 0}`).join(','),
      home?.latDeg, home?.lonDeg, home?.altMslM, offset.toFixed(1),
    ].join('|');
    showObstacles(home);
    if (key !== missionKey) {
      missionKey = key;
      for (const e of missionEntities) viewer.entities.remove(e);
      missionEntities = [];
      if (home) {
        missionEntities.push(viewer.entities.add({
          position: Cartesian3.fromDegrees(home.lonDeg, home.latDeg, home.altMslM + offset),
          point: { pixelSize: 12, color: Color.fromCssColorString('#5ee08a'), outlineColor: Color.BLACK, outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY },
          label: {
            text: '이륙 지점', font: '12px "Segoe UI", "Malgun Gothic", sans-serif',
            fillColor: Color.fromCssColorString('#5ee08a'), outlineColor: Color.BLACK, outlineWidth: 3,
            style: LabelStyle.FILL_AND_OUTLINE, pixelOffset: new Cartesian2(0, 16),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        }));
        // 여러 대면 기체마다 정해진 색 하나로 (초안은 점선, 올라간 임무는 실선으로만 구분한다)
        const many = Object.keys(state.vehicles).length > 1;
        if (entry?.mission) drawMission(entry.mission, home, offset, many ? Color.fromCssColorString(fleetColor(state.vehicles, entry.info.sysId)).withAlpha(state.fleetDraft ? 0.4 : 1) : MISSION, false);
      }
      if (state.draftMission && owner?.info.home) drawMission(state.draftMission, owner.info.home, owner.datumOffsetM, DRAFT, true);
      // 다른 기체에 올라가 있는 임무도 옅은 실선으로 보인다 (군집을 시작하기 전에 누가 어디로 가는지 확인할 수 있게)
      Object.values(state.vehicles).forEach((v) => {
        if (v === entry || !v.mission?.items.length || !v.info.home) return;
        drawMission(v.mission, v.info.home, v.datumOffsetM, Color.fromCssColorString(fleetColor(state.vehicles, v.info.sysId)).withAlpha(state.fleetDraft ? 0.35 : 0.75), false);
      });
      // 군집 임무: 기체마다 맡은 몫을 다른 색 점선으로 (각자의 이륙 지점 기준 높이)
      state.fleetDraft?.forEach((item) => {
        const v = state.vehicles[item.sysId];
        const vHome = v?.info.home;
        if (vHome) drawMission(item.mission, vHome, v.datumOffsetM, Color.fromCssColorString(fleetColor(state.vehicles, item.sysId)), true);
      });
    }
    applyFollow();
    const picking = (state.pickingGoto || state.pickingPoint !== null || state.pickingRecon !== null || !!state.pickingPath) && !compact;
    if (picking !== wasPicking) {
      wasPicking = picking;
      if (picking) enterTopDown();
      else leaveTopDown();
    }
    drawPickedPath();
    // 누구에게 시키는 중인지 늘 앞에 붙인다
    const whom = state.pickingPoint ? '' : state.groupAll ? `${groupMembers(state).length}대 · ` : ctx.store.selected ? `${vehicleName(ctx.store.selected.info.sysId)} · ` : '';
    setText(pickText, sizingText || whom + (state.pickingPath ? `경로 찍기 ${state.pickingPath.length} · Enter 완료` : state.pickingRecon === 'grid' ? '수색 중심 누르기 · 끌면 크기'
      : state.pickingRecon === 'orbit' ? '감시 지점 누르기 · 끌면 반지름'
      : state.pickingRecon === 'perimeter' ? '구역 중심 누르기 · 끌면 크기'
      : state.pickingRecon === 'spiral' ? '마지막 본 곳 누르기 · 끌면 크기'
      : state.pickingRecon === 'delivery' ? '수송 목적지 찍기'
      : state.pickingPoint === 'rally' ? '랠리 지점 찍기'
      : state.pickingPoint === 'zone' ? '구역 중심 찍기'
        : '이동 지점 찍기'));
    pickHint.classList.toggle('visible', picking);
    canvasHost.classList.toggle('picking', picking);
  }
  ctx.store.subscribe(refreshStatic);

  // ----- 공역: 지오펜스 · 구역 · 랠리 포인트 -----
  let airspaceEntities: Entity[] = [];
  let airspaceKey = '';
  let airspaceSeen: unknown = null;
  function refreshAirspace(): void {
    const state = ctx.store.state;
    const entry = ctx.store.selected;
    const home = entry?.info.home ?? null;
    const offset = entry?.datumOffsetM ?? 0;
    const key = `${home?.latDeg},${home?.lonDeg},${home?.altMslM},${offset.toFixed(1)}`;
    if (state.airspace === airspaceSeen && key === airspaceKey) return;
    airspaceSeen = state.airspace;
    airspaceKey = key;
    for (const e of airspaceEntities) viewer.entities.remove(e);
    airspaceEntities = [];
    if (!home) return;
    const base = home.altMslM + offset;
    const { fence, zones, rally } = state.airspace;
    const font = '12px "Segoe UI", "Malgun Gothic", sans-serif';
    if (fence.enabled) {
      const ring: number[] = [];
      for (let i = 0; i <= 96; i++) {
        const a = (i / 96) * Math.PI * 2;
        const p = offsetM(home, Math.cos(a) * fence.radiusM, Math.sin(a) * fence.radiusM);
        ring.push(p.lonDeg, p.latDeg);
      }
      const positions = Cartesian3.fromDegreesArray(ring);
      airspaceEntities.push(viewer.entities.add({
        wall: {
          positions, minimumHeights: positions.map(() => base), maximumHeights: positions.map(() => base + fence.maxAltM),
          material: FENCE.withAlpha(0.1), outline: true, outlineColor: FENCE.withAlpha(0.9),
        },
      }));
      const north = offsetM(home, fence.radiusM, 0);
      airspaceEntities.push(viewer.entities.add({
        position: Cartesian3.fromDegrees(north.lonDeg, north.latDeg, base + fence.maxAltM),
        label: {
          text: `지오펜스 · 반경 ${fence.radiusM} m · 상한 ${fence.maxAltM} m`, font, fillColor: FENCE,
          outlineColor: Color.BLACK, outlineWidth: 3, style: LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cartesian2(0, -10), disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      }));
    }
    for (const zone of zones) {
      const color = zone.kind === 'prohibited' ? ZONE_PROHIBITED : ZONE_RESTRICTED;
      airspaceEntities.push(viewer.entities.add({
        position: Cartesian3.fromDegrees(zone.center.lonDeg, zone.center.latDeg, base + zone.ceilingM),
        ellipse: {
          semiMajorAxis: zone.radiusM, semiMinorAxis: zone.radiusM,
          height: base + zone.floorM, extrudedHeight: base + zone.ceilingM,
          material: color.withAlpha(0.26), outline: true, outlineColor: color,
        },
        label: {
          text: `${zone.kind === 'prohibited' ? '금지' : '제한'} · ${zone.name}`, font, fillColor: color,
          outlineColor: Color.BLACK, outlineWidth: 3, style: LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cartesian2(0, -10), disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      }));
    }
    for (const r of rally) {
      airspaceEntities.push(viewer.entities.add({
        position: Cartesian3.fromDegrees(r.lonDeg, r.latDeg, base),
        point: { pixelSize: 13, color: RALLY, outlineColor: Color.BLACK, outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY },
        label: {
          text: `랠리 ${r.name}`, font, fillColor: RALLY, outlineColor: Color.BLACK, outlineWidth: 3,
          style: LabelStyle.FILL_AND_OUTLINE, pixelOffset: new Cartesian2(0, -16),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      }));
    }
  }
  ctx.store.subscribe(refreshAirspace);
  refreshAirspace();

  // ----- 주변 비행체 (피아 식별 색: 아군 파랑 / 식별 흰색 / 미확인 빨강) -----
  const trafficEntities = new Map<string, { entity: Entity; identity: Identity; position: ConstantPositionProperty; text: ConstantProperty }>();
  const TRAFFIC_COLOR: Record<Identity, Color> = {
    friendly: Color.fromCssColorString('#4da3ff'), identified: Color.fromCssColorString('#f1f4f8'), unknown: Color.fromCssColorString('#ff4d5e'),
  };
  function refreshTraffic(): void {
    const state = ctx.store.state;
    const offset = ctx.store.selected?.datumOffsetM ?? 0;
    for (const [id, t] of trafficEntities) {
      if (!state.traffic[id]) {
        viewer.entities.remove(t.entity);
        trafficEntities.delete(id);
      }
    }
    for (const c of Object.values(state.traffic)) {
      const identity = identify(c, state.airspace.friends);
      const at = Cartesian3.fromDegrees(c.lonDeg, c.latDeg, c.altMslM + offset);
      const words = `${IDENTITY_LABEL[identity]} · ${contactName(c)} · ${Math.round(c.altMslM)} m · ${Math.round(c.speedMs)} m/s`;
      let t = trafficEntities.get(c.id);
      if (t && t.identity !== identity) {
        viewer.entities.remove(t.entity);
        t = undefined;
      }
      if (!t) {
        const color = TRAFFIC_COLOR[identity];
        const position = new ConstantPositionProperty(at);
        const text = new ConstantProperty(words);
        const entity = viewer.entities.add({
          position,
          point: { pixelSize: identity === 'unknown' ? 15 : 12, color, outlineColor: Color.BLACK, outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY },
          label: {
            text, font: '12px "Segoe UI", "Malgun Gothic", sans-serif', fillColor: color, outlineColor: Color.BLACK, outlineWidth: 3,
            style: LabelStyle.FILL_AND_OUTLINE, pixelOffset: new Cartesian2(0, -16), disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        });
        t = { entity, identity, position, text };
        trafficEntities.set(c.id, t);
      } else {
        // 값이 달라졌을 때만 알린다 (setValue 가 같은 값이면 아무 일도 하지 않는다)
        t.position.setValue(at);
        t.text.setValue(words);
      }
    }
  }
  ctx.store.subscribe(refreshTraffic);

  // ----- 공간분석 서버가 계산한 가시권 (GeoJSON, 지면에 붙여 그린다) -----
  let viewshedEntities: Entity[] = [];
  // 건물·지형 자료에 없는 장애물: 송전선(점선)과 철탑·굴뚝(점). 높이는 자료에 없어 땅에 붙여 자리만 보인다
  let obstacleEntities: Entity[] = [];
  let obstacleKey = '';
  const HAZARD = Color.fromCssColorString('#ff6a3d');
  function showObstacles(home: GeoPoint | null): void {
    const key = home ? `${Math.round(home.lonDeg * 50)}_${Math.round(home.latDeg * 50)}` : '';
    if (key === obstacleKey) return;
    obstacleKey = key;
    if (!home) return;
    void obstaclesAround(home).then(async (o) => {
      if (key !== obstacleKey || viewer.isDestroyed()) return;
      // 땅 높이는 한 번만 재어 둔다 ('땅에 붙이기'는 바닥 조각이 올 때마다 점·글자마다 높이를 다시 잰다)
      const ground = await sampleTerrainHeights(viewer.terrainProvider, o.points.map((p) => Cartographic.fromDegrees(p.x, p.y))).catch(() => null);
      if (key !== obstacleKey || viewer.isDestroyed()) return;
      for (const e of obstacleEntities) viewer.entities.remove(e);
      obstacleEntities = [];
      for (const l of o.lines) {
        obstacleEntities.push(viewer.entities.add({
          polyline: { positions: Cartesian3.fromDegreesArray(l.p), clampToGround: true, width: 3, material: new PolylineDashMaterialProperty({ color: HAZARD, dashLength: 12 }) },
        }));
      }
      for (const [i, p] of o.points.entries()) {
        const gh = ground?.[i] ?? null;
        const ref = gh === null ? HeightReference.CLAMP_TO_GROUND : HeightReference.NONE;
        obstacleEntities.push(viewer.entities.add({
          position: Cartesian3.fromDegrees(p.x, p.y, gh ?? 0),
          point: { pixelSize: 8, color: HAZARD, outlineColor: Color.BLACK, outlineWidth: 1, heightReference: ref, disableDepthTestDistance: Number.POSITIVE_INFINITY, scaleByDistance: new NearFarScalar(500, 1, 6000, 0.4) },
          label: {
            text: pointName(p), font: '11px "Segoe UI", "Malgun Gothic", sans-serif', fillColor: HAZARD, outlineColor: Color.BLACK, outlineWidth: 3, style: LabelStyle.FILL_AND_OUTLINE,
            pixelOffset: new Cartesian2(0, -12), heightReference: ref, disableDepthTestDistance: Number.POSITIVE_INFINITY,
            translucencyByDistance: new NearFarScalar(900, 1, 1400, 0),
          },
        }));
      }
      viewer.scene.requestRender();
    });
  }
  // 디지털 트윈과 같은 자리 보기: 지금 카메라 자세를 알려 주고, 트윈에서 돌아올 때는 그쪽 자세로 맞춘다
  on<(pose: MapPose) => void>(ctx.bus, 'map-pose-request', (reply) => {
    const c = viewer.camera.positionCartographic;
    const frustum = viewer.camera.frustum as PerspectiveFrustum;
    reply({
      lonDeg: CesiumMath.toDegrees(c.longitude), latDeg: CesiumMath.toDegrees(c.latitude), heightM: c.height,
      headingDeg: CesiumMath.toDegrees(viewer.camera.heading), pitchDeg: CesiumMath.toDegrees(viewer.camera.pitch),
      fovYDeg: CesiumMath.toDegrees(frustum.fovy ?? 0),
    });
  });
  // 미리 날려 보기: 그 시각에 기체가 있을 자리를 흰 점으로 보여 준다
  const previewDots = new Map<number, Entity>();
  on<Array<{ sysId: number; latDeg: number; lonDeg: number; altRelM: number }> | null>(ctx.bus, 'route-preview', (list) => {
    const vehicles = ctx.store.state.vehicles;
    const seen = new Set<number>();
    for (const it of list ?? []) {
      const v = vehicles[it.sysId];
      const vHome = v?.info.home;
      if (!vHome) continue;
      seen.add(it.sysId);
      const at = Cartesian3.fromDegrees(it.lonDeg, it.latDeg, vHome.altMslM + v.datumOffsetM + it.altRelM);
      const dot = previewDots.get(it.sysId);
      if (dot) dot.position = new ConstantPositionProperty(at);
      else {
        previewDots.set(it.sysId, viewer.entities.add({
          position: at,
          point: { pixelSize: 15, color: Color.WHITE, outlineColor: Color.fromCssColorString(fleetColor(vehicles, it.sysId)), outlineWidth: 4, disableDepthTestDistance: Number.POSITIVE_INFINITY },
          label: {
            text: `${vehicleName(it.sysId)} 예상`, font: '12px "Segoe UI", "Malgun Gothic", sans-serif', fillColor: Color.WHITE,
            outlineColor: Color.BLACK, outlineWidth: 3, style: LabelStyle.FILL_AND_OUTLINE,
            pixelOffset: new Cartesian2(0, -20), disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        }));
      }
    }
    for (const [id, dot] of previewDots) if (!seen.has(id)) { viewer.entities.remove(dot); previewDots.delete(id); }
    viewer.scene.requestRender();
  });
  on<MapPose>(ctx.bus, 'map-pose-set', (p) => {
    // 기체를 따라가는 중이면 지도는 계속 기체를 따라간다 (자리를 옮기면 따라가기와 싸운다)
    if (follow) return;
    viewer.camera.setView({
      destination: Cartesian3.fromDegrees(p.lonDeg, p.latDeg, p.heightM),
      orientation: { heading: CesiumMath.toRadians(p.headingDeg), pitch: CesiumMath.toRadians(p.pitchDeg), roll: 0 },
    });
  });

  on<unknown>(ctx.bus, 'viewshed', (geojson) => {
    for (const e of viewshedEntities) viewer.entities.remove(e);
    viewshedEntities = [];
    const polygons: number[][][][] = [];
    const collect = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const g = node as { type?: string; features?: unknown[]; geometry?: unknown; geometries?: unknown[]; coordinates?: unknown };
      if (g.type === 'FeatureCollection') g.features?.forEach(collect);
      else if (g.type === 'Feature') collect(g.geometry);
      else if (g.type === 'GeometryCollection') g.geometries?.forEach(collect);
      else if (g.type === 'Polygon') polygons.push(g.coordinates as number[][][]);
      else if (g.type === 'MultiPolygon') polygons.push(...(g.coordinates as number[][][][]));
    };
    collect(geojson);
    const ring = (r: number[][]): Cartesian3[] => r.filter((p) => Array.isArray(p) && p.length >= 2).map((p) => Cartesian3.fromDegrees(p[0], p[1]));
    for (const poly of polygons.slice(0, 2000)) {
      if (!Array.isArray(poly) || !poly.length || poly[0].length < 3) continue;
      viewshedEntities.push(viewer.entities.add({
        polygon: {
          hierarchy: new PolygonHierarchy(ring(poly[0]), poly.slice(1).map((hole) => new PolygonHierarchy(ring(hole)))),
          material: VIEWSHED.withAlpha(0.32),
          // 건물 벽까지 칠하면 읽기 어려우므로 지면에만 입힌다
          classificationType: ClassificationType.TERRAIN,
        },
      }));
    }
  });

  // ----- 마우스가 가리키는 곳의 높이 (지형·건물 윗면) -----
  const readout = h('div', 'map-readout');
  el.append(readout);
  // 자리를 알려면 그래픽 카드가 그리던 것을 다 끝낼 때까지 기다려야 한다 (한 번에 20~30 ms). 끄는 동안은 하지 않고, 마우스가 멈췄을 때 한 번만 묻는다
  let pointTimer = 0;
  const mouseAt = new Cartesian2();
  const moveHandler = new ScreenSpaceEventHandler(scene.canvas);
  moveHandler.setInputAction((event: ScreenSpaceEventHandler.MotionEvent) => {
    window.clearTimeout(pointTimer);
    if (compact) return;
    Cartesian2.clone(event.endPosition, mouseAt);
    pointTimer = window.setTimeout(readPoint, 120);
  }, ScreenSpaceEventType.MOUSE_MOVE);
  const readPoint = (): void => {
    if (viewer.isDestroyed() || compact) return;
    if (handsOn()) { pointTimer = window.setTimeout(readPoint, 150); return; }
    const hit = scene.pickPositionSupported ? scene.pickPosition(mouseAt) : undefined;
    if (!hit || !Number.isFinite(hit.x)) {
      setText(readout, '');
      return;
    }
    const carto = Cartographic.fromCartesian(hit);
    const entry = ctx.store.selected;
    const home = entry?.info.home;
    // 화면의 높이(타원체 기준)를 기체가 쓰는 해발 기준으로 되돌린다
    const msl = carto.height - (entry?.datumOffsetM ?? 0);
    const rel = home ? ` · 이륙 지점보다 ${msl - home.altMslM >= 0 ? '+' : ''}${Math.round(msl - home.altMslM)} m` : '';
    setText(readout, `가리킨 곳 ${CesiumMath.toDegrees(carto.latitude).toFixed(5)}, ${CesiumMath.toDegrees(carto.longitude).toFixed(5)} · ${toMgrs({ latDeg: CesiumMath.toDegrees(carto.latitude), lonDeg: CesiumMath.toDegrees(carto.longitude) })} · 표면 높이 해발 ${Math.round(msl)} m${rel}`);
  };

  // ----- 표적 표시 -----
  const targetEntities = new Map<number, Entity>();
  let targetsKey = '';
  ctx.store.subscribe((state) => {
    const key = state.targets.map((t) => t.id).join(',');
    if (key === targetsKey) return;
    targetsKey = key;
    for (const [id, e] of targetEntities) if (!state.targets.some((t) => t.id === id)) { viewer.entities.remove(e); targetEntities.delete(id); }
    for (const t of state.targets) {
      if (targetEntities.has(t.id)) continue;
      targetEntities.set(t.id, viewer.entities.add({
        position: Cartesian3.fromDegrees(t.lonDeg, t.latDeg),
        point: { pixelSize: 14, color: Color.fromCssColorString('#ff3b3b'), outlineColor: Color.WHITE, outlineWidth: 2, heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY },
        label: {
          text: `표적 ${t.id}`, font: '600 13px "Segoe UI", "Malgun Gothic", sans-serif', fillColor: Color.fromCssColorString('#ff8a8a'),
          outlineColor: Color.BLACK, outlineWidth: 3, style: LabelStyle.FILL_AND_OUTLINE, pixelOffset: new Cartesian2(0, -18),
          heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      }));
    }
  });
  // 찾은 곳으로 옮겨 가기. 땅 높이를 먼저 알아야 한다 (높은 산이면 정해 둔 높이가 땅속이 된다)
  let focusPin: Entity | null = null;
  on<GeoPoint & { name?: string }>(ctx.bus, 'map-focus', (p) => {
    follow = false;
    applyFollow();
    viewer.camera.lookAtTransform(Matrix4.IDENTITY);
    void ctx.session.terrain.sample([p]).catch(() => [null]).then(([ground]) => {
      if (viewer.isDestroyed()) return;
      const z = ground ?? 0;
      viewer.camera.flyTo({ destination: Cartesian3.fromDegrees(p.lonDeg, p.latDeg - 0.0048, z + 620), orientation: { heading: 0, pitch: CesiumMath.toRadians(-50), roll: 0 }, duration: 1.2 });
      if (focusPin) viewer.entities.remove(focusPin);
      focusPin = null;
      if (!p.name) return;
      const pin = viewer.entities.add({
        position: Cartesian3.fromDegrees(p.lonDeg, p.latDeg),
        point: { pixelSize: 12, color: Color.WHITE, outlineColor: Color.BLACK, outlineWidth: 2, heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY },
        label: { text: p.name, font: '600 14px "Segoe UI", "Malgun Gothic", sans-serif', fillColor: Color.WHITE, outlineColor: Color.BLACK, outlineWidth: 4, style: LabelStyle.FILL_AND_OUTLINE, pixelOffset: new Cartesian2(0, -20), heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY },
      });
      focusPin = pin;
      window.setTimeout(() => { if (focusPin === pin && !viewer.isDestroyed()) { viewer.entities.remove(pin); focusPin = null; viewer.scene.requestRender(); } }, 60_000);
    });
  });
  on<number>(ctx.bus, 'target-focus', (id) => {
    const t = ctx.store.state.targets.find((x) => x.id === id);
    if (!t) return;
    follow = false;
    viewer.camera.flyTo({ destination: Cartesian3.fromDegrees(t.lonDeg, t.latDeg - 0.0035, 450), orientation: { heading: 0, pitch: CesiumMath.toRadians(-50), roll: 0 }, duration: 1.2 });
  });

  // ----- 본 구역: 비행 중 카메라가 아래로 훑은 띠 (화각 70° 로 아래를 본다고 보고, 지면 위 높이로 폭을 정한다) -----
  const COVER_STEP_M = 20;
  const COVER_MAX = 500;
  const cover = new Map<number, { last: GeoPoint | null; list: Entity[] }>();
  let coverOn = loadRenderSettings().coverage;
  onRenderSettingsChange(() => {
    coverOn = loadRenderSettings().coverage;
    if (!coverOn) {
      for (const c of cover.values()) { for (const e of c.list) viewer.entities.remove(e); c.list = []; c.last = null; }
    }
  });
  window.setInterval(() => {
    if (!coverOn || viewer.isDestroyed()) return;
    for (const v of Object.values(ctx.store.state.vehicles)) {
      const f = v.frame;
      if (!f || !f.armed || f.altRelM < 8) continue;
      let c = cover.get(v.info.sysId);
      if (!c) cover.set(v.info.sysId, (c = { last: null, list: [] }));
      const here: GeoPoint = { latDeg: f.latDeg, lonDeg: f.lonDeg };
      if (!c.last) { c.last = here; continue; }
      const moved = Math.hypot((here.lonDeg - c.last.lonDeg) * 111_320 * Math.cos(CesiumMath.toRadians(here.latDeg)), (here.latDeg - c.last.latDeg) * 110_540);
      if (moved < COVER_STEP_M) continue;
      if (moved < 400) {
        c.list.push(viewer.entities.add({
          corridor: {
            positions: Cartesian3.fromDegreesArray([c.last.lonDeg, c.last.latDeg, here.lonDeg, here.latDeg]),
            width: swathSpacingM(f.altRelM, 70, 0),
            material: Color.fromCssColorString(fleetColor(ctx.store.state.vehicles, v.info.sysId)).withAlpha(0.16),
            classificationType: ClassificationType.TERRAIN,
          },
        }));
        if (c.list.length > COVER_MAX) viewer.entities.remove(c.list.shift() as Entity);
      }
      c.last = here;
    }
  }, 500);

  // ----- 찍는 중인 경유점: 번호 점과 잇는 선 -----
  let pathEntities: Entity[] = [];
  let pathKey = '';
  function drawPickedPath(): void {
    const list = ctx.store.state.pickingPath ?? [];
    const key = list.map((p) => `${p.latDeg.toFixed(6)},${p.lonDeg.toFixed(6)}`).join('|');
    if (key === pathKey) return;
    pathKey = key;
    for (const e of pathEntities) viewer.entities.remove(e);
    pathEntities = [];
    const white = Color.fromCssColorString('#ffffff');
    if (list.length >= 2) {
      pathEntities.push(viewer.entities.add({ polyline: { positions: Cartesian3.fromDegreesArray(list.flatMap((p) => [p.lonDeg, p.latDeg])), width: 3, clampToGround: true, material: Color.fromCssColorString('#c8f751') } }));
    }
    list.forEach((p, i) => pathEntities.push(viewer.entities.add({
      position: Cartesian3.fromDegrees(p.lonDeg, p.latDeg),
      point: { pixelSize: 12, color: Color.fromCssColorString('#c8f751'), outlineColor: Color.BLACK, outlineWidth: 2, heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY },
      label: { text: String(i + 1), font: '700 13px sans-serif', fillColor: white, outlineColor: Color.BLACK, outlineWidth: 3, style: 2, pixelOffset: new Cartesian2(0, -16), heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY },
    })));
  }

  on(ctx.bus, 'trails-clear', () => { for (const v of visuals.values()) v.trail.clear(); });

  // ----- 지점 이동 목표 표시 -----
  let gotoMarker: Entity | null = null;
  let gotoWay: Entity | null = null;
  on<(GeoPoint & { altMslM: number; via?: GeoPoint[] }) | null>(ctx.bus, 'goto-target', (target) => {
    if (gotoMarker) viewer.entities.remove(gotoMarker);
    if (gotoWay) viewer.entities.remove(gotoWay);
    gotoMarker = null;
    gotoWay = null;
    if (!target) return;
    if (target.via) {
      const pink = Color.fromCssColorString('#ff6ad5');
      gotoWay = viewer.entities.add({ polyline: { positions: target.via.map((p) => Cartesian3.fromDegrees(p.lonDeg, p.latDeg, target.altMslM)), width: 3, material: pink, depthFailMaterial: pink.withAlpha(0.35) } });
    }
    gotoMarker = viewer.entities.add({
      position: Cartesian3.fromDegrees(target.lonDeg, target.latDeg, target.altMslM),
      point: { pixelSize: 13, color: Color.fromCssColorString('#ff6ad5'), outlineColor: Color.WHITE, outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY },
      label: {
        text: '이동 목표', font: '12px "Segoe UI", "Malgun Gothic", sans-serif', fillColor: Color.fromCssColorString('#ff6ad5'),
        outlineColor: Color.BLACK, outlineWidth: 3, style: LabelStyle.FILL_AND_OUTLINE,
        pixelOffset: new Cartesian2(0, -16), disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    });
  });

  // ----- 클릭: 기체 선택 / 이동 지점 고르기 -----
  const handler = new ScreenSpaceEventHandler(scene.canvas);

  /** 화면의 한 점이 가리키는 땅 위 지점. 실사 3D 타일 위에서는 화면 깊이로, 아니면 지형과의 교차로 찾는다 */
  function pointAt(position: Cartesian2): GeoPoint | null {
    let hit = scene.pickPositionSupported ? scene.pickPosition(position) : undefined;
    if (!hit || !Number.isFinite(hit.x)) hit = groundAt(position);
    if (!hit) return null;
    const carto = Cartographic.fromCartesian(hit);
    return { latDeg: CesiumMath.toDegrees(carto.latitude), lonDeg: CesiumMath.toDegrees(carto.longitude) };
  }

  // ----- 오른쪽 클릭: 그 지점에서 바로 할 수 있는 일 (버튼을 찾아가지 않아도 된다) -----
  const menu = h('div', 'map-menu');
  el.append(menu);
  function closeMenu(): void {
    menu.classList.remove('visible');
  }
  closeOnPressOutside(menu, () => menu.classList.contains('visible'), closeMenu);
  canvasHost.addEventListener('contextmenu', (e) => e.preventDefault());
  // 우리 메뉴가 커서 밑에 뜨면 브라우저 메뉴가 그 위에 또 뜬다: 글 넣는 칸만 빼고 화면 전체에서 막는다
  document.addEventListener('contextmenu', (e) => { if (!isTyping(e.target)) e.preventDefault(); });
  /** 그 지점에서 할 수 있는 일 목록을 화면 (x, y) 에 연다. 지도와 디지털 트윈 화면이 같이 쓴다 */
  function openMenu(point: GeoPoint, at: { x: number; y: number }): void {
    const event = { position: at };
    const state = ctx.store.state;
    const entry = ctx.store.selected;
    const flying = isFlying(entry?.frame);
    menu.textContent = '';
    menu.append(h('div', 'map-menu-title', `${point.latDeg.toFixed(5)}, ${point.lonDeg.toFixed(5)} · ${toMgrs(point)}`));
    const item = (label: string, note: string, enabled: boolean, run: () => void): void => {
      const b = h('button', 'map-menu-item');
      b.append(h('span', '', label));
      if (note) b.append(h('span', 'map-menu-note', note));
      b.disabled = !enabled;
      b.addEventListener('click', () => {
        closeMenu();
        run();
      });
      menu.append(b);
    };
    const name = entry ? vehicleName(entry.info.sysId) : '기체';
    const gotoNote = !entry ? '선택한 기체 없음' : state.groupAll ? '한 대씩만 가능 (전체 선택 중)' : !flying ? '비행 중일 때만' : '지형·공역 점검 후 확인';
    item(`${name} 여기로 이동`, gotoNote, !!entry && flying && !state.groupAll && state.server === 'ok', () => emit<GeoPoint>(ctx.bus, 'goto-picked', point));
    item(`${name} 카메라로 여기 보기 (ROI)`, !entry ? '선택한 기체 없음' : '기수·짐벌이 이 지점을 계속 향한다', !!entry && state.server === 'ok', () => emit<GeoPoint>(ctx.bus, 'roi-picked', point));
    const hasHome = !!entry?.info.home;
    item('여기를 정찰 · 격자 수색', hasHome ? '경로 자동 생성 → 점검 → 올리기' : '이륙 지점을 아직 모름', hasHome, () => emit(ctx.bus, 'recon-picked', { kind: 'grid', point }));
    item('여기를 정찰 · 선회 감시', hasHome ? '이 지점을 둘러 도는 경로' : '이륙 지점을 아직 모름', hasHome, () => emit(ctx.bus, 'recon-picked', { kind: 'orbit', point }));
    item('여기를 정찰 · 경계 순찰', hasHome ? '이 지점을 중심으로 구역 둘레를 도는 경로' : '이륙 지점을 아직 모름', hasHome, () => emit(ctx.bus, 'recon-picked', { kind: 'perimeter', point }));
    item('여기를 정찰 · 확대 수색', hasHome ? '이 지점부터 바깥으로 넓혀 가며 찾는 경로' : '이륙 지점을 아직 모름', hasHome, () => emit(ctx.bus, 'recon-picked', { kind: 'spiral', point }));
    item('여기를 정찰 · 도로 따라', hasHome ? '가장 가까운 실제 도로를 따라갔다 돌아오는 경로' : '이륙 지점을 아직 모름', hasHome, () => emit(ctx.bus, 'recon-road-picked', { point }));
    item('여기로 수송', hasHome ? '안전한 길로 가서 짐을 내려놓고 돌아오는 경로' : '이륙 지점을 아직 모름', hasHome, () => emit(ctx.bus, 'delivery-picked', { point }));
    item('표적으로 표시', '표적 목록에 남기고 지도에 찍는다', true, () => ctx.store.update((st) => {
      const id = st.targets.reduce((m, t) => Math.max(m, t.id), 0) + 1;
      st.targets = [...st.targets, { id, latDeg: point.latDeg, lonDeg: point.lonDeg, atMs: Date.now(), note: '' }];
      saveTargets(st.targets);
    }));
    item('랠리 포인트로 추가', '', true, () => emit(ctx.bus, 'airspace-picked', { kind: 'rally', point }));
    item('금지·제한 구역 추가', '공역 창의 설정값으로', true, () => emit(ctx.bus, 'airspace-picked', { kind: 'zone', point }));
    const host = el.getBoundingClientRect();
    menu.classList.add('visible');
    const x = Math.min(event.position.x + 6, host.width - menu.offsetWidth - 8);
    const y = Math.min(event.position.y + 6, host.height - menu.offsetHeight - 8);
    menu.style.left = `${Math.max(8, x)}px`;
    menu.style.top = `${Math.max(8, y)}px`;
  }
  /** 고르기 중이면 그 지점을 고른 것으로 넘긴다. 넘겼으면 true */
  function pickPoint(point: GeoPoint): boolean {
    if (ctx.store.state.pickingPath) {
      // 경유점은 찍을 때마다 쌓인다 (Enter 로 끝낸다)
      ctx.store.update((st) => { st.pickingPath = [...(st.pickingPath ?? []), point]; });
      return true;
    }
    const pickingPoint = ctx.store.state.pickingPoint;
    const pickingRecon = ctx.store.state.pickingRecon;
    if (!ctx.store.state.pickingGoto && !pickingPoint && !pickingRecon) return false;
    if (pickingRecon) {
      ctx.store.update((st) => { st.pickingRecon = null; });
      if (pickingRecon === 'delivery') emit(ctx.bus, 'delivery-picked', { point });
      else emit(ctx.bus, 'recon-picked', { kind: pickingRecon, point });
    } else if (pickingPoint) emit(ctx.bus, 'airspace-picked', { kind: pickingPoint, point });
    else emit<GeoPoint>(ctx.bus, 'goto-picked', point);
    return true;
  }
  handler.setInputAction((event: ScreenSpaceEventHandler.PositionedEvent) => {
    if (compact) return;
    const point = pointAt(event.position);
    if (point) openMenu(point, event.position);
  }, ScreenSpaceEventType.RIGHT_CLICK);
  // ----- 구역 크기는 끌어서 정한다: 누른 곳이 중심, 끈 만큼이 크기 (숫자를 치지 않아도 되게). 그냥 누르면 지금 값 그대로 -----
  let sizing: { kind: 'grid' | 'orbit' | 'perimeter' | 'spiral'; center: GeoPoint; from: Cartesian2; size: { w?: number; l?: number; r?: number } | null } | null = null;
  const sizeLine = viewer.entities.add({ show: false, polyline: { positions: [], width: 3, clampToGround: true, material: Color.WHITE } });
  const snap = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, Math.round(v / 10) * 10));
  function endSizing(): void {
    sizing = null;
    sizingText = '';
    sizeLine.show = false;
    viewer.scene.screenSpaceCameraController.enableInputs = true;
  }
  handler.setInputAction((event: ScreenSpaceEventHandler.PositionedEvent) => {
    const kind = ctx.store.state.pickingRecon;
    if (compact || !kind || kind === 'delivery') return;
    const center = pointAt(event.position);
    if (!center) return;
    sizing = { kind, center, from: Cartesian2.clone(event.position), size: null };
    viewer.scene.screenSpaceCameraController.enableInputs = false;
  }, ScreenSpaceEventType.LEFT_DOWN);
  handler.setInputAction((event: ScreenSpaceEventHandler.MotionEvent) => {
    if (!sizing) return;
    if (Cartesian2.distance(sizing.from, event.endPosition) < 12) return;
    const at = pointAt(event.endPosition);
    if (!at) return;
    const c = sizing.center;
    const northM = (at.latDeg - c.latDeg) * 110_540;
    const eastM = (at.lonDeg - c.lonDeg) * 111_320 * Math.cos(CesiumMath.toRadians(c.latDeg));
    let ring: GeoPoint[];
    if (sizing.kind === 'orbit') {
      const r = snap(Math.hypot(northM, eastM), 30, 1000);
      sizing.size = { r };
      ring = Array.from({ length: 49 }, (_, i) => offsetM(c, Math.cos((i / 48) * Math.PI * 2) * r, Math.sin((i / 48) * Math.PI * 2) * r));
      sizingText = `반지름 ${r} m · 놓으면 만든다`;
    } else {
      let w = snap(Math.abs(eastM) * 2, 60, 2000);
      let l = snap(Math.abs(northM) * 2, 60, 2000);
      if (sizing.kind === 'spiral') w = l = Math.max(w, l);
      sizing.size = { w, l };
      ring = [[l / 2, w / 2], [l / 2, -w / 2], [-l / 2, -w / 2], [-l / 2, w / 2], [l / 2, w / 2]].map(([n, e]) => offsetM(c, n, e));
      sizingText = `가로 ${w} m · 세로 ${l} m · 놓으면 만든다`;
    }
    sizeLine.polyline!.positions = new ConstantProperty(ring.map((p) => Cartesian3.fromDegrees(p.lonDeg, p.latDeg)));
    sizeLine.show = true;
    setText(pickText, sizingText);
  }, ScreenSpaceEventType.MOUSE_MOVE);
  handler.setInputAction(() => {
    if (!sizing) return;
    const { kind, center, size } = sizing;
    endSizing();
    // 끌지 않았으면 뒤따르는 누르기(LEFT_CLICK)가 지금 값으로 만든다
    if (!size) return;
    ctx.store.update((st) => { st.pickingRecon = null; });
    emit(ctx.bus, 'recon-picked', { kind, point: center, size });
  }, ScreenSpaceEventType.LEFT_UP);
  // 디지털 트윈 화면에서 누른 지점 (Unity 가 화면 → 실제 좌표로 바꿔 준 것)
  on<{ point: GeoPoint; x: number; y: number; right: boolean }>(ctx.bus, 'twin-pick', (p) => {
    if (compact) return;
    if (p.right) openMenu(p.point, { x: p.x, y: p.y });
    else { closeMenu(); pickPoint(p.point); }
  });
  on(ctx.bus, 'twin-menu-close', closeMenu);
  viewer.camera.moveStart.addEventListener(closeMenu);
  handler.setInputAction((event: ScreenSpaceEventHandler.PositionedEvent) => {
    if (compact) return;
    const pickingPoint = ctx.store.state.pickingPoint;
    closeMenu();
    if (pathEditor.took()) { droneMenu.close(); return; }
    if (ctx.store.state.pickingGoto || pickingPoint || ctx.store.state.pickingRecon || ctx.store.state.pickingPath) {
      const point = pointAt(event.position);
      if (point) pickPoint(point);
      return;
    }
    const id = vehicleAt(event.position);
    if (id === null) {
      droneMenu.close();
      // 임무 창을 열어 두고 빈 땅을 누르면 바로 경유점이 찍힌다 (「직접 찍기」를 먼저 누르지 않아도). 이미 만든 경로가 있으면 그것을 고치는 중이다
      const s = ctx.store.state;
      if (!document.body.classList.contains('mission-open') || s.draftMission || s.fleetDraft || document.body.dataset.uploading === '1') return;
      const point = pointAt(event.position);
      if (point) ctx.store.update((st) => { st.pickingPath = [point]; });
      return;
    }
    const again = droneMenu.justClosed(id);
    // 기체를 누르면 고른 묶음에 넣고, 이미 고른 기체를 누르면 뺀다 (Ctrl 없이 여러 대를 고른다). 한 대만 남기려면 두 번 누른다
    const s = ctx.store.state;
    const sole = !s.groupAll && s.selectedSysId === id;
    if (s.selectedSysId === null || sole) ctx.session.select(id);
    else ctx.session.toggleInGroup(id);
    if (!again) droneMenu.open(id);
  }, ScreenSpaceEventType.LEFT_CLICK);
  // 두 번 누르기: 그 기체 한 대만 고른다
  handler.setInputAction((event: ScreenSpaceEventHandler.PositionedEvent) => {
    if (compact || pickingNow()) return;
    const id = vehicleAt(event.position);
    if (id !== null) ctx.session.select(id);
  }, ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
  /** 누른 기체: 점 가까이를 눌렀거나, 이름표를 눌렀거나 */
  function vehicleAt(position: Cartesian2): number | null {
    const near = vehicleNear(position.x, position.y, 22);
    if (near !== null) return near;
    // 이름표는 기체 바로 위에 있다. 그래픽 카드에 무엇이 그려졌는지 되묻지 않고 자리로 본다 (되묻는 데 처음에는 1~2초가 걸렸다)
    for (const id of visuals.keys()) {
      const p = screenOf(id);
      if (p && p.y - position.y > 0 && p.y - position.y < 56 && Math.abs(p.x - position.x) < (chosen.has(id) ? 90 : 20)) return id;
    }
    return null;
  }
  // Ctrl + 누르기: 묶음에 넣고 뺀다
  handler.setInputAction((event: ScreenSpaceEventHandler.PositionedEvent) => {
    if (compact || pickingNow()) return;
    const id = vehicleAt(event.position);
    if (id === null) return;
    ctx.session.toggleInGroup(id);
    droneMenu.open(id);
  }, ScreenSpaceEventType.LEFT_CLICK, KeyboardEventModifier.CTRL);

  // 잡는 단계에서 먼저 본다: 오른쪽 클릭 메뉴가 떠 있으면 Esc 는 메뉴만 닫는다 (같은 키로 임무 창까지 닫히지 않게)
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && menu.classList.contains('visible')) {
      closeMenu();
      e.stopImmediatePropagation();
    }
  }, true);
  pickInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const point = parseCoordinate(pickInput.value);
    pickInput.classList.toggle('bad', !point);
    if (!point) return;
    pickInput.value = '';
    pickInput.blur();
    viewer.camera.flyTo({ destination: Cartesian3.fromDegrees(point.lonDeg, point.latDeg, viewer.camera.positionCartographic.height), duration: 0.8 });
    pickPoint(point);
  });
  pickInput.addEventListener('input', () => pickInput.classList.remove('bad'));
  window.addEventListener('keydown', (e) => {
    const s = ctx.store.state;
    if (e.key === 'Escape') closeMenu();
    if (e.key === 'Escape' && (s.pickingGoto || s.pickingPoint || s.pickingRecon || s.pickingPath)) ctx.store.update((st) => { st.pickingGoto = false; st.pickingPoint = null; st.pickingRecon = null; st.pickingPath = null; });
    const typing = isTyping(e.target);
    if (s.pickingPath && !typing && e.key === 'Enter') { e.preventDefault(); emit(ctx.bus, 'path-done', null); }
    if (s.pickingPath && !typing && e.key === 'Backspace') { e.preventDefault(); ctx.store.update((st) => { st.pickingPath = (st.pickingPath ?? []).slice(0, -1); }); }
  });

  return {
    el,
    setCompact(value: boolean) {
      compact = value;
      el.classList.toggle('compact', value);
      scene.screenSpaceCameraController.enableInputs = !value;
      refreshStatic();
    },
  };
}
