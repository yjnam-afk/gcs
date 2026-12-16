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
import { NATIONAL_LABEL, nationalCellOf, type NationalKind, type NationalZone } from '../core/airspace';
import type { GeoPoint } from '../core/types';

const COLOR: Record<NationalKind, string> = {
  prohibited: '#ff453a', restricted: '#ff9f0a', ctr: '#0a84ff', atz: '#64d2ff', ua: '#30d158', danger: '#ff375f', moa: '#98989d', alert: '#ffd60a',
};
/** 면을 칠하는 종류 (들어가면 안 되는 곳). 나머지는 테두리만 */
const FILLED: NationalKind[] = ['prohibited', 'restricted', 'ctr', 'atz', 'danger'];

export function attachAirspace(viewer: Viewer): void {
  const labels = viewer.scene.primitives.add(new LabelCollection({ scene: viewer.scene })) as LabelCollection;
  let areas: GroundPrimitive | null = null;
  let lines: GroundPolylinePrimitive | null = null;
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

  /** 받은 칸. 화면을 옮겨도 버리지 않는다 (돌아왔을 때 다시 받지 않고, 먼 곳의 기체도 계속 덮인다) */
  const loaded = new Map<string, NationalZone[]>();
  const retryAt = new Map<string, number>();

  /** 화면 가운데가 땅에 닿는 점, 없으면 카메라 바로 아래 */
  const looking = (): GeoPoint | null => {
    const c = viewer.camera.positionCartographic;
    if (c.height > 600_000) return null;
    const hit = viewer.camera.pickEllipsoid(new Cartesian2(viewer.canvas.clientWidth / 2, viewer.canvas.clientHeight / 2));
    const at = hit ? viewer.scene.globe.ellipsoid.cartesianToCartographic(hit) : c;
    return { lonDeg: CesiumMath.toDegrees(at.longitude), latDeg: CesiumMath.toDegrees(at.latitude) };
  };
  const refresh = async (): Promise<void> => {
    if (busy || viewer.isDestroyed() || document.hidden) return;
    const wanted = new Map<string, GeoPoint>();
    for (const p of [...watched(), looking()]) if (p && p.lonDeg > 123 && p.lonDeg < 133 && p.latDeg > 32 && p.latDeg < 40) wanted.set(nationalCellOf(p), p);
    const missing = [...wanted].filter(([k]) => !loaded.has(k) && performance.now() >= (retryAt.get(k) ?? 0));
    if (!missing.length) return;
    busy = true;
    let got = false;
    for (const [key, p] of missing) {
      try {
        const r = await fetch(`/twin/airspace?lon=${p.lonDeg.toFixed(4)}&lat=${p.latDeg.toFixed(4)}`);
        const body = r.ok ? (await r.json()) as { zones?: NationalZone[] } : null;
        if (!Array.isArray(body?.zones)) throw new Error(`응답 ${r.status}`);
        loaded.set(key, body.zones);
        got = true;
      } catch (err) {
        console.warn('국가 공역을 받지 못했습니다 (30초 뒤 다시):', err);
        retryAt.set(key, performance.now() + 30_000);
      }
    }
    busy = false;
    if (!got || viewer.isDestroyed()) return;
    // 칸 경계에 걸친 구역은 두 칸에 다 들어 있다
    const zones = [...new Map([...loaded.values()].flat().map((z) => [z.id, z])).values()];
    draw(zones);
    window.dispatchEvent(new CustomEvent('gcs-national', { detail: { zones, cells: [...loaded.keys()] } }));
  };
  viewer.camera.moveEnd.addEventListener(() => void refresh());
  const timer = window.setInterval(() => { if (viewer.isDestroyed()) window.clearInterval(timer); else void refresh(); }, 3000);
}

/** 화면이 보는 곳 말고도 공역이 있어야 하는 곳 (기체·이륙 지점·임무) */
let watched: () => GeoPoint[] = () => [];
export function watchAirspace(points: () => GeoPoint[]): void { watched = points; }
