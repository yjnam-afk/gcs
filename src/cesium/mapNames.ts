/**
 * 지도 위 도로명·지명 표시. 자료는 트윈 자료 서버(/twin/names: 사내 도로명 구간·행정동·지명)에서 받는다.
 *  - 큰길(고속도로·대로·로)은 길 따라 옅은 선을 긋고 이름표를 단다. 골목(길)은 가까이 갔을 때만 이름이 보인다
 *  - 카메라가 받은 영역 밖으로 멀리 가면 그 자리 것을 다시 받는다
 */
import {
  Cartesian2,
  Cartesian3,
  Color,
  ColorGeometryInstanceAttribute,
  DistanceDisplayCondition,
  GeometryInstance,
  GroundPolylineGeometry,
  GroundPolylinePrimitive,
  HorizontalOrigin,
  LabelCollection,
  LabelStyle,
  Math as CesiumMath,
  NearFarScalar,
  PolylineColorAppearance,
  VerticalOrigin,
  type Viewer,
} from 'cesium';

interface MapNames {
  roads: Array<{ name: string; cls: number; widthM: number; at: [number, number, number]; line: number[] }>;
  places: Array<{ name: string; kind: 'dong' | 'place'; at: [number, number, number] }>;
  widths?: Array<{ name: string; widthM: number; lanes: number; oneWay: boolean; at: [number, number, number] }>;
}

const RADIUS_M = 6000;
/** 골목(길) 이름은 화면 가운데에서 이 거리 안의 것만 만든다 (수천 개를 다 만들면 글자 그리는 데만 십수 초가 걸린다) */
const ALLEY_RADIUS_M = 1500;
/** 이름표는 한 번에 이만큼씩 나눠 만든다 (한꺼번에 만들면 화면이 멈춘다) */
const LABELS_PER_STEP = 20;
const FONT = '"Malgun Gothic", "Segoe UI", sans-serif';

/** 등급별 표시 거리 (m): 1 고속도로 · 2 대로 · 3 로 · 4 길 */
const ROAD_FAR: Record<number, number> = { 1: 14_000, 2: 9000, 3: 4500, 4: 700 };
/** 같은 이름의 이름표 사이 최소 거리 (m) */
const ROAD_GAP: Record<number, number> = { 1: 1500, 2: 900, 3: 500, 4: 380 };

export interface MapNamesHandle {
  setVisible(on: boolean): void;
}

