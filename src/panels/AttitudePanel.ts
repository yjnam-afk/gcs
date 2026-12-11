/** ③ 자세계: 롤 · 피치 · 방위. 지도·영상과 상관없이 늘 같은 자리에서 기체 자세를 보여 준다 */
import { wrap360 } from '../coords/attitude';
import { interpolatePose } from '../core/interp';
import { h, setText, type Panel, type PanelContext } from './Panel';

const SKY = '#4a90d9';
const GROUND = '#8a6a44';

export function createAttitudePanel(ctx: PanelContext): Panel {
  const el = h('div', 'panel card attitude-panel');
  const header = h('div', 'card-title', '자세계');
  const readout = h('span', 'card-title-value');
  header.append(readout);
  const canvas = h('canvas', 'attitude-canvas');
  el.append(header, canvas);
  const g = canvas.getContext('2d') as CanvasRenderingContext2D;

  function draw(): void {
    requestAnimationFrame(draw);
    const w = canvas.clientWidth;
    const hgt = canvas.clientHeight;
    if (!w || !hgt) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hgt * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(hgt * dpr);
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, hgt);
    const entry = ctx.store.selected;
    const pose = entry ? interpolatePose(entry, performance.now()) : null;
    if (!entry || !pose) {
      g.fillStyle = '#e9edf3';
      g.fillRect(0, 0, w, hgt);
      g.fillStyle = '#7b8798';
      g.font = '13px "Segoe UI", "Malgun Gothic", sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText('기체 연결 대기', w / 2, hgt / 2);
      setText(readout, '');
      return;
    }
    const { rollDeg, pitchDeg, yawDeg } = pose;
    const cx = w / 2;
    const cy = hgt / 2;
    const pxPerDeg = hgt / 50; // 세로로 ±25도가 보인다
    const lost = entry.link === 'lost';

    g.save();
    g.translate(cx, cy);
    g.rotate(-rollDeg * (Math.PI / 180));
    const horizon = pitchDeg * pxPerDeg;
    const big = w + hgt;
    g.fillStyle = lost ? '#9aa3ad' : SKY;
    g.fillRect(-big, -big + horizon, big * 2, big);
    g.fillStyle = lost ? '#6e6e6e' : GROUND;
    g.fillRect(-big, horizon, big * 2, big);
    g.strokeStyle = '#ffffff';
    g.fillStyle = '#ffffff';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(-big, horizon);
    g.lineTo(big, horizon);
    g.stroke();
    g.lineWidth = 1.5;
    g.font = '600 11px "Segoe UI", sans-serif';
    g.textBaseline = 'middle';
    for (let p = -90; p <= 90; p += 5) {
      if (p === 0 || Math.abs(p - pitchDeg) > 22) continue;
      const y = horizon - p * pxPerDeg;
      const half = p % 10 === 0 ? 34 : 16;
      g.beginPath();
      g.moveTo(-half, y);
      g.lineTo(half, y);
      g.stroke();
      if (p % 10 === 0) {
        g.textAlign = 'right';
        g.fillText(String(Math.abs(p)), -half - 5, y);
        g.textAlign = 'left';
        g.fillText(String(Math.abs(p)), half + 5, y);
      }
    }
    g.restore();

    // 롤 눈금 (고정) 과 지시 삼각형 (롤만큼 회전)
    const rr = Math.min(hgt * 0.44, w * 0.36);
    g.strokeStyle = '#ffffff';
    g.lineWidth = 1.5;
    for (const a of [-60, -45, -30, -20, -10, 0, 10, 20, 30, 45, 60]) {
      const t = (a - 90) * (Math.PI / 180);
      const len = a % 30 === 0 ? 9 : 5;
      g.beginPath();
      g.moveTo(cx + Math.cos(t) * rr, cy + Math.sin(t) * rr);
      g.lineTo(cx + Math.cos(t) * (rr - len), cy + Math.sin(t) * (rr - len));
      g.stroke();
    }
    g.save();
    g.translate(cx, cy);
    g.rotate(-rollDeg * (Math.PI / 180));
    g.fillStyle = '#ffd23f';
    g.beginPath();
    g.moveTo(0, -rr + 11);
    g.lineTo(-6, -rr + 22);
    g.lineTo(6, -rr + 22);
    g.closePath();
    g.fill();
    g.restore();

    // 기체 기준 표식 (고정)
    g.strokeStyle = '#ffd23f';
    g.lineWidth = 3.5;
    g.lineCap = 'round';
    g.beginPath();
    g.moveTo(cx - 52, cy);
    g.lineTo(cx - 20, cy);
    g.lineTo(cx - 20, cy + 8);
    g.moveTo(cx + 52, cy);
    g.lineTo(cx + 20, cy);
    g.lineTo(cx + 20, cy + 8);
    g.stroke();
    g.fillStyle = '#ffd23f';
    g.beginPath();
    g.arc(cx, cy, 3, 0, Math.PI * 2);
    g.fill();

    // 방위 띠
    const heading = wrap360(yawDeg);
    const tapeH = 24;
    g.fillStyle = 'rgba(15,26,48,0.78)';
    g.fillRect(0, hgt - tapeH, w, tapeH);
    g.strokeStyle = '#ffffff';
    g.fillStyle = '#ffffff';
    g.lineWidth = 1;
    g.font = '600 11px "Segoe UI", "Malgun Gothic", sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'bottom';
    const tapePx = w / 100;
    const names: Record<number, string> = { 0: '북', 90: '동', 180: '남', 270: '서' };
    for (let d = Math.floor((heading - 55) / 10) * 10; d <= heading + 55; d += 10) {
      const x = cx + (d - heading) * tapePx;
      const deg = wrap360(d);
      g.beginPath();
      g.moveTo(x, hgt - tapeH);
      g.lineTo(x, hgt - tapeH + 5);
      g.stroke();
      if (deg % 30 === 0) g.fillText(names[deg] ?? String(deg), x, hgt - 3);
    }
    g.fillStyle = '#ffd23f';
    g.beginPath();
    g.moveTo(cx, hgt - tapeH + 1);
    g.lineTo(cx - 5, hgt - tapeH - 7);
    g.lineTo(cx + 5, hgt - tapeH - 7);
    g.closePath();
    g.fill();

    setText(readout, `롤 ${rollDeg.toFixed(0)}° · 피치 ${pitchDeg.toFixed(0)}° · 방위 ${String(Math.round(heading) % 360).padStart(3, '0')}°`);
  }
  requestAnimationFrame(draw);
  return { el };
}
