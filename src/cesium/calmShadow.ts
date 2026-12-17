/**
 * 그림자 그림을 초당 5번만 다시 그린다.
 * 엔진은 장면마다 건물과 기체를 해 쪽에서 한 번 더 그린다 (장면 하나의 4분의 1). 해와 건물은 움직이지 않으므로
 * 그 사이에는 지난번 그림을 그대로 쓰고, 지금 시점에서 그 그림을 읽는 자리만 맞춘다.
 */
import { Cartesian3, Math as CesiumMath, Matrix4, type Camera, type ShadowMap } from 'cesium';

const EVERY_MS = 200;
/** 시점이 이만큼 돌거나 옮겨 가면 기다리지 않고 다시 그린다 */
const TURN = Math.cos(CesiumMath.toRadians(5));
const MOVE_M = 25;

interface Inner {
  update: (frameState: { camera: Camera }) => void;
  outOfView: boolean;
  dirty: boolean;
  _passes: unknown[];
  _lightDirectionEC: Cartesian3;
  _shadowMapCamera: { directionWC: Cartesian3; getViewProjection: () => Matrix4 };
  _shadowMapMatrix: Matrix4;
}

export function calmShadow(map: ShadowMap): void {
  const inner = map as unknown as Inner;
  const full = inner.update.bind(map);
  let drawnAt = Number.NEGATIVE_INFINITY;
  let reuse = false;
  const position = new Cartesian3();
  const direction = new Cartesian3();
  const none: unknown[] = [];
  // 다시 그리지 않는 장면에는 그릴 목록을 비워 보인다 (지우지도 그리지도 않는다)
  Object.defineProperty(map, 'passes', { get: () => (reuse ? none : inner._passes) });
  inner.update = (frameState) => {
    const camera = frameState.camera;
    const now = performance.now();
    reuse = !inner.dirty && !inner.outOfView && now - drawnAt < EVERY_MS
      && Cartesian3.dot(direction, camera.directionWC) > TURN && Cartesian3.distance(position, camera.positionWC) < MOVE_M;
    if (!reuse) {
      full(frameState);
      drawnAt = now;
      Cartesian3.clone(camera.positionWC, position);
      Cartesian3.clone(camera.directionWC, direction);
      return;
    }
    const light = inner._lightDirectionEC;
    Matrix4.multiplyByPointAsVector(camera.viewMatrix, inner._shadowMapCamera.directionWC, light);
    Cartesian3.negate(Cartesian3.normalize(light, light), light);
    Matrix4.multiply(inner._shadowMapCamera.getViewProjection(), camera.inverseViewMatrix, inner._shadowMapMatrix);
  };
}
