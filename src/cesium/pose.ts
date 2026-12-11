/** 순수 변환(coords/attitude.ts)의 결과를 Cesium 타입으로 옮기는 얇은 층 */
import { Cartesian3, Matrix3, Matrix4, Quaternion, Transforms, type Camera } from 'cesium';
import { cameraAxesEnu, nedAttitudeToEnuAxes, type Vec3 } from '../coords/attitude';
import type { Pose } from '../core/interp';

const enuFrame = new Matrix4();
const scratchVec = new Cartesian3();

function enuToWorld(frame: Matrix4, v: Vec3, result: Cartesian3): Cartesian3 {
  Cartesian3.fromElements(v[0], v[1], v[2], scratchVec);
  return Matrix4.multiplyByPointAsVector(frame, scratchVec, result);
}

export function posePosition(pose: Pose, result = new Cartesian3()): Cartesian3 {
  return Cartesian3.fromDegrees(pose.lonDeg, pose.latDeg, pose.altMslM, undefined, result);
}

/**
 * 기체 모델의 자세.
 * Cesium 은 glTF 모델의 앞을 +X, 위를 +Z 로 놓으므로 (왼쪽이 +Y) 열을 [앞, 왼쪽, 위] 로 채운다.
 */
export function poseOrientation(pose: Pose, result = new Quaternion()): Quaternion {
  const position = posePosition(pose, new Cartesian3());
  Transforms.eastNorthUpToFixedFrame(position, undefined, enuFrame);
  const axes = nedAttitudeToEnuAxes(pose);
  const forward = enuToWorld(enuFrame, axes.forward, new Cartesian3());
  const left = enuToWorld(enuFrame, [-axes.right[0], -axes.right[1], -axes.right[2]], new Cartesian3());
  const up = enuToWorld(enuFrame, axes.up, new Cartesian3());
  const m = new Matrix3(forward.x, left.x, up.x, forward.y, left.y, up.y, forward.z, left.z, up.z);
  return Quaternion.fromRotationMatrix(m, result);
}

/** 1인칭 합성 시야: 카메라를 기체 위치·자세에 붙인다 */
export function applyPoseToCamera(camera: Camera, pose: Pose, tiltDeg = 0): void {
  const position = posePosition(pose, new Cartesian3());
  Transforms.eastNorthUpToFixedFrame(position, undefined, enuFrame);
  const axes = cameraAxesEnu(pose, tiltDeg);
  camera.setView({
    destination: position,
    orientation: {
      direction: enuToWorld(enuFrame, axes.direction, new Cartesian3()),
      up: enuToWorld(enuFrame, axes.up, new Cartesian3()),
    },
  });
}
