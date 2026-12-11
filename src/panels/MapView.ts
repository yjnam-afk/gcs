/** 3인칭 지도: 기체 3D 모델, 지나온 궤적, 임무 경로, 이륙 지점 */
import {
  ClassificationType, PolygonHierarchy, ConstantPositionProperty, ConstantProperty, CallbackPositionProperty, CallbackProperty, Cartesian2, Cartesian3, Cartographic, Color, HeadingPitchRange,
  HorizontalOrigin, LabelStyle, Math as CesiumMath, Matrix4, PolylineDashMaterialProperty, Quaternion,
  ScreenSpaceEventHandler, ScreenSpaceEventType, ShadowMode, VerticalOrigin, type Entity, type Viewer,
} from 'cesium';
import { displayPose } from '../core/interp';
import { vehicleName, type VehicleEntry } from '../core/store';
import type { GeoPoint, HomePosition, Mission } from '../core/types';
import { offsetM } from '../core/geo';
import { droneModelUri } from '../cesium/droneModel';
import { profileFor } from '../core/profiles';
import { contactName, identify, IDENTITY_LABEL, type Identity } from '../core/traffic';
import { poseOrientation, posePosition } from '../cesium/pose';
import { createViewer } from '../cesium/setup';
import { missionPath } from '../mission/plan';
import { emit, h, on, setText, type Panel, type PanelContext } from './Panel';

interface VehicleVisual {
  entity: Entity;
  position: Cartesian3;
  orientation: Quaternion;
  ground: Cartesian3;
  trail: Cartesian3[];
  labelText: string;
  /** 만든 다음 프레임부터 true. Cesium 이 개체를 받아들인 뒤에만 추적 대상으로 삼을 수 있다 */
  ready: boolean;
  extras: Entity[];
}

