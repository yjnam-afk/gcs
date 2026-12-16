/**
 * 실측 도로 구성 겹쳐 보기: 차로(실제 폭)·버스전용차로·보도·자전거도로·횡단보도.
 * 자료는 /twin/lanes (국토지리정보원 정밀도로지도). 차로는 잰 폭 그대로의 띠로 그린다.
 * 폭을 재지 못한 차로와 교차로 안 주행 경로는 가는 선으로만 그린다 (폭을 짐작해 그리지 않는다).
 *  - 차량 하늘색 · 버스 파랑 · 보행자 초록 · 자전거 주황 · 횡단보도 노랑
 */
import {
  Cartesian2,
  Cartesian3,
  ClassificationType,
  Color,
  ColorGeometryInstanceAttribute,
  CornerType,
  CorridorGeometry,
  DistanceDisplayCondition,
  GeometryInstance,
  GroundPolylineGeometry,
  GroundPolylinePrimitive,
  GroundPrimitive,
  HorizontalOrigin,
  LabelCollection,
  LabelStyle,
  Math as CesiumMath,
  PerInstanceColorAppearance,
  PolygonGeometry,
  PolygonHierarchy,
  PolylineColorAppearance,
  VerticalOrigin,
  type Viewer,
} from 'cesium';

interface LaneData {
  lanes: Array<{ id: string; laneNo: number; junction: boolean; widthM: number | null; widthCheck: 'ok' | 'suspect' | 'unverified'; carriagewayM: number | null; lanes: number; use: 'vehicle' | 'bus'; line: number[] }>;
  walks: Array<{ use: 'pedestrian' | 'bicycle'; ring: number[] }>;
  crossings: Array<{ use: 'pedestrian' | 'bicycle'; ring: number[] }>;
}

const RADIUS_M = 700;
/** 이보다 높이 올라가면 받지 않는다 (차로가 보이지 않는 높이) */
const MAX_CAMERA_M = 2500;
const COLOR = { vehicle: '#4fc3f7', bus: '#3d5afe', pedestrian: '#66bb6a', bicycle: '#ffa726', crossing: '#fff176' } as const;

export interface RoadUseHandle {
  setVisible(on: boolean): void;
}

