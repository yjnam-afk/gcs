/**
 * 외벽 사진이 없는 건물(국토부 자료에 흰 덩어리 모형만 있는 곳: 읍·면 지역 대부분)에 항공사진을 입힌다.
 * 지어낸 색이 아니다: 그 건물 자리의 국토지리정보원 정사사진 화소를 위에서 그대로 내려 입힌다.
 * 지붕은 실제 지붕 사진이 되고, 벽은 사진에 찍힌 건물 가장자리 색이 된다 (벽 사진 자료는 없다).
 * 보는 곳 둘레 약 2 km 를 한 장으로 모아 건물 셰이더에 넘긴다.
 */
import { Cartesian2, Cartesian3, Math as CesiumMath, TextureUniform, Transforms, Matrix4, type CustomShader, type Viewer } from 'cesium';

const N = 8; // 8×8 조각
const TILE_PX = 256;

export function attachRoofPhoto(viewer: Viewer, shaders: CustomShader[]): void {
  let photo: { tex: () => TextureUniform; sizeM: number } | null = null;
  const fed = new WeakSet<CustomShader>();
  let centre: { x: number; y: number; z: number } | null = null;
  let busy = false;
  let world: { origin: Cartesian3; east: Cartesian3; north: Cartesian3 } | null = null;
  /** 장면마다 새로 만들지 않고 돌려 쓴다 */
  const eye = { origin: new Cartesian3(), east: new Cartesian3(), north: new Cartesian3() };
  // 눈 기준 좌표로 넘긴다: 지구 중심 기준 좌표는 셰이더의 32비트 실수로 0.5 m 씩 끊겨 줄무늬가 생긴다
  viewer.scene.preRender.addEventListener(() => {
    if (!world) return;
    const view = viewer.camera.viewMatrix;
    Matrix4.multiplyByPoint(view, world.origin, eye.origin);
    Matrix4.multiplyByPointAsVector(view, world.east, eye.east);
    Matrix4.multiplyByPointAsVector(view, world.north, eye.north);
    for (const shader of shaders) {
      // 나중에 붙은 셰이더(빈 자리 채움 건물)에도 지금 사진을 넘긴다
      if (photo && !fed.has(shader)) { fed.add(shader); shader.setUniform('u_photo', photo.tex()); shader.setUniform('u_photoSize', photo.sizeM); }
      shader.setUniform('u_photoOrigin', eye.origin);
      shader.setUniform('u_photoEast', eye.east);
      shader.setUniform('u_photoNorth', eye.north);
    }
  });

  const refresh = async (): Promise<void> => {
    if (busy || viewer.isDestroyed()) return;
    const cam = viewer.camera.positionCartographic;
    if (cam.height > 80_000) return;
    // 높이 올라갈수록 넓게(거칠게) 모은다: 약 2 km · 8 km · 31 km
    const Z = cam.height < 2500 ? 17 : cam.height < 9000 ? 15 : 13;
    const hit = viewer.camera.pickEllipsoid(new Cartesian2(viewer.canvas.clientWidth / 2, viewer.canvas.clientHeight / 2));
    const at = hit ? viewer.scene.globe.ellipsoid.cartesianToCartographic(hit) : cam;
    const n = 2 ** Z;
    const fx = ((CesiumMath.toDegrees(at.longitude) + 180) / 360) * n;
    const fy = ((1 - Math.log(Math.tan(at.latitude) + 1 / Math.cos(at.latitude)) / Math.PI) / 2) * n;
    // 가운데에서 조각 2개 이상 벗어났을 때만 다시 모은다
    if (centre && centre.z === Z && Math.abs(fx - centre.x) < 2 && Math.abs(fy - centre.y) < 2) return;
    busy = true;
    try {
      const x0 = Math.round(fx) - N / 2;
      const y0 = Math.round(fy) - N / 2;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = N * TILE_PX;
      const g = canvas.getContext('2d', { willReadFrequently: true });
      if (!g) return;
      const jobs: Promise<void>[] = [];
      for (let dx = 0; dx < N; dx += 1) {
        for (let dy = 0; dy < N; dy += 1) {
          jobs.push(new Promise((done) => {
            const img = new Image();
            img.onload = () => { g.drawImage(img, dx * TILE_PX, dy * TILE_PX, TILE_PX, TILE_PX); done(); };
            img.onerror = () => done();
            img.src = `/twin/ground/${Z}/${x0 + dx}/${y0 + dy}.png?v=2`;
          }));
        }
      }
      await Promise.all(jobs);
      if (viewer.isDestroyed()) return;
      const lon = ((x0 + N / 2) / n) * 360 - 180;
      const lat = CesiumMath.toDegrees(Math.atan(Math.sinh(Math.PI * (1 - (2 * (y0 + N / 2)) / n))));
      const origin = Cartesian3.fromDegrees(lon, lat, 0);
      const frame = Transforms.eastNorthUpToFixedFrame(origin);
      const east = Matrix4.multiplyByPointAsVector(frame, Cartesian3.UNIT_X, new Cartesian3());
      const north = Matrix4.multiplyByPointAsVector(frame, Cartesian3.UNIT_Y, new Cartesian3());
      const sizeM = (N * 40075016.686 * Math.cos(CesiumMath.toRadians(lat))) / n;
      const data = g.getImageData(0, 0, canvas.width, canvas.height);
      const bytes = new Uint8Array(data.data.buffer);
      const w = canvas.width;
      const hgt = canvas.height;
      photo = { tex: () => new TextureUniform({ typedArray: bytes, width: w, height: hgt }), sizeM };
      for (const shader of shaders) { fed.add(shader); shader.setUniform('u_photo', photo.tex()); shader.setUniform('u_photoSize', sizeM); }
      world = { origin, east, north };
      centre = { x: x0 + N / 2, y: y0 + N / 2, z: Z };
      viewer.scene.requestRender();
    } finally {
      busy = false;
    }
  };
  // 기체를 따라가는 동안에는 '움직임 끝' 신호가 오지 않는다: 2초마다 본다 (자리가 그대로면 아무 일도 하지 않는다)
  const timer = window.setInterval(() => { if (viewer.isDestroyed()) window.clearInterval(timer); else void refresh(); }, 2000);
}