export function attachMapNames(viewer: Viewer): MapNamesHandle {
  const labels = viewer.scene.primitives.add(new LabelCollection({ scene: viewer.scene })) as LabelCollection;
  let lines: GroundPolylinePrimitive | null = null;
  /** 골목: 보는 자리 둘레 것만 그린다 (수천 개라 다 그리면 무겁다). 자리를 옮기면 다시 만든다 */
  let alleyLines: GroundPolylinePrimitive | null = null;
  let visible = true;
  let loaded: { lon: number; lat: number; data: MapNames } | null = null;
  let shownAt: { lon: number; lat: number } | null = null;
  let buildToken = 0;
  let busy = false;
  // 도로 폭은 보는 자리 둘레 1.5 km 만 받으므로 이름과 따로, 700 m 넘게 옮기면 다시 받는다
  let widthData: NonNullable<MapNames['widths']> = [];
  let widthAt: { lon: number; lat: number } | null = null;
  let widthBusy = false;

  const metres = (a: { lon: number; lat: number }, lon: number, lat: number): number =>
    Math.hypot((a.lon - lon) * 111_320 * Math.cos(CesiumMath.toRadians(lat)), (a.lat - lat) * 110_540);

  const show = (data: MapNames, centre: { lon: number; lat: number }, withLines: boolean): void => {
    labels.removeAll();
    shownAt = centre;
    const token = (buildToken += 1);
    const todo: Array<() => void> = [];
    if (withLines && lines) {
      viewer.scene.groundPrimitives.remove(lines);
      lines = null;
    }
    const placed: Array<{ name: string; lon: number; lat: number }> = [];
    const instances: GeometryInstance[] = [];
    const alleys: GeometryInstance[] = [];
    const alleyColor = ColorGeometryInstanceAttribute.fromColor(Color.fromCssColorString('#fffbe8').withAlpha(0.9));
    const alleyLine = (flat: number[]): void => {
      alleys.push(new GeometryInstance({ geometry: new GroundPolylineGeometry({ positions: Cartesian3.fromDegreesArray(flat), width: 2.2 }), attributes: { color: alleyColor } }));
    };
    // 큰길부터 놓아, 같은 이름이 겹칠 때 큰길 쪽 이름표가 남게 한다
    for (const r of [...data.roads].sort((a, b) => a.cls - b.cls)) {
      const cls = Math.min(4, Math.max(1, r.cls));
      if (cls === 4) {
        // 골목: 도로 양끝 선. 자리는 도로명 구간 중심선, 폭은 자료 값(도로 폭)이다. 폭 값이 없으면 중심선만 긋는다
        if (r.line.length >= 4 && metres(centre, r.at[0], r.at[1]) <= ALLEY_RADIUS_M) {
          const half = r.widthM > 0 ? Math.min(30, r.widthM) / 2 : 0;
          if (half < 1) alleyLine(r.line);
          else {
            const kx = 111_320 * Math.cos(CesiumMath.toRadians(r.at[1])), ky = 110_540;
            const n = r.line.length / 2;
            const left: number[] = [], right: number[] = [];
            for (let i = 0; i < n; i += 1) {
              const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
              const dx = (r.line[b * 2] - r.line[a * 2]) * kx, dy = (r.line[b * 2 + 1] - r.line[a * 2 + 1]) * ky;
              const len = Math.hypot(dx, dy) || 1;
              const ox = ((-dy / len) * half) / kx, oy = ((dx / len) * half) / ky;
              left.push(r.line[i * 2] + ox, r.line[i * 2 + 1] + oy);
              right.push(r.line[i * 2] - ox, r.line[i * 2 + 1] - oy);
            }
            alleyLine(left);
            alleyLine(right);
          }
        }
      } else if (withLines && r.line.length >= 4) {
        instances.push(
          new GeometryInstance({
            geometry: new GroundPolylineGeometry({ positions: Cartesian3.fromDegreesArray(r.line), width: cls === 1 ? 5 : cls === 2 ? 4 : 2.5 }),
            attributes: { color: ColorGeometryInstanceAttribute.fromColor(Color.fromCssColorString(cls === 1 ? '#ffb347' : '#fff3c4').withAlpha(cls === 3 ? 0.3 : 0.42)) },
          }),
        );
      }
      if (cls === 4 && metres(centre, r.at[0], r.at[1]) > ALLEY_RADIUS_M) continue;
      const gap = ROAD_GAP[cls];
      if (placed.some((p) => p.name === r.name && metres(p, r.at[0], r.at[1]) < gap)) continue;
      placed.push({ name: r.name, lon: r.at[0], lat: r.at[1] });
      todo.push(() => labels.add({
        position: Cartesian3.fromDegrees(r.at[0], r.at[1], r.at[2] + 4),
        text: r.name,
        font: `${cls === 3 ? 500 : 700} ${cls === 1 ? 30 : cls === 2 ? 28 : cls === 3 ? 26 : 30}px ${FONT}`,
        scale: 0.5,
        fillColor: Color.fromCssColorString(cls === 1 ? '#ffd9a0' : cls === 4 ? '#ffffff' : '#fff6d6'),
        outlineColor: Color.fromCssColorString('#1a1f26'),
        outlineWidth: cls === 4 ? 3 : 4,
        style: LabelStyle.FILL_AND_OUTLINE,
        horizontalOrigin: HorizontalOrigin.CENTER,
        verticalOrigin: VerticalOrigin.CENTER,
        distanceDisplayCondition: new DistanceDisplayCondition(0, ROAD_FAR[cls]),
        scaleByDistance: new NearFarScalar(300, 1.15, ROAD_FAR[cls], cls === 4 ? 1 : 0.75),
        // 건물 뒤에 있어도 이름은 읽히게 한다 (지도 이름표)
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      }));
    }
    for (const p of data.places) {
      const dong = p.kind === 'dong';
      todo.unshift(() => labels.add({
        position: Cartesian3.fromDegrees(p.at[0], p.at[1], p.at[2] + (dong ? 30 : 8)),
        text: p.name,
        font: `${dong ? 700 : 500} ${dong ? 34 : 24}px ${FONT}`,
        scale: 0.5,
        fillColor: Color.fromCssColorString(dong ? '#ffffff' : '#cfe8d2'),
        outlineColor: Color.fromCssColorString('#10151b'),
        outlineWidth: 5,
        style: LabelStyle.FILL_AND_OUTLINE,
        horizontalOrigin: HorizontalOrigin.CENTER,
        verticalOrigin: VerticalOrigin.BOTTOM,
        pixelOffset: new Cartesian2(0, -4),
        // 동 이름은 넓게 볼 때, 옛 지명은 가까이서
        distanceDisplayCondition: dong ? new DistanceDisplayCondition(1500, 30_000) : new DistanceDisplayCondition(0, 5000),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      }));
    }
    // 도로 폭·차로 수 (수치지형도 도로중심선의 값. 이름 없는 단지 안 도로까지). 가까이 볼 때만 보인다.
    // 같은 폭이 이어지는 길에는 260 m 에 하나만 단다
    const widthPlaced: Array<{ lon: number; lat: number; widthM: number }> = [];
    for (const w of widthData) {
      if (widthPlaced.some((p) => metres(p, w.at[0], w.at[1]) < (p.widthM === w.widthM ? 260 : 90))) continue;
      widthPlaced.push({ lon: w.at[0], lat: w.at[1], widthM: w.widthM });
      todo.push(() => labels.add({
        position: Cartesian3.fromDegrees(w.at[0], w.at[1], w.at[2] + 2),
        text: `${Math.round(w.widthM)} m`,
        font: `700 28px ${FONT}`,
        scale: 0.5,
        fillColor: Color.fromCssColorString('#9fe8ff'),
        outlineColor: Color.fromCssColorString('#0c1620'),
        outlineWidth: 4,
        style: LabelStyle.FILL_AND_OUTLINE,
        horizontalOrigin: HorizontalOrigin.CENTER,
        verticalOrigin: VerticalOrigin.TOP,
        pixelOffset: new Cartesian2(0, 9),
        distanceDisplayCondition: new DistanceDisplayCondition(0, w.widthM >= 15 ? 600 : 300),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      }));
    }
    const pump = (): void => {
      if (token !== buildToken || viewer.isDestroyed()) return;
      for (const add of todo.splice(0, LABELS_PER_STEP)) add();
      if (todo.length) window.setTimeout(pump, 60);
    };
    pump();
    if (withLines && instances.length) {
      lines = viewer.scene.groundPrimitives.add(
        new GroundPolylinePrimitive({ geometryInstances: instances, appearance: new PolylineColorAppearance(), asynchronous: true }),
      ) as GroundPolylinePrimitive;
      lines.show = visible;
    }
    if (alleyLines) viewer.scene.groundPrimitives.remove(alleyLines);
    alleyLines = alleys.length
      ? (viewer.scene.groundPrimitives.add(new GroundPolylinePrimitive({ geometryInstances: alleys, appearance: new PolylineColorAppearance(), asynchronous: true })) as GroundPolylinePrimitive)
      : null;
    if (alleyLines) alleyLines.show = visible;
    labels.show = visible;
  };

  const refresh = (): void => {
    if (busy || !visible || viewer.isDestroyed()) return;
    // 화면 가운데가 가리키는 땅 (못 찾으면 카메라 바로 아래)
    const canvas = viewer.scene.canvas;
    const hit = viewer.camera.pickEllipsoid(new Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2));
    const c = hit ? viewer.scene.globe.ellipsoid.cartesianToCartographic(hit) : viewer.camera.positionCartographic;
    if (!c || viewer.camera.positionCartographic.height > 60_000) return;
    const lon = CesiumMath.toDegrees(c.longitude);
    const lat = CesiumMath.toDegrees(c.latitude);
    if (!widthBusy && viewer.camera.positionCartographic.height < 6000 && (!widthAt || metres(widthAt, lon, lat) > 700)) {
      widthBusy = true;
      fetch(`/twin/road-widths?lon=${lon.toFixed(5)}&lat=${lat.toFixed(5)}&r=1500`)
        .then((r) => (r.ok ? (r.json() as Promise<{ widths: NonNullable<MapNames['widths']> }>) : Promise.reject(new Error(`응답 ${r.status}`))))
        .then((d) => {
          if (viewer.isDestroyed()) return;
          widthData = d.widths;
          widthAt = { lon, lat };
          if (loaded) show(loaded.data, shownAt ?? { lon, lat }, true);
        })
        .catch((err: unknown) => console.warn('도로 폭을 받지 못했습니다 (잠시 뒤 다시 받습니다):', err))
        .finally(() => { widthBusy = false; });
    }
    if (loaded && metres(loaded, lon, lat) < RADIUS_M * 0.6) {
      // 받아 둔 자료 안에서 움직였으면 골목 이름만 그 자리 것으로 바꾼다
      if (shownAt && metres(shownAt, lon, lat) > ALLEY_RADIUS_M * 0.4) show(loaded.data, { lon, lat }, false);
      return;
    }
    busy = true;
    fetch(`/twin/names?lon=${lon.toFixed(4)}&lat=${lat.toFixed(4)}&r=${RADIUS_M}`)
      .then((r) => (r.ok ? (r.json() as Promise<MapNames>) : Promise.reject(new Error(`응답 ${r.status}`))))
      .then((data) => {
        if (viewer.isDestroyed()) return;
        loaded = { lon, lat, data };
        show(data, { lon, lat }, true);
      })
      .catch((err: unknown) => console.warn('도로명·지명을 받지 못했습니다:', err))
      .finally(() => {
        busy = false;
      });
  };

  // 첫 화면이 뜬 뒤에 받는다 (지도·기체 표시보다 먼저 서버를 붙잡지 않게)
  window.setTimeout(refresh, 2500);
  const timer = window.setInterval(() => {
    if (viewer.isDestroyed()) window.clearInterval(timer);
    else refresh();
  }, 4000);

  return {
    setVisible(on: boolean): void {
      visible = on;
      labels.show = on;
      if (lines) lines.show = on;
      if (alleyLines) alleyLines.show = on;
      if (on) refresh();
    },
  };
}
