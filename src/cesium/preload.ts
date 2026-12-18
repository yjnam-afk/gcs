/**
 * 앞길의 건물을 미리 받는다: 드론이 도착한 뒤에 건물이 나타나면 그 화면으로는 판단할 수 없다.
 * 엔진에는 "날아가는 카메라의 도착 지점 조각을 미리 받는" 기능이 있다. 그 도착 지점 자리에
 * 기체가 곧 있을 곳에서 볼 화면을 차례로 넣어, 지금 화면을 그리는 틈에 앞길의 조각을 받아 둔다.
 */
import { Cartesian3, Cartesian4, Cesium3DTileset, CullingVolume, Ellipsoid, type Camera, type Viewer } from 'cesium';
import { handsOn } from './hands';

/**
 * position: 그때 카메라가 있을 곳 (얼마나 곱게 받을지를 정한다)
 * center · radiusM: 기체가 있을 곳과 둘레. 보는 방향과 상관없이 이 둘레를 다 받는다 —
 * 앞쪽 화면만 받아 두면 기체가 방향을 바꾸는 순간 옆과 뒤의 건물이 비어 있다
 */
export interface View { position: Cartesian3; direction: Cartesian3; up: Cartesian3; center: Cartesian3; radiusM: number }

/** 한 점의 둘레 (위아래로는 막지 않은 네모 기둥) */
function around(center: Cartesian3, radiusM: number): CullingVolume {
  const up = Ellipsoid.WGS84.geodeticSurfaceNormal(center, new Cartesian3());
  const east = Cartesian3.normalize(Cartesian3.cross(Cartesian3.UNIT_Z, up, new Cartesian3()), new Cartesian3());
  const north = Cartesian3.cross(up, east, new Cartesian3());
  const wall = (dir: Cartesian3, sign: number): Cartesian4 =>
    new Cartesian4(-sign * dir.x, -sign * dir.y, -sign * dir.z, sign * Cartesian3.dot(dir, center) + radiusM);
  return new CullingVolume([wall(east, 1), wall(east, -1), wall(north, 1), wall(north, -1)]);
}

interface Internals {
  preloadFlightCamera: Camera;
  preloadFlightCullingVolume: CullingVolume;
}
interface PassStats { numberOfPendingRequests: number; numberOfTilesProcessing: number; numberOfAttemptedRequests?: number }

/** 엔진 내부의 순번 (Cesium3DTilePass.PRELOAD_FLIGHT). 밖으로 내놓지 않는 값이라 적어 둔다 */
const PRELOAD_FLIGHT = 4;
/** 한 화면을 이만큼 기다려도 다 안 오면 다음 화면으로 넘어간다 */
const GIVE_UP_MS = 20_000;
/** 앞길을 다 받은 뒤 다시 살피기까지 쉬는 시간. 볼 화면이 그대로면 더 오래 쉰다 (가만히 있는데 그래픽 카드를 돌리지 않는다) */
const REST_MS = 2500;
const REST_STILL_MS = 30_000;
/**
 * 건물이 쓰는 메모리가 한도의 이만큼을 넘으면 지금 있는 곳과 바로 앞만 받는다.
 * 넘치게 받으면 미리 받은 것을 버리고 다시 받기를 되풀이한다 (재 보니 이동 한 번에 800조각을 다시 받아, 가까운 건물이 절반 넘는 시간 동안 비었다)
 */
const FULL_RATIO = 0.85;
const NEAREST = 2;
/**
 * 펼치고 있는 조각이 이보다 많으면 앞길 요청을 잠깐 멈춘다.
 * 엔진은 장면마다 펼치는 중인 조각을 모두 훑는다: 둘레 200여 개를 한꺼번에 받으면 지도가 열린 직후 몇 초 동안 초당 5장면으로 떨어졌다.
 * 기체가 날고 있으면 앞길이 먼저이므로 더 받는다
 */
