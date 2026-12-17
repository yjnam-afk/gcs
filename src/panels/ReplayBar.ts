/** 비행 기록 재생 줄: 멈춤 · 시간 막대 · 빠르기 · 닫기. 명령 줄(도크)이 있던 자리에 놓인다 */
import type { ReplayTelemetrySource } from '../telemetry/ReplayTelemetrySource';
import { svg } from './icons';
import { h, isTyping, setText, type PanelContext } from './Panel';
import { createReplayCharts } from './ReplayCharts';

const SPEEDS = [1, 2, 4, 8];
const clock = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB');

export function mountReplayBar(ctx: PanelContext, source: ReplayTelemetrySource, root: HTMLElement): void {
  const charts = createReplayCharts(ctx, source, root);
  document.body.classList.add('replay');
  const el = h('div', 'replay-bar loading');
  const play = h('button', 'dock-act go replay-play');
  const now = h('span', 'replay-time');
  const bar = h('input', 'replay-range');
  bar.type = 'range';
  bar.min = '0';
  bar.max = '1000';
  bar.step = 'any';
  bar.value = '0';
  bar.setAttribute('aria-label', '시각');
  const end = h('span', 'replay-time end');
  const speed = h('button', 'replay-speed', '1×');
  speed.title = '빠르기';
  const graph = h('button', 'replay-speed replay-graph', '그래프');
  graph.addEventListener('click', () => graph.classList.toggle('on', charts.toggle()));
  const close = h('button', 'dock-act', '✕');
  close.title = '재생 닫기';
  const note = h('div', 'replay-note');
  el.append(play, now, bar, end, graph, speed, close, note);
  root.append(el);

  play.addEventListener('click', () => source.play(!source.playing));
  speed.addEventListener('click', () => { source.speed = SPEEDS[(SPEEDS.indexOf(source.speed) + 1) % SPEEDS.length]; render(); });
  close.addEventListener('click', () => { window.close(); window.location.href = '/'; }); // 새 창이 아니면 닫히지 않는다 → 관제 화면으로
  // 끄는 동안에는 시각만 보이고, 놓을 때 그 시각으로 간다
  let dragging = false;
  bar.addEventListener('input', () => { dragging = true; render(); });
  bar.addEventListener('change', () => { dragging = false; source.seek(source.startMs + (Number(bar.value) / 1000) * (source.endMs - source.startMs)); });
  const jump = (s: number): void => source.seek(source.atMs + s * 1000);
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey || (isTyping(e.target) && e.target !== bar)) return;
    if (e.code === 'Space') { e.preventDefault(); e.stopImmediatePropagation(); source.play(!source.playing); }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); e.stopImmediatePropagation(); jump(e.key === 'ArrowLeft' ? -10 : 10); }
  }, true);
  window.addEventListener('keyup', (e) => { if (e.code === 'Space') e.preventDefault(); }, true); // 초점이 있는 단추가 함께 눌리지 않게

  let shownPlaying: boolean | null = null;
  function render(): void {
    const ready = source.progress >= 1 && !source.error;
    el.classList.toggle('loading', !ready);
    if (!ready) { setText(note, source.error ? `재생할 수 없음 · ${source.error}` : `기록 읽는 중 ${Math.round(source.progress * 100)}%`); return; }
    if (shownPlaying !== source.playing) {
      shownPlaying = source.playing;
      play.innerHTML = svg(source.playing ? 'hold' : 'start');
      play.title = source.playing ? '멈춤 (Space)' : '재생 (Space)';
      play.setAttribute('aria-label', source.playing ? '멈춤' : '재생');
    }
    const span = Math.max(1, source.endMs - source.startMs);
    if (!dragging) bar.value = String(((source.atMs - source.startMs) / span) * 1000);
    setText(now, clock(source.startMs + (Number(bar.value) / 1000) * span));
    setText(end, clock(source.endMs));
    setText(speed, `${source.speed}×`);
    charts.tick();
  }
  source.onChange = render;
  render();
}