export function attachRoadUse(viewer: Viewer): RoadUseHandle {
  const labels = viewer.scene.primitives.add(new LabelCollection({ scene: viewer.scene })) as LabelCollection;
  let areas: GroundPrimitive | null = null;
  let lines: GroundPolylinePrimitive | null = null;
  let visible = false;
  let loadedAt: { lon: number; lat: number } | null = null;
  let busy = false;

  const clear = (): void => {
    labels.removeAll();
    if (areas) viewer.scene.groundPrimitives.remove(areas);
    if (lines) viewer.scene.groundPrimitives.remove(lines);
    areas = null;
    lines = null;
  };

  const show = (data: LaneData): void => {
    clear();
    const fills: GeometryInstance[] = [];
    const thin: GeometryInstance[] = [];
    const tint = (css: string, alpha: number) => ColorGeometryInstanceAttribute.fromColor(Color.fromCssColorString(css).withAlpha(alpha));
    for (const ring of [...data.walks, ...data.crossings.map((c) => ({ ring: c.ring, use: c.use === 'bicycle' ? ('bicycle' as const) : ('crossing' as const) }))]) {
      if (ring.ring.length < 6) continue;
      fills.push(new GeometryInstance({
        geometry: new PolygonGeometry({ polygonHierarchy: new PolygonHierarchy(Cartesian3.fromDegreesArray(ring.ring)), vertexFormat: PerInstanceColorAppearance.VERTEX_FORMAT }),
        attributes: { color: tint(COLOR[ring.use], 0.38) },
      }));
    }
    let labelled = 0;
    for (const lane of data.lanes) {
      if (lane.line.length < 4) continue;
      const positions = Cartesian3.fromDegreesArray(lane.line);
      // 검산이 어긋난 폭은 띠로 그리지 않는다 (틀린 폭을 사실처럼 보이지 않게)
      if (lane.widthM === null || lane.junction || lane.widthCheck === 'suspect') {
        thin.push(new GeometryInstance({ geometry: new GroundPolylineGeometry({ positions, width: 1.5 }), attributes: { color: tint(COLOR[lane.use], lane.junction ? 0.35 : 0.7) } }));
        continue;
      }
      // 이웃 차로와 구분되도록 양옆을 조금 남긴다 (띠 폭 = 실측 폭 − 0.3 m)
      fills.push(new GeometryInstance({
        geometry: new CorridorGeometry({ positions, width: Math.max(0.5, lane.widthM - 0.3), cornerType: CornerType.MITERED, vertexFormat: PerInstanceColorAppearance.VERTEX_FORMAT }),
        attributes: { color: tint(COLOR[lane.use], 0.42) },
      }));
      if (labelled < 600) {
        labelled += 1;
        const mid = (lane.line.length >> 2) << 1;
        labels.add({
          position: Cartesian3.fromDegrees(lane.line[mid], lane.line[mid + 1], 0),
          text: `${lane.use === 'bus' ? '버스 ' : ''}${lane.widthM.toFixed(2)} m`,
          font: '600 22px "Malgun Gothic", "Segoe UI", sans-serif',
          scale: 0.5,
          fillColor: Color.WHITE,
          outlineColor: Color.fromCssColorString('#10151b'),
          outlineWidth: 4,
          style: LabelStyle.FILL_AND_OUTLINE,
          horizontalOrigin: HorizontalOrigin.CENTER,
          verticalOrigin: VerticalOrigin.CENTER,
          heightReference: 1, // 땅에 붙인다
          distanceDisplayCondition: new DistanceDisplayCondition(0, 350),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        });
      }
    }
    if (fills.length) {
      areas = viewer.scene.groundPrimitives.add(new GroundPrimitive({ geometryInstances: fills, appearance: new PerInstanceColorAppearance({ flat: true, translucent: true }), classificationType: ClassificationType.TERRAIN, asynchronous: true })) as GroundPrimitive;
    }
    if (thin.length) {
      lines = viewer.scene.groundPrimitives.add(new GroundPolylinePrimitive({ geometryInstances: thin, appearance: new PolylineColorAppearance(), classificationType: ClassificationType.TERRAIN, asynchronous: true })) as GroundPolylinePrimitive;
    }
  };

  const refresh = (): void => {
    if (busy || !visible || viewer.isDestroyed()) return;
    if (viewer.camera.positionCartographic.height > MAX_CAMERA_M) return;
    const canvas = viewer.scene.canvas;
    const hit = viewer.camera.pickEllipsoid(new Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2));
    const c = hit ? viewer.scene.globe.ellipsoid.cartesianToCartographic(hit) : viewer.camera.positionCartographic;
    const lon = CesiumMath.toDegrees(c.longitude);
    const lat = CesiumMath.toDegrees(c.latitude);
    if (loadedAt && Math.hypot((loadedAt.lon - lon) * 111_320 * Math.cos(c.latitude), (loadedAt.lat - lat) * 110_540) < RADIUS_M * 0.5) return;
    busy = true;
    void fetch(`/twin/lanes?lon=${lon.toFixed(6)}&lat=${lat.toFixed(6)}&r=${RADIUS_M}`)
      .then((r) => (r.ok ? (r.json() as Promise<LaneData>) : null))
      .then((data) => {
        if (!data || viewer.isDestroyed()) return;
        loadedAt = { lon, lat };
        if (visible) show(data);
      })
      .catch(() => undefined)
      .finally(() => { busy = false; });
  };
  viewer.camera.moveEnd.addEventListener(refresh);

  return {
    setVisible(on: boolean): void {
      if (on === visible) return;
      visible = on;
      if (on) {
        loadedAt = null;
        refresh();
      } else clear();
    },
  };
}