const OPENING_MAX = 16;
const OPENING_MAX_FLYING = 48;
/** 지도가 막 열렸을 때는 조작이 먼저다: 나는 기체가 없으면 이만큼 있다가 둘레를 받기 시작한다 */
const SETTLE_MS = 4000;
/** 앞길을 훑는 간격. 장면마다 훑으면 장면 하나에 5~11 ms 가 더 든다 (건물을 그리는 것만큼) */
const PASS_MS = 120;
/** 손을 떼고 있을 때의 간격: 요청은 훑을 때만 나가므로(한 번에 6개), 120 ms 마다 훑으면 초당 30조각밖에 못 받는다. 쉬는 동안에는 장면이 조금 무거워져도 된다 */
const PASS_IDLE_MS = 30;
const ROOMY_BYTES = 1200 * 1024 * 1024;

/** nextViews: 앞으로 볼 화면들 (가까운 것부터). 빈 목록이면 쉰다. onPending: 앞길에 아직 못 받은 건물이 있는지 */
export function preloadAhead(viewer: Viewer, nextViews: () => View[], onPending?: (pending: boolean) => void): void {
  const scene = viewer.scene;
  const inner = scene as unknown as Internals;
  const camera = viewer.camera as unknown as { canPreloadFlight: () => boolean; _currentFlight?: unknown };
  const engineOwn = camera.canPreloadFlight.bind(viewer.camera);
  let views: View[] = [];
  let index = 0;
  let since = 0;
  let frames = 0;
  /** 기다리는 것이 없는 채로 이어진 훑기 횟수 */
  let quiet = 0;
  let active = false;
  let passAt = 0;
  let wake = 0;
  /** 다음에 훑을 때 장면이 한 번 돌게 한다 (그사이 화면을 쉬지 않고 그리게 하지 않는다) */
  const again = (): void => {
    if (wake) return;
    wake = window.setTimeout(() => { wake = 0; if (!viewer.isDestroyed()) scene.requestRender(); }, handsOn() ? PASS_MS : PASS_IDLE_MS);
  };
  /** 앞길을 다 받았으면 이때까지 쉰다 (보이지 않는 화면을 훑는 일도 장면마다 10 ms 가 든다) */
  let restUntil = 0;
  let missed = false;
  /** 이번에 훑기 시작한 화면과, 그 뒤로 그대로인 채 끝까지 훑은 횟수 */
  let sweptFrom: View | null = null;
  let stillSweeps = 0;
  camera.canPreloadFlight = () => active || engineOwn();

  /** 이 장면의 건물 묶음들 (장면마다 한 번만 훑는다) */
  const city: Cesium3DTileset[] = [];
  const findCities = (): void => {
    city.length = 0;
    for (let i = 0; i < scene.primitives.length; i += 1) {
      const p = scene.primitives.get(i) as unknown;
      if (p instanceof Cesium3DTileset && p.show) city.push(p);
    }
  };
  const aim = (v: View): void => {
    const c = inner.preloadFlightCamera;
    c.frustum = viewer.camera.frustum.clone();
    Cartesian3.clone(v.position, c.position);
    Cartesian3.clone(v.direction, c.direction);
    Cartesian3.clone(v.up, c.up);
    Cartesian3.cross(v.direction, v.up, c.right);
    // 메모리가 작은 장비는 둘레를 좁힌다 (넓게 받으면 버리고 다시 받기가 되살아난다)
    const roomy = city.every((t) => t.cacheBytes >= ROOMY_BYTES || t.totalMemoryUsageInBytes < t.cacheBytes * 0.1);
    inner.preloadFlightCullingVolume = around(v.center, v.radiusM * (roomy ? 1 : 0.6));
  };

  let lastAsk = 0;
  let openedAt = Number.POSITIVE_INFINITY;
  if (document.body.dataset.mapReady === '1') openedAt = performance.now();
  else window.addEventListener('gcs-map-ready', () => { openedAt = performance.now(); }, { once: true });
  scene.preUpdate.addEventListener(() => {
    const now = performance.now();
    findCities();
    if (now - lastAsk > 700) {
      lastAsk = now;
      views = engineOwn() ? [] : nextViews();
      // 볼 자리가 옮겨 갔으면 먼 화면을 마저 받지 말고 새 자리부터 받는다
      const at = views[0];
      if (at && (!sweptFrom || Cartesian3.distance(sweptFrom.position, at.position) > at.radiusM * 0.2 || Cartesian3.dot(sweptFrom.direction, at.direction) < 0.97)) {
        sweptFrom = at;
        index = 0; since = now; frames = 0; restUntil = 0; missed = false; stillSweeps = 0;
      }
      if (city.some((t) => t.totalMemoryUsageInBytes > t.cacheBytes * FULL_RATIO)) views = views.slice(0, NEAREST);
      if (index >= views.length) { index = 0; since = now; frames = 0; }
    }
    const opening = city.reduce((n, t) => {
      const st = (t as unknown as { _statistics?: PassStats })._statistics;
      return n + (st ? st.numberOfPendingRequests + st.numberOfTilesProcessing : 0);
    }, 0);
    const flying = document.body.dataset.flying === '1';
    const most = flying || handsOn() ? OPENING_MAX_FLYING : now - openedAt < SETTLE_MS || openedAt === Number.POSITIVE_INFINITY ? -1 : OPENING_MAX;
    active = views.length > 0 && now >= restUntil && !engineOwn() && opening <= most && now - passAt >= (handsOn() ? PASS_MS * 2 : flying ? PASS_MS : PASS_IDLE_MS);
    if (active) { passAt = now; aim(views[index]); }
  });
  scene.postRender.addEventListener(() => {
    if (!active) {
      if (!views.length) onPending?.(false);
      else if (performance.now() >= restUntil) again(); // 펼치던 것이 끝나기를 기다리는 중: 이어서 받으려면 장면이 돌아야 한다
      return;
    }
    frames += 1;
    let waiting = 0;
    for (const t of city) {
      // 엔진은 장면마다 '지금 화면에 없는 조각'의 요청을 취소한다. 앞길은 장면마다 훑지 않으므로, 그대로 두면
      // 청하자마자 다음 장면에서 취소돼 거의 아무것도 미리 받지 못했다 (먼 회선일수록 더) → 나간 요청을 취소 명단에서 뺀다
      const flight = (t as unknown as { _requestedTilesInFlight?: unknown[] })._requestedTilesInFlight;
      if (flight) flight.length = 0;
      const st = (t as unknown as { _statisticsPerPass?: PassStats[] })._statisticsPerPass?.[PRELOAD_FLIGHT];
      // 청하려다 밀린 것(한 번에 보낼 수 있는 수를 넘어 다음 장면으로 미뤄진 요청)도 아직 못 받은 것이다.
      // 전에는 이것을 세지 않아 '다 받았다'고 보고 다음 화면으로 넘어갔다: 둘레 1,200조각을 받아 두고도 100 m 만 옮기면 100조각을 새로 청했다
      if (st) waiting += st.numberOfPendingRequests + st.numberOfTilesProcessing + (st.numberOfAttemptedRequests ?? 0);
    }
    const now = performance.now();
    (window as unknown as { __preload?: unknown }).__preload = { index, views: views.length, waiting, frames, sinceMs: Math.round(now - since), stillSweeps, missed };
    // 한 번 조용했다고 다 받은 것이 아니다: 건물 조각은 '목록 → 그 안의 조각' 순으로 이어 받는데, 목록을 막 받은 장면에는 기다리는 것이 0 이다
    // (그 안의 조각은 다음에 훑을 때 청한다). 전에는 거기서 다음 화면으로 넘어가 둘레를 받다 말았다 → 네 번 이어서 조용해야 다 받은 것으로 본다
    quiet = waiting === 0 ? quiet + 1 : 0;
    if ((quiet >= 4 && frames >= 4) || now - since > GIVE_UP_MS) {
      quiet = 0;
      if (waiting > 0) missed = true;
      if (index === 0) onPending?.(waiting > 0);
      index += 1;
      if (index >= views.length) {
        index = 0;
        stillSweeps += 1;
        if (!missed) restUntil = now + (stillSweeps > 1 ? REST_STILL_MS : REST_MS);
        missed = false;
      }
      since = now;
      frames = 0;
    } else again();
  });
}
