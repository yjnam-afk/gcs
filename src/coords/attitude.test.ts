import { describe, expect, it } from 'vitest';
import { Cartesian3, HeadingPitchRoll, Matrix3, Quaternion, Math as CesiumMath } from 'cesium';
import {
  cameraAxesEnu,
  lerpAngleDeg,
  nedAttitudeToCesiumHpr,
  nedAttitudeToEnuAxes,
  wrap180,
  wrap360,
  type Vec3,
} from './attitude';

const S = Math.sin, C = Math.cos, D = Math.PI / 180;

function expectVec(actual: Vec3, expected: Vec3) {
  for (let i = 0; i < 3; i++) expect(actual[i]).toBeCloseTo(expected[i], 9);
}

describe('nedAttitudeToEnuAxes', () => {
  it('수평 비행, 기수 북: 앞 = 북, 오른쪽 = 동, 위 = 위', () => {
    const a = nedAttitudeToEnuAxes({ rollDeg: 0, pitchDeg: 0, yawDeg: 0 });
    expectVec(a.forward, [0, 1, 0]);
    expectVec(a.right, [1, 0, 0]);
    expectVec(a.up, [0, 0, 1]);
  });

  it('기수 동(yaw 90): 앞 = 동, 오른쪽 = 남', () => {
    const a = nedAttitudeToEnuAxes({ rollDeg: 0, pitchDeg: 0, yawDeg: 90 });
    expectVec(a.forward, [1, 0, 0]);
    expectVec(a.right, [0, -1, 0]);
    expectVec(a.up, [0, 0, 1]);
  });

  it('피치 +10°: 기수가 수평선 위로 10° 올라간다', () => {
    const a = nedAttitudeToEnuAxes({ rollDeg: 0, pitchDeg: 10, yawDeg: 0 });
    expectVec(a.forward, [0, C(10 * D), S(10 * D)]);
    expectVec(a.up, [0, -S(10 * D), C(10 * D)]);
    expectVec(a.right, [1, 0, 0]);
  });

  it('롤 +30°: 오른쪽 날개가 내려가고 위 벡터가 오른쪽(동)으로 기운다', () => {
    const a = nedAttitudeToEnuAxes({ rollDeg: 30, pitchDeg: 0, yawDeg: 0 });
    expectVec(a.forward, [0, 1, 0]);
    expectVec(a.right, [C(30 * D), 0, -S(30 * D)]);
    expectVec(a.up, [S(30 * D), 0, C(30 * D)]);
  });

  it('임의 자세에서도 세 축이 직교하고 오른손 좌표계(forward × up = -right... right × forward = up)를 이룬다', () => {
    const a = nedAttitudeToEnuAxes({ rollDeg: 25, pitchDeg: -12, yawDeg: 217 });
    const dot = (u: Vec3, v: Vec3) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
    const cross = (u: Vec3, v: Vec3): Vec3 => [
      u[1] * v[2] - u[2] * v[1],
      u[2] * v[0] - u[0] * v[2],
      u[0] * v[1] - u[1] * v[0],
    ];
    expect(dot(a.forward, a.right)).toBeCloseTo(0, 9);
    expect(dot(a.forward, a.up)).toBeCloseTo(0, 9);
    expect(dot(a.right, a.up)).toBeCloseTo(0, 9);
    expectVec(cross(a.right, a.forward), a.up);
  });
});

describe('Cesium 카메라 방향과 일치', () => {
  /**
   * Cesium Camera.setView 가 HeadingPitchRoll 을 direction/up 으로 바꾸는 방식
   * (heading 에서 90°를 뺀 뒤 ENU에서 x열 = direction, z열 = up)을 그대로 재현해
   * 우리 변환과 같은 벡터가 나오는지 확인한다.
   */
  function cesiumCameraAxes(hpr: { heading: number; pitch: number; roll: number }) {
    const q = Quaternion.fromHeadingPitchRoll(
      new HeadingPitchRoll(hpr.heading - CesiumMath.PI_OVER_TWO, hpr.pitch, hpr.roll),
    );
    const m = Matrix3.fromQuaternion(q);
    const d = Matrix3.getColumn(m, 0, new Cartesian3());
    const u = Matrix3.getColumn(m, 2, new Cartesian3());
    return { direction: [d.x, d.y, d.z] as Vec3, up: [u.x, u.y, u.z] as Vec3 };
  }

  const cases = [
    { name: '수평·북', rollDeg: 0, pitchDeg: 0, yawDeg: 0 },
    { name: '수평·동', rollDeg: 0, pitchDeg: 0, yawDeg: 90 },
    { name: '피치 +10°', rollDeg: 0, pitchDeg: 10, yawDeg: 0 },
    { name: '롤 +30°', rollDeg: 30, pitchDeg: 0, yawDeg: 0 },
    { name: '복합', rollDeg: -20, pitchDeg: 7, yawDeg: 305 },
  ];

  for (const c of cases) {
    it(`${c.name}: direction/up 이 Cesium HPR 결과와 같다`, () => {
      const ours = cameraAxesEnu(c);
      const theirs = cesiumCameraAxes(nedAttitudeToCesiumHpr(c));
      expectVec(ours.direction, theirs.direction);
      expectVec(ours.up, theirs.up);
    });
  }

  it('카메라 틸트 -90°: 바로 아래를 보고 화면 위쪽이 기수 방향', () => {
    const cam = cameraAxesEnu({ rollDeg: 0, pitchDeg: 0, yawDeg: 0 }, -90);
    expectVec(cam.direction, [0, 0, -1]);
    expectVec(cam.up, [0, 1, 0]);
  });
});

describe('각도 유틸', () => {
  it('wrap360 / wrap180', () => {
    expect(wrap360(-10)).toBeCloseTo(350);
    expect(wrap360(725)).toBeCloseTo(5);
    expect(wrap180(190)).toBeCloseTo(-170);
    expect(wrap180(-190)).toBeCloseTo(170);
  });

  it('lerpAngleDeg 는 359° → 1° 를 짧은 쪽으로 보간한다', () => {
    expect(wrap360(lerpAngleDeg(359, 1, 0.5))).toBeCloseTo(0);
    expect(lerpAngleDeg(10, 20, 0.5)).toBeCloseTo(15);
  });
});
