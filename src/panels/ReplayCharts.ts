/** 재생 창의 그래프: 고른 기체의 값을 시간에 따라. 값마다 단위가 달라 한 그림에 겹치지 않고 나눠 그린다. 누르면 그 시각으로 간다 */
import type { TelemetryFrame } from '../core/types';
import { before, columns, niceRange } from '../core/chartLine';
import { vehicleName } from '../core/store';
import type { ReplayTelemetrySource } from '../telemetry/ReplayTelemetrySource';
import { h, setText, type PanelContext } from './Panel';

interface Metric { label: string; unit: string; digits: number; floor: number; of: (f: TelemetryFrame) => number | null }
const METRICS: Metric[] = [
  { label: '높이', unit: 'm', digits: 0, floor: 10, of: (f) => f.altRelM },
  { label: '속도', unit: 'm/s', digits: 1, floor: 5, of: (f) => f.groundSpeedMs },
  { label: '배터리', unit: 'V', digits: 1, floor: 2, of: (f) => (f.batteryV > 0 ? f.batteryV : null) },
  { label: '신호 손실', unit: '%', digits: 0, floor: 10, of: (f) => f.linkLossPct },
  { label: '위성', unit: '', digits: 0, floor: 10, of: (f) => f.gpsSats },
];
const LINE = '#64b5ff';
const ROW_H = 46;

export function createReplayCharts(ctx: PanelContext, source: ReplayTelemetrySource, root: HTMLElement): { toggle(): boolean; tick(): void } {
  const el = h('div', 'replay-charts');
  const head = h('div', 'replay-charts-head');
  const name = h('b');
  const when = h('span');
  head.append(name, when);
  const body = h('div', 'replay-charts-body');
  const cursor = h('i', 'replay-cursor');
  const hover = h('i', 'replay-cursor hover');
  const plots = h('div', 'replay-plots');
  const rows = METRICS.map((m) => {
    const row = h('div', 'replay-row');
    const value = h('span', 'replay-value');
    const canvas = h('canvas');
    const top = h('span', 'replay-scale top');
    const low = h('span', 'replay-scale low');
    const side = h('div', 'replay-side');
    side.append(h('span', 'replay-label', m.label), value);
    row.append(side);
    const box = h('div', 'replay-plot');
    box.append(canvas, top, low);
    plots.append(box);
    body.append(row);
    return { m, row, value, canvas, top, low };
  });
  const sides = h('div', 'replay-sides');
  sides.append(...rows.map((r) => r.row));
  plots.append(cursor, hover);
  body.replaceChildren(sides, plots);
  el.append(head, body);
  root.append(el);

  let frames: TelemetryFrame[] = [];
  let times: number[] = [];
  let drawn = '';
  let hoverMs: number | null = null;
  const clock = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB');

  function draw(): void {
    const id = ctx.store.state.selectedSysId;
    const width = plots.clientWidth;
    const key = `${id}|${width}|${source.endMs}`;
    if (id === null || !width || key === drawn) return;
    drawn = key;
    frames = source.history(id);
    times = frames.map((f) => f.timeMs);
    const ratio = window.devicePixelRatio || 1;
    for (const r of rows) {
      r.canvas.width = Math.round(width * ratio);
      r.canvas.height = Math.round(ROW_H * ratio);
      const g = r.canvas.getContext('2d');
      if (!g) continue;
      g.scale(ratio, ratio);
      const values = frames.map(r.m.of);
      let min = Infinity;
      let max = -Infinity;
      for (const v of values) if (v !== null) { if (v < min) min = v; if (v > max) max = v; }
      if (min > max) { setText(r.top, '기록 없음'); setText(r.low, ''); continue; }
      const [lo, hi] = niceRange(min, max, r.m.floor);
      setText(r.top, String(hi));
      setText(r.low, String(lo));
      const y = (v: number): number => 4 + (1 - (v - lo) / (hi - lo)) * (ROW_H - 8);
      // 떠 있던 동안을 옅게 깐다
      g.fillStyle = 'rgba(255, 255, 255, 0.05)';
      const x = (t: number): number => ((t - source.startMs) / Math.max(1, source.endMs - source.startMs)) * width;
      for (let i = 0; i < frames.length;) {
        if (!frames[i].armed) { i += 1; continue; }
        const from = i;
        while (i < frames.length && frames[i].armed) i += 1;
        g.fillRect(x(times[from]), 0, x(times[i - 1]) - x(times[from]), ROW_H);
      }
      g.strokeStyle = LINE;
      g.lineWidth = 2;
      g.lineJoin = 'round';
      g.beginPath();
      let pen = false;
      for (const c of columns(times, values, source.startMs, source.endMs, width)) {
        if (!c) { pen = false; continue; }
        if (pen) g.lineTo(c.x, y(c.min)); else g.moveTo(c.x, y(c.min));
        if (c.max !== c.min) g.lineTo(c.x, y(c.max));
        g.lineTo(c.x, y(c.last));
        pen = true;
      }
      g.stroke();
    }
  }
  function tick(): void {
    if (!el.classList.contains('open') || source.progress < 1) return;
    draw();
    const id = ctx.store.state.selectedSysId;
    const span = Math.max(1, source.endMs - source.startMs);
    cursor.style.left = `${((source.atMs - source.startMs) / span) * 100}%`;
    hover.style.display = hoverMs === null ? 'none' : 'block';
    if (hoverMs !== null) hover.style.left = `${((hoverMs - source.startMs) / span) * 100}%`;
    const at = hoverMs ?? source.atMs;
    const i = before(times, at);
    const f = i >= 0 && at - times[i] < 3000 ? frames[i] : null;
    setText(name, id === null ? '기체를 고르세요' : vehicleName(id));
    setText(when, `${clock(at)}${f ? ` · ${f.mode}` : ' · 받은 값 없음'}`);
    for (const r of rows) {
      const v = f ? r.m.of(f) : null;
      setText(r.value, v === null ? '–' : `${v.toFixed(r.m.digits)}${r.m.unit ? ` ${r.m.unit}` : ''}`);
    }
  }
  const timeAt = (e: PointerEvent): number => {
    const box = plots.getBoundingClientRect();
    return source.startMs + Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)) * (source.endMs - source.startMs);
  };
  plots.addEventListener('pointermove', (e) => { hoverMs = timeAt(e); tick(); });
  plots.addEventListener('pointerleave', () => { hoverMs = null; tick(); });
  plots.addEventListener('click', (e) => { source.seek(timeAt(e as PointerEvent)); tick(); });
  new ResizeObserver(() => tick()).observe(plots);
  ctx.store.subscribe(() => tick());

  return {
    toggle() {
      const on = el.classList.toggle('open');
      document.body.classList.toggle('replay-charts-on', on);
      tick();
      return on;
    },
    tick,
  };
}
