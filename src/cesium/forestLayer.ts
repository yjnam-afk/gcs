/**
 * 임상도 (사내 공간정보 서버 forest 층) 를 지도에 입힌다.
 *  - 계절 색: 숲 조각의 임상(침엽·활엽·혼효)에 따라 달마다 다른 색을 사진 위에 반투명으로 덧입힌다.
 *    임상은 자료 값, 달별 색은 규칙이다. 여름(6~8월)은 사진 그대로다
 *  - 나무 높이 이름표: 숲 조각마다 임분고(m). 지형 높이에 이만큼 더한 것이 그 산의 실제 꼭대기다
 */
import {
  Cartesian2,
  Cartesian3,
  Cartographic,
  Color,
  DistanceDisplayCondition,
  HeightReference,
  HorizontalOrigin,
  ImageryLayer,
  LabelCollection,
  LabelStyle,
  Math as CesiumMath,
  Rectangle,
  UrlTemplateImageryProvider,
  VerticalOrigin,
  type Viewer,
} from 'cesium';

import { channel } from './channel';
import { sampleTerrainHeights } from './setup';

interface StandLabel { at: [number, number]; h: number; kind: 'c' | 'd' | 'm' | 'b' | 'n'; sp: string; dn: string; areaM2: number }
const KIND: Record<StandLabel['kind'], string> = { c: '침엽', d: '활엽', m: '혼효', b: '대나무', n: '숲' };
const FONT = '"Malgun Gothic", "Segoe UI", sans-serif';

/** 보여 줄 달: 저장된 값(1~12)이 있으면 그 달, 없으면 오늘 */
export function seasonMonth(): number {
  try {
    const v = Number(window.localStorage.getItem('gcs-season'));
    if (v >= 1 && v <= 12) return v;
  } catch { /* 없음 */ }
  return new Date().getMonth() + 1;
}

/** setVisible: 숲 색 덧입힘 (항공사진 바닥일 때만 쓴다. 합친 바닥에는 들어 있다) */
export function attachForest(viewer: Viewer): { setVisible: (on: boolean) => void } {
  let layer: ImageryLayer | null = null;
  let wanted = false;
  const applySeason = (): void => {
    if (viewer.isDestroyed()) return;
    if (layer) viewer.imageryLayers.remove(layer, true);
    layer = null;
    if (!wanted) { viewer.scene.requestRender(); return; }
    const m = seasonMonth();
    if (m >= 6 && m <= 8) { viewer.scene.requestRender(); return; } // 여름: 사진 그대로
    layer = ImageryLayer.fromProviderAsync(channel(21, 60).then((side) => new UrlTemplateImageryProvider({ url: `${side}/twin/forest/{z}/{x}/{y}.png?m=${m}&v=2`, maximumLevel: 15, rectangle: Rectangle.fromDegrees(124, 33, 132, 39) })), {});
    viewer.imageryLayers.add(layer);
    viewer.scene.requestRender();
  };
  window.addEventListener('gcs-season', applySeason);

  const labels = viewer.scene.primitives.add(new LabelCollection({ scene: viewer.scene })) as LabelCollection;
  let at: { lon: number; lat: number } | null = null;
  let busy = false;
  const metres = (a: { lon: number; lat: number }, lon: number, lat: number): number =>
    Math.hypot((a.lon - lon) * 111_320 * Math.cos(CesiumMath.toRadians(lat)), (a.lat - lat) * 110_540);

  const refresh = (): void => {
    if (busy || viewer.isDestroyed()) return;
    const camH = viewer.camera.positionCartographic.height;
    if (camH > 6000) { if (labels.length) { labels.removeAll(); at = null; } return; }
    const canvas = viewer.scene.canvas;
    const hit = viewer.camera.pickEllipsoid(new Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2));
    const c = hit ? viewer.scene.globe.ellipsoid.cartesianToCartographic(hit) : viewer.camera.positionCartographic;
    if (!c) return;
    const lon = CesiumMath.toDegrees(c.longitude), lat = CesiumMath.toDegrees(c.latitude);
    if (at && metres(at, lon, lat) < 600) return;
    busy = true;
    fetch(`/twin/forest-stands?lon=${lon.toFixed(5)}&lat=${lat.toFixed(5)}&r=1800`)
      .then((r) => (r.ok ? (r.json() as Promise<{ stands: StandLabel[] }>) : Promise.reject(new Error(`응답 ${r.status}`))))
      .then(async ({ stands }) => {
        if (viewer.isDestroyed()) return;
        at = { lon, lat };
        // 넓은 숲부터 놓고, 가까이 겹치는 것은 뺀다 (높이가 다르면 더 촘촘히 둔다)
        const placed: StandLabel[] = [];
        for (const s of stands) {
          if (placed.length >= 40) break;
          if (placed.some((p) => metres({ lon: p.at[0], lat: p.at[1] }, s.at[0], s.at[1]) < (p.h === s.h ? 500 : 220))) continue;
          placed.push(s);
        }
        // 땅 높이는 한 번만 재어 그 높이에 둔다. '땅에 붙이기'로 두면 바닥 조각이 올 때마다 글자 하나하나의 높이를 다시 재서, 지도를 끄는 동안 장면이 느려졌다
        const ground = await sampleTerrainHeights(viewer.terrainProvider, placed.map((s) => Cartographic.fromDegrees(s.at[0], s.at[1]))).catch(() => null);
        if (viewer.isDestroyed()) return;
        labels.removeAll();
        for (const [i, s] of placed.entries()) {
          const h = ground?.[i] ?? null;
          labels.add({
            position: Cartesian3.fromDegrees(s.at[0], s.at[1], h ?? 0),
            heightReference: h === null ? HeightReference.CLAMP_TO_GROUND : HeightReference.NONE,
            text: `${KIND[s.kind]} ${Math.round(s.h)} m`,
            font: `700 26px ${FONT}`,
            scale: 0.5,
            fillColor: Color.fromCssColorString('#c9f7b8'),
            outlineColor: Color.fromCssColorString('#0e1a10'),
            outlineWidth: 4,
            style: LabelStyle.FILL_AND_OUTLINE,
            horizontalOrigin: HorizontalOrigin.CENTER,
            verticalOrigin: VerticalOrigin.BOTTOM,
            distanceDisplayCondition: new DistanceDisplayCondition(0, s.areaM2 > 40_000 ? 3500 : 1800),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          });
        }
        viewer.scene.requestRender();
      })
      .catch((err: unknown) => console.warn('임상도(나무 높이 이름표)를 받지 못했습니다:', err))
      .finally(() => { busy = false; });
  };
  window.setTimeout(refresh, 3500);
  const timer = window.setInterval(() => {
    if (viewer.isDestroyed()) window.clearInterval(timer);
    else refresh();
  }, 4000);
  return { setVisible: (on) => { if (on !== wanted) { wanted = on; applySeason(); } } };
}
