/**
 * 국가 공역 겹쳐 보기: 법으로 정해진 비행금지·제한구역, 관제권 등을 지도에 늘 그린다.
 * 자료는 /twin/airspace (국토교통부 항공정보). 받은 구역은 'gcs-national' 이벤트로 알려 경고·임무 점검이 같이 쓴다.
 */
import {
  Cartesian2,
  Cartesian3,
  ClassificationType,
  Color,
  ColorGeometryInstanceAttribute,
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
import { NATIONAL_LABEL, type NationalKind, type NationalZone } from '../core/airspace';

const COLOR: Record<NationalKind, string> = {
  prohibited: '#ff453a', restricted: '#ff9f0a', ctr: '#0a84ff', atz: '#64d2ff', ua: '#30d158', danger: '#ff375f', moa: '#98989d', alert: '#ffd60a',
};
/** 면을 칠하는 종류 (들어가면 안 되는 곳). 나머지는 테두리만 */
const FILLED: NationalKind[] = ['prohibited', 'restricted', 'ctr', 'atz', 'danger'];
const CELL = 0.5;

export function attachAirspace(viewer: Viewer): void {
  const labels = viewer.scene.primitives.add(new LabelCollection({ scene: viewer.scene })) as LabelCollection;
  let areas: GroundPrimitive | null = null;
  let lines: GroundPolylinePrimitive | null = null;
  let cell = '';
  let busy = false;

  const draw = (zones: NationalZone[]): void => {
    labels.removeAll();
    if (areas) viewer.scene.groundPrimitives.remove(areas);
    if (lines) viewer.scene.groundPrimitives.remove(lines);
    areas = null;
    lines = null;
    const fills: GeometryInstance[] = [];
    const edges: GeometryInstance[] = [];
    for (const z of zones) {
      const color = Color.fromCssColorString(COLOR[z.kind]);
      for (const ring of z.rings) {
        const positions = ring.map(([lon, lat]) => Cartesian3.fromDegrees(lon, lat));
        edges.push(new GeometryInstance({
          geometry: new GroundPolylineGeometry({ positions, width: FILLED.includes(z.kind) ? 3 : 2 }),
          attributes: { color: ColorGeometryInstanceAttribute.fromColor(color.withAlpha(0.9)) },
        }));
        if (FILLED.includes(z.kind)) {
          fills.push(new GeometryInstance({
            geometry: new PolygonGeometry({ polygonHierarchy: new PolygonHierarchy(positions) }),
            attributes: { color: ColorGeometryInstanceAttribute.fromColor(color.withAlpha(z.kind === 'prohibited' ? 0.16 : 0.09)) },
          }));
        }
        let lon = 0;
        let lat = 0;
        for (const p of ring) { lon += p[0]; lat += p[1]; }
        labels.add({
          position: Cartesian3.fromDegrees(lon / ring.length, lat / ring.length, 0),
          text: `${z.name || NATIONAL_LABEL[z.kind]}\n${NATIONAL_LABEL[z.kind]}${z.upper ? ` · ${z.lower || 'SFC'}~${z.upper}` : ''}`,
          font: '600 13px system-ui, sans-serif',
          fillColor: color,
          outlineColor: Color.BLACK.withAlpha(0.85),
          outlineWidth: 3,
          style: LabelStyle.FILL_AND_OUTLINE,
          horizontalOrigin: HorizontalOrigin.CENTER,
          verticalOrigin: VerticalOrigin.CENTER,
          pixelOffset: new Cartesian2(0, 0),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          distanceDisplayCondition: new DistanceDisplayCondition(1500, 400_000),
        });
      }
    }
    if (fills.length) {
      areas = viewer.scene.groundPrimitives.add(new GroundPrimitive({
        geometryInstances: fills, appearance: new PerInstanceColorAppearance({ flat: true, translucent: true }), classificationType: ClassificationType.TERRAIN, asynchronous: true,
      })) as GroundPrimitive;
    }
    if (edges.length) {
      lines = viewer.scene.groundPrimitives.add(new GroundPolylinePrimitive({
        geometryInstances: edges, appearance: new PolylineColorAppearance(), asynchronous: true,
      })) as GroundPolylinePrimitive;
    }
  };

  const refresh = async (): Promise<void> => {
    if (busy || viewer.isDestroyed()) return;
    const c = viewer.camera.positionCartographic;
    if (c.height > 600_000) return;
    // 보는 곳: 화면 가운데가 땅에 닿는 점, 없으면 카메라 바로 아래
    const hit = viewer.camera.pickEllipsoid(new Cartesian2(viewer.canvas.clientWidth / 2, viewer.canvas.clientHeight / 2));
    const at = hit ? viewer.scene.globe.ellipsoid.cartesianToCartographic(hit) : c;
    const lon = CesiumMath.toDegrees(at.longitude);
    const lat = CesiumMath.toDegrees(at.latitude);
    const key = `${Math.floor(lon / CELL)}_${Math.floor(lat / CELL)}`;
    if (key === cell) return;
    busy = true;
    try {
      const r = await fetch(`/twin/airspace?lon=${lon.toFixed(4)}&lat=${lat.toFixed(4)}`);
      if (!r.ok) return;
      const body = (await r.json()) as { zones?: NationalZone[] };
      if (viewer.isDestroyed() || !Array.isArray(body.zones)) return;
      cell = key;
      draw(body.zones);
      window.dispatchEvent(new CustomEvent('gcs-national', { detail: body.zones }));
    } catch {
      // 못 받으면 다음 움직임 때 다시
    } finally {
      busy = false;
    }
  };
  viewer.camera.moveEnd.addEventListener(() => void refresh());
  window.setTimeout(() => void refresh(), 3000);
}
