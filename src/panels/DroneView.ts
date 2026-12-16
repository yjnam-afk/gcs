/**
 * 기체 시점(1인칭) 합성 시야: 실제 카메라 영상이 아니라, 기체의 위치·자세로 그린 지형 화면이다.
 * 그 위에 수평선·피치 눈금·방위·속도·고도 HUD 를 겹친다.
 */
import { Cartesian3, Math as CesiumMath, PerspectiveFrustum } from 'cesium';
import { CATEGORY_COLOR, classifyDetection, summarizeDetections } from '../core/detectionClasses';
import { wrap360 } from '../coords/attitude';
import { voltText } from '../core/battery';
import { displayPose } from '../core/interp';
import { vehicleName } from '../core/store';
import { applyPoseToCamera } from '../cesium/pose';
import { createViewer } from '../cesium/setup';
import { h, type Panel, type PanelContext, setText } from './Panel';

const TWIN_URL = (import.meta.env?.VITE_TWIN_STREAM_URL ?? 'http://localhost:5174').replace(/\/$/, '');
const FOV_DEG = 80;
/** 지상에 있을 때 시점이 땅에 묻히지 않도록 올리는 높이 */
const EYE_HEIGHT_M = 0.6;

/** 합성 화면의 눈높이가 지면보다 최소 이만큼은 위에 있게 한다 */
const MIN_EYE_ABOVE_GROUND_M = 1.2;