const SELECTED = Color.fromCssColorString('#ffd23f');
const OTHER = Color.fromCssColorString('#b8c4d0');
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
  // 건물·구조물 윗면 높이를 충돌 검사에 넣는다 (기체 모형·경로선 같은 표시물은 뺀다)
  ctx.session.terrain.setSurfaceSampler(async (points) => {
    if (viewer.isDestroyed() || !viewer.scene.sampleHeightSupported) return points.map(() => null);
    const cartos = points.map((p) => Cartographic.fromDegrees(p.lonDeg, p.latDeg));
    const result = await viewer.scene.sampleHeightMostDetailed(cartos, viewer.entities.values.slice(), 1.0);
    return result.map((c) => (c && Number.isFinite(c.height) ? c.height : null));
  });
  // 개발 중 화면 검증용 (배포 빌드에는 들어가지 않는다)
  if (import.meta.env.DEV) (window as unknown as { __gcsViewer?: unknown }).__gcsViewer = viewer;
  if (import.meta.env.DEV) (window as unknown as { __gcsSession?: unknown }).__gcsSession = ctx.session;
  const { scene } = viewer;

  const tools = h('div', 'map-tools');
  const followButton = h('button', 'tool-button active', '기체 따라가기');
  followButton.title = '켜면 선택한 기체가 화면 가운데에 머뭅니다';
  const pickHint = h('div', 'pick-hint', '이동할 지점을 지도에서 누르세요 · Esc 취소');
  tools.append(followButton);
  el.append(tools, pickHint);

  const visuals = new Map<number, VehicleVisual>();
  let follow = true;
  let compact = false;
  let framedOnce = false;

  function ensureVisual(entry: VehicleEntry): VehicleVisual {
    const sysId = entry.info.sysId;
    let v = visuals.get(sysId);
    if (v) return v;
    const visual: VehicleVisual = {
      entity: undefined as unknown as Entity,
      position: new Cartesian3(), orientation: new Quaternion(), ground: new Cartesian3(),
      trail: [], labelText: '', ready: false, extras: [],
    };
    visual.entity = viewer.entities.add({
      id: `vehicle-${sysId}`,
      position: new CallbackPositionProperty(() => visual.position, false),
      orientation: new CallbackProperty(() => visual.orientation, false),
      // 강 쪽이 아니라 도심 건물이 배경에 들어오도록 북동쪽 위에서 내려다본다
      viewFrom: new Cartesian3(300, 380, 210),
      model: {
        uri: droneModelUri(profileFor(entry.info.vehicleType).key), minimumPixelSize: 44, maximumScale: 120, shadows: ShadowMode.ENABLED,
        // 프로펠러는 시동이 걸렸을 때만 돈다
        runAnimations: new CallbackProperty(() => ctx.store.state.vehicles[sysId]?.frame?.armed ?? false, false),
      },
      label: {
        text: new CallbackProperty(() => visual.labelText, false),
        font: '600 14px "Segoe UI", "Malgun Gothic", sans-serif',
        fillColor: new CallbackProperty(() => (ctx.store.state.selectedSysId === sysId ? SELECTED : OTHER), false),
        outlineColor: Color.BLACK, outlineWidth: 3, style: LabelStyle.FILL_AND_OUTLINE,
        showBackground: true, backgroundColor: Color.fromCssColorString('#0b1118').withAlpha(0.75),
        backgroundPadding: new Cartesian2(7, 4),
        pixelOffset: new Cartesian2(0, -52), verticalOrigin: VerticalOrigin.BOTTOM,
        horizontalOrigin: HorizontalOrigin.CENTER, disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    });
    // 지나온 궤적
    visual.extras.push(viewer.entities.add({
      polyline: {
        positions: new CallbackProperty(() => visual.trail, false), width: 2,
        material: Color.fromCssColorString('#ffffff').withAlpha(0.7),
      },
    }));
    // 기체에서 지면까지 내린 선 (높이 가늠용)
    visual.extras.push(viewer.entities.add({
      polyline: {
        positions: new CallbackProperty(() => [visual.position, visual.ground], false), width: 1,
        material: Color.fromCssColorString('#ffffff').withAlpha(0.45),
      },
    }));
    visuals.set(sysId, visual);
    v = visual;
    return v;
  }

  scene.preUpdate.addEventListener(() => {
    const now = performance.now();
    const state = ctx.store.state;
    for (const v of visuals.values()) v.ready = true;
    for (const entry of Object.values(state.vehicles)) {
      const pose = displayPose(entry, now);
      if (!pose || !entry.frame) continue;
      const v = ensureVisual(entry);
      posePosition(pose, v.position);
      poseOrientation(pose, v.orientation);
      const f = entry.frame;
      const groundH = f.terrainM === null ? 0 : f.terrainM + entry.datumOffsetM;
      Cartesian3.fromDegrees(pose.lonDeg, pose.latDeg, groundH, undefined, v.ground);
      const lost = entry.link === 'lost' ? ' · 연결 끊김' : '';
      v.labelText = `${vehicleName(entry.info.sysId)} · ${f.mode} · ${f.altRelM.toFixed(0)} m${lost}`;
      const last = v.trail[v.trail.length - 1];
      if (!last || Cartesian3.distance(last, v.position) > 2) {
        v.trail.push(Cartesian3.clone(v.position));
        if (v.trail.length > 3000) v.trail.splice(0, v.trail.length - 3000);
      }
    }
    const selected = ctx.store.selected;
    if (selected?.frame && !framedOnce) {
      framedOnce = true;
      const v = visuals.get(selected.info.sysId);
      if (v) {
        viewer.camera.lookAt(v.position, new HeadingPitchRange(CesiumMath.toRadians(218), CesiumMath.toRadians(-24), 520));
        viewer.camera.lookAtTransform(Matrix4.IDENTITY);
      }
    }
    applyFollow();
  });

  function applyFollow(): void {
    const id = ctx.store.state.selectedSysId;
    const visual = follow && id !== null ? visuals.get(id) : undefined;
    const target = visual?.ready ? visual.entity : undefined;
    if (viewer.trackedEntity !== target) viewer.trackedEntity = target;
    followButton.classList.toggle('active', follow);
  }
  followButton.addEventListener('click', () => {
    follow = !follow;
    applyFollow();
  });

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
    const key = [
      state.selectedSysId, entry?.mission?.createdAtMs, entry?.mission?.items.length, state.draftMission?.createdAtMs,
      home?.latDeg, home?.lonDeg, home?.altMslM, offset.toFixed(1),
    ].join('|');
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
        if (entry?.mission) drawMission(entry.mission, home, offset, MISSION, false);
        if (state.draftMission) drawMission(state.draftMission, home, offset, DRAFT, true);
      }
    }
    applyFollow();
    const picking = (state.pickingGoto || state.pickingPoint !== null) && !compact;
    setText(pickHint, state.pickingPoint === 'rally' ? '랠리 포인트로 쓸 지점을 지도에서 누르세요 · Esc 취소'
      : state.pickingPoint === 'zone' ? '구역의 중심을 지도에서 누르세요 · Esc 취소'
        : '이동할 지점을 지도에서 누르세요 · Esc 취소');
    pickHint.classList.toggle('visible', picking);
    canvasHost.classList.toggle('picking', picking);
  }
  ctx.store.subscribe(refreshStatic);

  // ----- 공역: 지오펜스 · 구역 · 랠리 포인트 -----
  let airspaceEntities: Entity[] = [];
  let airspaceKey = '';
  function refreshAirspace(): void {
    const state = ctx.store.state;
    const entry = ctx.store.selected;
    const home = entry?.info.home ?? null;
    const offset = entry?.datumOffsetM ?? 0;
    const key = JSON.stringify([state.airspace, home?.latDeg, home?.lonDeg, home?.altMslM, offset.toFixed(1)]);
    if (key === airspaceKey) return;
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
  const trafficEntities = new Map<string, { entity: Entity; identity: Identity }>();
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
      const position = Cartesian3.fromDegrees(c.lonDeg, c.latDeg, c.altMslM + offset);
      const text = `${IDENTITY_LABEL[identity]} · ${contactName(c)} · ${Math.round(c.altMslM)} m · ${Math.round(c.speedMs)} m/s`;
      let t = trafficEntities.get(c.id);
      if (t && t.identity !== identity) {
        viewer.entities.remove(t.entity);
        t = undefined;
      }
      if (!t) {
        const color = TRAFFIC_COLOR[identity];
        const entity = viewer.entities.add({
          position,
          point: { pixelSize: identity === 'unknown' ? 15 : 12, color, outlineColor: Color.BLACK, outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY },
          label: {
            text, font: '12px "Segoe UI", "Malgun Gothic", sans-serif', fillColor: color, outlineColor: Color.BLACK, outlineWidth: 3,
            style: LabelStyle.FILL_AND_OUTLINE, pixelOffset: new Cartesian2(0, -16), disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        });
        t = { entity, identity };
        trafficEntities.set(c.id, t);
      } else {
        t.entity.position = new ConstantPositionProperty(position);
        if (t.entity.label) t.entity.label.text = new ConstantProperty(text);
      }
    }
  }
  ctx.store.subscribe(refreshTraffic);

  // ----- 공간분석 서버가 계산한 가시권 (GeoJSON, 지면에 붙여 그린다) -----
  let viewshedEntities: Entity[] = [];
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
  let lastMoveMs = 0;
  const moveHandler = new ScreenSpaceEventHandler(scene.canvas);
  moveHandler.setInputAction((event: ScreenSpaceEventHandler.MotionEvent) => {
    const now = performance.now();
    if (compact || now - lastMoveMs < 120) return;
    lastMoveMs = now;
    const hit = scene.pickPositionSupported ? scene.pickPosition(event.endPosition) : undefined;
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
    setText(readout, `가리킨 곳 ${CesiumMath.toDegrees(carto.latitude).toFixed(5)}, ${CesiumMath.toDegrees(carto.longitude).toFixed(5)} · 표면 높이 해발 ${Math.round(msl)} m${rel}`);
  }, ScreenSpaceEventType.MOUSE_MOVE);

  // ----- 지점 이동 목표 표시 -----
  let gotoMarker: Entity | null = null;
  on<(GeoPoint & { altMslM: number }) | null>(ctx.bus, 'goto-target', (target) => {
    if (gotoMarker) viewer.entities.remove(gotoMarker);
    gotoMarker = null;
    if (!target) return;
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
    if (!hit || !Number.isFinite(hit.x)) {
      const ray = viewer.camera.getPickRay(position);
      hit = ray ? scene.globe.pick(ray, scene) : undefined;
    }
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
  canvasHost.addEventListener('contextmenu', (e) => e.preventDefault());
  handler.setInputAction((event: ScreenSpaceEventHandler.PositionedEvent) => {
    if (compact) return;
    const point = pointAt(event.position);
    if (!point) return;
    const state = ctx.store.state;
    const entry = ctx.store.selected;
    const flying = !!entry?.frame && entry.frame.armed && entry.frame.altRelM > 1;
    menu.textContent = '';
    menu.append(h('div', 'map-menu-title', `${point.latDeg.toFixed(5)}, ${point.lonDeg.toFixed(5)}`));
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
    const hasHome = !!entry?.info.home;
    item('여기를 정찰 · 격자 수색', hasHome ? '경로 자동 생성 → 점검 → 올리기' : '이륙 지점을 아직 모름', hasHome, () => emit(ctx.bus, 'recon-picked', { kind: 'grid', point }));
    item('여기를 정찰 · 선회 감시', hasHome ? '이 지점을 둘러 도는 경로' : '이륙 지점을 아직 모름', hasHome, () => emit(ctx.bus, 'recon-picked', { kind: 'orbit', point }));
    item('랠리 포인트로 추가', '', true, () => emit(ctx.bus, 'airspace-picked', { kind: 'rally', point }));
    item('금지·제한 구역 추가', '공역 창의 설정값으로', true, () => emit(ctx.bus, 'airspace-picked', { kind: 'zone', point }));
    const host = el.getBoundingClientRect();
    menu.classList.add('visible');
    const x = Math.min(event.position.x + 6, host.width - menu.offsetWidth - 8);
    const y = Math.min(event.position.y + 6, host.height - menu.offsetHeight - 8);
    menu.style.left = `${Math.max(8, x)}px`;
    menu.style.top = `${Math.max(8, y)}px`;
  }, ScreenSpaceEventType.RIGHT_CLICK);
  viewer.camera.moveStart.addEventListener(closeMenu);
  handler.setInputAction((event: ScreenSpaceEventHandler.PositionedEvent) => {
    if (compact) return;
    const pickingPoint = ctx.store.state.pickingPoint;
    closeMenu();
    if (ctx.store.state.pickingGoto || pickingPoint) {
      const point = pointAt(event.position);
      if (!point) return;
      if (pickingPoint) emit(ctx.bus, 'airspace-picked', { kind: pickingPoint, point });
      else emit<GeoPoint>(ctx.bus, 'goto-picked', point);
      return;
    }
    const picked = scene.pick(event.position) as { id?: Entity } | undefined;
    const id = picked?.id?.id;
    if (typeof id === 'string' && id.startsWith('vehicle-')) ctx.session.select(Number(id.slice(8)));
  }, ScreenSpaceEventType.LEFT_CLICK);

  window.addEventListener('keydown', (e) => {
    const s = ctx.store.state;
    if (e.key === 'Escape') closeMenu();
    if (e.key === 'Escape' && (s.pickingGoto || s.pickingPoint)) ctx.store.update((st) => { st.pickingGoto = false; st.pickingPoint = null; });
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