export function createDroneView(ctx: PanelContext): Panel {
  const el = h('div', 'panel drone-view');
  const host = h('div', 'cesium-host');
  const hud = h('canvas', 'hud');
  const badge = h('div', 'view-badge', '합성');
  badge.title = '합성 · 트윈 = 실제 영상이 아닌 그린 화면, LIVE = 기체 영상';
  const empty = h('div', 'view-empty', '기체 연결 대기 중');
  // ----- 디지털 트윈(Unity) 이 그린 기체 시점: 받을 수 있으면 합성 지형 대신 이 화면을 깐다. 못 받으면 원래 합성 화면 그대로 -----
  const twin = h('img', 'twin-fpv') as HTMLImageElement;
  twin.alt = '';
  twin.draggable = false;
  el.append(host, twin, hud, badge, empty);
  // ----- 정찰 카메라 각도 (합성 화면): 전방 / 45° 아래 / 바로 아래. 기체가 기울어도 수평을 유지하는 짐벌처럼 그린다 -----
  // 실제 카메라 영상이 아니다. 실제 영상은 영상 서버(GCS_VIDEO_WHEP_URL)가 연결돼야 나온다
  let gimbalDeg = 0;
  const gimbalBar = h('div', 'gimbal-bar');
  const gimbalButtons = ([[0, '전방'], [45, '45°'], [90, '아래']] as const).map(([deg, label]) => {
    const b = h('button', 'gimbal-btn', label);
    b.title = deg === 0 ? '기체가 보는 앞쪽' : `카메라를 ${deg}° 아래로 (합성 화면)`;
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      gimbalDeg = deg;
      for (const other of gimbalButtons) other.classList.toggle('active', other === b);
      el.classList.toggle('gimbal-down', deg !== 0);
      setCesium(deg !== 0 || !el.classList.contains('twin'));
    });
    return b;
  });
  gimbalButtons[0].classList.add('active');
  gimbalBar.append(...gimbalButtons);
  el.append(gimbalBar);
  let twinSys = -1;
  let twinRetry: number | undefined;
  const connectTwin = (): void => {
    window.clearTimeout(twinRetry);
    twin.src = `${TWIN_URL}/fpv?sys=${Math.max(0, twinSys)}&t=${Date.now()}`;
  };
  twin.addEventListener('load', () => el.classList.add('twin'));
  twin.addEventListener('error', () => {
    el.classList.remove('twin');
    twinRetry = window.setTimeout(connectTwin, 5000);
  });
  window.setInterval(() => {
    const sys = ctx.store.selected?.info.sysId ?? 0;
    if (sys !== twinSys) { twinSys = sys; connectTwin(); }
  }, 500);

  // ----- 실제 영상(WebRTC)과 객체 탐지 겹쳐 그리기: 서버에 영상 주소가 설정돼 있을 때만 -----
  const video = h('video', 'live-video') as HTMLVideoElement;
  video.autoplay = true;
  video.muted = true;
  video.playsInline = true;
  const boxes = h('canvas', 'detect-layer') as HTMLCanvasElement;
  el.append(video, boxes);
  let live: 'off' | 'connecting' | 'on' | 'failed' = 'off';
  let peer: RTCPeerConnection | null = null;
  async function startVideo(): Promise<void> {
    if (live === 'connecting' || live === 'on') return;
    live = 'connecting';
    try {
      const pc = new RTCPeerConnection();
      peer = pc;
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.ontrack = (event) => { video.srcObject = event.streams[0] ?? new MediaStream([event.track]); };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') live = 'on';
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') { live = 'failed'; window.setTimeout(() => { live = 'off'; }, 5000); }
      };
      await pc.setLocalDescription(await pc.createOffer());
      const answer = await fetch('/link/video/whep', { method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: pc.localDescription?.sdp ?? '' });
      if (!answer.ok) throw new Error(await answer.text());
      await pc.setRemoteDescription({ type: 'answer', sdp: await answer.text() });
    } catch (err) {
      console.warn('실제 영상을 열지 못해 합성 시점을 씁니다:', err);
      peer?.close();
      peer = null;
      live = 'failed';
      window.setTimeout(() => { live = 'off'; }, 10_000); // 잠시 뒤 다시 시도
    }
  }
  function drawDetections(): void {
    const state = ctx.store.state;
    if (state.source?.video && live === 'off') void startVideo();
    const showing = live === 'on';
    el.classList.toggle('live', showing);
    const result = state.detections;
    const fresh = result && Date.now() - result.timeMs < 3000 && !result.stale;
    setText(badge, showing
      ? `LIVE${state.source?.detector ? (fresh ? ` · ${result.detections.length ? summarizeDetections(result.detections) : '탐지 0건'}` : ' · 탐지 결과 없음') : ''}`
      : el.classList.contains('twin') ? '트윈'
        : '합성');
    const w = boxes.clientWidth;
    const hgt = boxes.clientHeight;
    if (boxes.width !== w || boxes.height !== hgt) { boxes.width = w; boxes.height = hgt; }
    const g = boxes.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, w, hgt);
    if (!showing || !fresh || !video.videoWidth) return;
    // 영상은 비율을 지켜 창 안에 맞춰 그려지므로(양옆·위아래 여백) 상자도 같은 방식으로 옮긴다
    const scale = Math.min(w / video.videoWidth, hgt / video.videoHeight);
    const vw = video.videoWidth * scale;
    const vh = video.videoHeight * scale;
    const ox = (w - vw) / 2;
    const oy = (hgt - vh) / 2;
    g.lineWidth = 2;
    g.font = '600 12px "Segoe UI", "Malgun Gothic", sans-serif';
    for (const d of result.detections) {
      const [x1, y1, x2, y2] = d.box;
      const x = ox + x1 * vw;
      const y = oy + y1 * vh;
      const cls = classifyDetection(d.label);
      const color = CATEGORY_COLOR[cls.category];
      g.lineWidth = cls.category === 'military' ? 3 : 2;
      g.strokeStyle = color;
      g.strokeRect(x, y, (x2 - x1) * vw, (y2 - y1) * vh);
      const text = `${cls.name}${d.trackId === null ? '' : ` #${d.trackId}`} ${Math.round(d.confidence * 100)}%`;
      const tw = g.measureText(text).width + 8;
      g.fillStyle = 'rgba(4, 21, 28, 0.85)';
      g.fillRect(x, Math.max(0, y - 17), tw, 17);
      g.fillStyle = color;
      g.fillText(text, x + 4, Math.max(12, y - 4));
    }
  }
  window.setInterval(drawDetections, 100);

  const viewer = createViewer(host, { interactive: false });
  if (new URLSearchParams(window.location.search).get('debug') === '1') (window as unknown as { __gcsPip?: unknown }).__gcsPip = viewer;
  const frustum = viewer.camera.frustum as PerspectiveFrustum;
  frustum.fov = CesiumMath.toRadians(FOV_DEG);
  frustum.near = 0.3;
  let compact = false;

  // 디지털 트윈 화면(Unity)이 이 창을 덮고 있는 동안에는 밑에 깔린 합성 화면을 그리지 않는다.
  // 그리면 지도와 똑같은 셰이더·지도 조각을 한 벌 더 준비하느라 처음 수십 초 동안 화면 전체가 멈칫거린다.
  // 트윈이 안 붙으면(3초 기다려 봄) 합성 화면을 그린다.
  let cesiumOn = false;
  viewer.useDefaultRenderLoop = false;
  // 큰 지도가 다 뜬 뒤에 시작한다: 같이 시작하면 지도 조각과 그리기 준비를 서로 빼앗아 둘 다 늦게 뜬다
  let mapReady = false;
  let wanted = false;
  const startAfterMap = (): void => {
    if (mapReady) return;
    mapReady = true;
    if (wanted) setCesium(true);
  };
  // 지도가 열린 순간에 바로 켜면 이 창이 준비하는 3초 동안 큰 지도까지 초당 6장면으로 끊긴다 → 손이 쉬는 틈에 켠다 (늦어도 8초)
  window.addEventListener('gcs-map-ready', () => {
    const openedAt = performance.now();
    let touchedAt = openedAt;
    const touch = (): void => { touchedAt = performance.now(); };
    const events = ['pointerdown', 'pointermove', 'wheel', 'keydown'] as const;
    for (const ev of events) window.addEventListener(ev, touch, { passive: true });
    const timer = window.setInterval(() => {
      const now = performance.now();
      if (now - touchedAt < 1200 && now - openedAt < 8000) return;
      window.clearInterval(timer);
      for (const ev of events) window.removeEventListener(ev, touch);
      startAfterMap();
      window.dispatchEvent(new Event('gcs-pip-start'));
    }, 200);
  }, { once: true });
  window.setTimeout(startAfterMap, 30_000);
  const setCesium = (on: boolean): void => {
    wanted = on;
    if (on && !mapReady) return;
    if (on === cesiumOn || viewer.isDestroyed()) return;
    cesiumOn = on;
    viewer.useDefaultRenderLoop = on;
  };
  window.setTimeout(() => setCesium(!el.classList.contains('twin')), 3000);
  twin.addEventListener('load', () => setCesium(gimbalDeg !== 0));
  twin.addEventListener('error', () => setCesium(true));

  const step = (): void => {
    const entry = ctx.store.selected;
    const pose = entry ? displayPose(entry, performance.now()) : null;
    empty.classList.toggle('visible', !pose);
    if (!entry || !pose) return;
    applyPoseToCamera(viewer.camera, { ...pose, altMslM: pose.altMslM + EYE_HEIGHT_M });
    // 카메라를 아래로 내린 상태: 기체 방위는 따르고, 기울기는 짐벌이 잡아 준다고 본다
    if (gimbalDeg !== 0) viewer.camera.setView({ destination: viewer.camera.position.clone(), orientation: { heading: CesiumMath.toRadians(pose.yawDeg), pitch: CesiumMath.toRadians(-gimbalDeg), roll: 0 } });
    // 카메라가 땅속에 들어가지 않게 한다. 기체 높이를 지형에 맞추기 전(접속 직후 몇 초)이나
    // 이 창의 지형이 성기게 그려질 때, 땅 위에 있는 기체의 눈높이가 땅 밑이 되어 화면이 검게 나오던 문제
    const eye = viewer.camera.positionCartographic;
    const groundM = viewer.scene.globe.getHeight(eye);
    if (groundM !== undefined && eye.height < groundM + MIN_EYE_ABOVE_GROUND_M) {
      viewer.camera.position = Cartesian3.fromRadians(eye.longitude, eye.latitude, groundM + MIN_EYE_ABOVE_GROUND_M);
    }
    if (gimbalDeg === 0) drawHud(pose.rollDeg, pose.pitchDeg, pose.yawDeg);
    else g.clearRect(0, 0, hud.width, hud.height);
  };
  viewer.scene.preUpdate.addEventListener(step);
  // 합성 화면을 쉬는 동안에도 계기 표시(HUD)는 계속 그린다
  const idleLoop = (): void => {
    if (viewer.isDestroyed()) return;
    if (!cesiumOn) step();
    window.requestAnimationFrame(idleLoop);
  };
  window.requestAnimationFrame(idleLoop);

  const g = hud.getContext('2d') as CanvasRenderingContext2D;

  function drawHud(rollDeg: number, pitchDeg: number, yawDeg: number): void {
    const entry = ctx.store.selected;
    const f = entry?.frame;
    if (!entry || !f) return;
    const dpr = window.devicePixelRatio || 1;
    const w = hud.clientWidth;
    const hgt = hud.clientHeight;
    if (!w || !hgt) return;
    if (hud.width !== Math.round(w * dpr) || hud.height !== Math.round(hgt * dpr)) {
      hud.width = Math.round(w * dpr);
      hud.height = Math.round(hgt * dpr);
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, hgt);
    const cx = w / 2;
    const cy = hgt / 2;
    // 화면 세로 방향 초점 거리(px): 눈금이 3D 화면의 실제 각도와 겹치도록 Cesium 의 세로 화각을 쓴다
    const focal = hgt / 2 / Math.tan((frustum.fovy ?? CesiumMath.toRadians(FOV_DEG)) / 2);
    const scale = Math.max(0.6, Math.min(1.25, Math.min(w, hgt) / 620));
    const lost = entry.link === 'lost';
    const green = lost ? '#9aa4ad' : '#5dff8f';
    const font = (px: number, weight = 600): string => `${weight} ${Math.round(px * scale)}px "Segoe UI", "Malgun Gothic", sans-serif`;
    g.lineWidth = 2;
    g.strokeStyle = green;
    g.fillStyle = green;
    g.shadowColor = 'rgba(0,0,0,0.9)';
    g.shadowBlur = 3;

    if (compact) {
      // 작은 창에서는 수평선과 중심 표식만 (자세한 값은 자세계·계기에 있다)
      g.save();
      g.translate(cx, cy);
      g.rotate(-rollDeg * (Math.PI / 180));
      const y0 = focal * Math.tan(pitchDeg * (Math.PI / 180));
      g.beginPath();
      g.moveTo(-w, y0);
      g.lineTo(-30, y0);
      g.moveTo(30, y0);
      g.lineTo(w, y0);
      g.stroke();
      g.restore();
      g.strokeStyle = '#ffd23f';
      g.beginPath();
      g.moveTo(cx - 12, cy);
      g.lineTo(cx + 12, cy);
      g.moveTo(cx, cy - 12);
      g.lineTo(cx, cy + 12);
      g.stroke();
      if (lost) {
        g.fillStyle = 'rgba(120,0,0,0.5)';
        g.fillRect(0, 0, w, hgt);
        g.fillStyle = '#fff';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.font = font(20, 700);
        g.fillText('연결 끊김', cx, cy);
      }
      return;
    }

    // ----- 수평선·피치 눈금 (롤만큼 기울어진다) -----
    g.save();
    g.translate(cx, cy);
    g.rotate(-rollDeg * (Math.PI / 180));
    const ladderHalf = Math.min(w * 0.16, 150);
    for (let p = -90; p <= 90; p += compact ? 10 : 5) {
      const delta = p - pitchDeg;
      if (Math.abs(delta) > 32) continue;
      const y = -focal * Math.tan(delta * (Math.PI / 180));
      if (Math.abs(y) > hgt * 0.42) continue;
      g.beginPath();
      if (p === 0) {
        g.lineWidth = 2.5;
        g.moveTo(-w, y);
        g.lineTo(-ladderHalf * 0.45, y);
        g.moveTo(ladderHalf * 0.45, y);
        g.lineTo(w, y);
      } else {
        g.lineWidth = 1.5;
        const half = p % 10 === 0 ? ladderHalf : ladderHalf * 0.45;
        g.setLineDash(p < 0 ? [7, 6] : []);
        g.moveTo(-half, y);
        g.lineTo(-half * 0.35, y);
        g.moveTo(half * 0.35, y);
        g.lineTo(half, y);
        if (p % 10 === 0) {
          g.font = font(13);
          g.textBaseline = 'middle';
          g.textAlign = 'right';
          g.fillText(String(p), -half - 6, y);
          g.textAlign = 'left';
          g.fillText(String(p), half + 6, y);
        }
      }
      g.stroke();
      g.setLineDash([]);
    }
    g.restore();

    // ----- 기체 기준 표식 (화면 중앙, 고정) -----
    g.lineWidth = 3;
    g.strokeStyle = '#ffd23f';
    g.beginPath();
    g.moveTo(cx - 46 * scale, cy);
    g.lineTo(cx - 16 * scale, cy);
    g.lineTo(cx, cy + 10 * scale);
    g.lineTo(cx + 16 * scale, cy);
    g.lineTo(cx + 46 * scale, cy);
    g.stroke();
    g.strokeStyle = green;

    // ----- 롤 눈금 -----
    const rr = Math.min(hgt * 0.36, w * 0.3);
    g.lineWidth = 1.5;
    for (const a of [-60, -45, -30, -20, -10, 0, 10, 20, 30, 45, 60]) {
      const t = (a - 90) * (Math.PI / 180);
      const len = a % 30 === 0 ? 12 : 7;
      g.beginPath();
      g.moveTo(cx + Math.cos(t) * rr, cy + Math.sin(t) * rr);
      g.lineTo(cx + Math.cos(t) * (rr + len), cy + Math.sin(t) * (rr + len));
      g.stroke();
    }
    g.save();
    g.translate(cx, cy);
    g.rotate(-rollDeg * (Math.PI / 180));
    g.beginPath();
    g.moveTo(0, -rr + 2);
    g.lineTo(-7, -rr + 15);
    g.lineTo(7, -rr + 15);
    g.closePath();
    g.fillStyle = '#ffd23f';
    g.fill();
    g.restore();
    g.fillStyle = green;

    // ----- 방위 띠 -----
    const heading = wrap360(yawDeg);
    const tapeW = Math.min(w * 0.5, 460);
    const tapeY = 20 * scale + (compact ? 0 : 18);
    const pxPerDeg = tapeW / 90;
    g.save();
    g.beginPath();
    g.rect(cx - tapeW / 2, tapeY - 14, tapeW, 44 * scale + 8);
    g.clip();
    g.font = font(13);
    g.textAlign = 'center';
    g.textBaseline = 'top';
    const names: Record<number, string> = { 0: '북', 90: '동', 180: '남', 270: '서' };
    for (let d = Math.floor((heading - 50) / 5) * 5; d <= heading + 50; d += 5) {
      const x = cx + (d - heading) * pxPerDeg;
      const deg = wrap360(d);
      g.beginPath();
      g.moveTo(x, tapeY);
      g.lineTo(x, tapeY + (deg % 15 === 0 ? 10 : 5));
      g.stroke();
      if (deg % 15 === 0) g.fillText(names[deg] ?? String(deg), x, tapeY + 13);
    }
    g.restore();
    g.font = font(17, 700);
    g.textAlign = 'center';
    g.textBaseline = 'bottom';
    g.fillStyle = '#ffd23f';
    g.fillText(`${String(Math.round(heading) % 360).padStart(3, '0')}°`, cx, tapeY - 1);
    g.fillStyle = green;

    // ----- 속도(왼쪽)·고도(오른쪽) -----
    const boxW = 104 * scale;
    const boxH = 44 * scale;
    const side = Math.min(w * 0.34, 330);
    const box = (x: number, label: string, value: string, sub: string[]): void => {
      g.fillStyle = 'rgba(8,13,19,0.62)';
      g.fillRect(x - boxW / 2, cy - boxH / 2, boxW, boxH);
      g.strokeRect(x - boxW / 2, cy - boxH / 2, boxW, boxH);
      g.fillStyle = green;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.font = font(24, 700);
      g.fillText(value, x, cy + 1);
      g.font = font(12);
      g.textBaseline = 'bottom';
      g.fillText(label, x, cy - boxH / 2 - 4);
      g.textBaseline = 'top';
      sub.forEach((line, i) => g.fillText(line, x, cy + boxH / 2 + 5 + i * 16 * scale));
    };
    box(cx - side, '대지 속도 m/s', f.groundSpeedMs.toFixed(1), compact ? [] : [`상승 ${f.climbRateMs >= 0 ? '+' : ''}${f.climbRateMs.toFixed(1)} m/s`]);
    box(cx + side, '상대 고도 m', f.altRelM.toFixed(0), compact ? [] : [
      f.altAglM === null ? '지면 기준 —' : `지면 기준 ${f.altAglM.toFixed(0)} m`,
      `해발 ${f.altMslM.toFixed(0)} m`,
    ]);

    // ----- 아래: 기체·모드·배터리 -----
    if (!compact) {
      g.font = font(15, 700);
      g.textAlign = 'left';
      g.textBaseline = 'bottom';
      const battery = `배터리 ${voltText(f.batteryV)}`;
      g.fillText(`${vehicleName(f.sysId)} · ${f.mode} · ${f.armed ? '시동 걸림' : '시동 꺼짐'} · ${battery}`, 18, hgt - 16);
    }

    if (lost) {
      const ago = Math.round((performance.now() - entry.frameAtMs) / 1000);
      g.fillStyle = 'rgba(120,0,0,0.45)';
      g.fillRect(0, 0, w, hgt);
      g.fillStyle = '#fff';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.font = font(compact ? 18 : 30, 700);
      g.fillText('연결 끊김', cx, cy - 70 * scale);
      g.font = font(compact ? 12 : 16);
      g.fillText(`화면은 ${ago}초 전 최종 수신 값`, cx, cy - 70 * scale + (compact ? 20 : 34) * scale);
    }
  }

  return {
    el,
    setCompact(value: boolean) {
      compact = value;
      el.classList.toggle('compact', value);
    },
  };
}
