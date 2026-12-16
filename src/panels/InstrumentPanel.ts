/**
 * ④ 계기: 고도 · 대지 속도 · 홈 거리 · 상승률, 그리고 "지금 돌아올 수 있는가".
 * 고도는 기준(이륙 지점 / 지면 / 해발)을 항상 함께 적는다.
 */
import { voltText } from '../core/battery';
import { isFlying } from '../core/flight';
import { THRESHOLDS } from '../core/alerts';
import { formatDistance, formatDuration, h, setText, type Panel, type PanelContext } from './Panel';

export function createInstrumentPanel(ctx: PanelContext): Panel {
  const el = h('div', 'panel card instrument-panel');
  el.append(h('div', 'card-title', '계기'));
  const grid = h('div', 'instrument-grid');
  el.append(grid);

  const gauge = (label: string, big = false): { root: HTMLElement; value: HTMLElement; note: HTMLElement } => {
    const root = h('div', `gauge${big ? ' big' : ''}`);
    const value = h('div', 'gauge-value', '—');
    const note = h('div', 'gauge-note');
    root.append(h('div', 'gauge-label', label), value, note);
    grid.append(root);
    return { root, value, note };
  };
  const altitude = gauge('고도 · 이륙 지점 기준', true);
  const agl = gauge('지면 기준 고도', true);
  const speed = gauge('대지 속도');
  const climb = gauge('상승률');
  const home = gauge('홈 거리');
  const mission = gauge('임무');

  const ret = h('div', 'return-block');
  const retTitle = h('div', 'return-title', '복귀 가능 여부');
  const bar = h('div', 'battery-bar');
  const segRequired = h('div', 'seg required');
  const segMargin = h('div', 'seg margin');
  const segUsable = h('div', 'seg usable');
  bar.append(segRequired, segMargin, segUsable);
  const legend = h('div', 'return-legend');
  legend.innerHTML = '<span class="k required"></span>복귀·착륙 <span class="k margin"></span>여유 <span class="k usable"></span>임무 가용';
  const retText = h('div', 'return-text', '—');
  ret.append(retTitle, bar, legend, retText);
  el.append(ret);

  const level = (root: HTMLElement, state: '' | 'warn' | 'bad'): void => {
    root.classList.toggle('warn', state === 'warn');
    root.classList.toggle('bad', state === 'bad');
  };

  function render(): void {
    const state = ctx.store.state;
    const entry = ctx.store.selected;
    const f = entry?.frame;
    el.classList.toggle('stale', !!entry && entry.link === 'lost');
    if (!entry || !f) {
      for (const g of [altitude, agl, speed, climb, home, mission]) {
        setText(g.value, '—');
        setText(g.note, '');
        level(g.root, '');
      }
      setText(retText, '—');
      bar.style.visibility = 'hidden';
      return;
    }
    setText(altitude.value, `${f.altRelM.toFixed(1)} m`);
    setText(altitude.note, `해발 ${f.altMslM.toFixed(0)} m`);

    const nearHome = entry.homeDistanceM !== null && entry.homeDistanceM < THRESHOLDS.aglIgnoreHomeRadiusM;
    const watch = isFlying(f) && !nearHome && f.mode !== 'LAND';
    if (f.altAglM === null) {
      setText(agl.value, '—');
      setText(agl.note, '지면 높이 읽는 중');
      level(agl.root, '');
    } else {
      setText(agl.value, `${Math.max(0, f.altAglM).toFixed(0)} m`);
      const ahead = entry.terrainAhead;
      setText(agl.note, state.terrain === 'none' ? '지형 자료 없음 · 평지 가정'
        : ahead && watch ? `전방 ${Math.round(ahead.inS)}초 뒤 여유 ${Math.round(ahead.clearanceM)} m` : '실제 지형 기준');
      const aheadBad = watch && !!ahead && ahead.clearanceM < THRESHOLDS.aheadEmergencyM;
      const aheadWarn = watch && !!ahead && ahead.clearanceM < THRESHOLDS.aheadWarningM;
      level(agl.root, (watch && f.altAglM < THRESHOLDS.aglEmergencyM) || aheadBad ? 'bad'
        : (watch && f.altAglM < THRESHOLDS.aglWarningM) || aheadWarn ? 'warn' : '');
    }

    setText(speed.value, `${f.groundSpeedMs.toFixed(1)} m/s`);
    setText(climb.value, `${f.climbRateMs >= 0 ? '+' : ''}${f.climbRateMs.toFixed(1)} m/s`);
    setText(home.value, entry.homeDistanceM === null ? '—' : formatDistance(entry.homeDistanceM));
    setText(home.note, entry.ret ? `복귀 ${formatDuration(entry.ret.returnTimeS)}` : '');

    const m = entry.mission;
    if (!m || !m.items.length) {
      setText(mission.value, '없음');
      setText(mission.note, '');
    } else {
      const running = f.mode === 'AUTO' && f.missionSeq >= 0;
      setText(mission.value, running ? `${Math.min(f.missionSeq + 1, m.items.length)} / ${m.items.length}` : `${m.items.length}개`);
      setText(mission.note, running ? '수행 중' : '대기');
    }

    // 배터리: 전압과 "지금 돌아올 수 있는가"
    const r = entry.ret;
    if (f.batteryPct === null || !r) {
      bar.style.visibility = 'hidden';
      setText(retText, f.batteryPct === null ? `${voltText(f.batteryV)} · 남은 비행 시간은 계산할 수 없음` : '이륙 지점을 몰라 계산 불가');
      level(ret, '');
      return;
    }
    bar.style.visibility = 'visible';
    const pct = f.batteryPct;
    const required = Math.min(pct, r.requiredPct);
    const margin = Math.max(0, Math.min(pct - required, r.marginPct));
    segRequired.style.width = `${required}%`;
    segMargin.style.width = `${margin}%`;
    segUsable.style.width = `${Math.max(0, pct - required - margin)}%`;
    const inAir = isFlying(f);
    const need = `${voltText(f.batteryV)} · 복귀에 ${formatDuration(r.needS)} 필요`;
    if (!inAir) setText(retText, `지상 · ${need} (착륙 뒤 여유 포함)`);
    else if (r.status === 'insufficient') setText(retText, `복귀 불가 · ${need} → 가까운 곳에 착륙`);
    else if (r.status === 'return-now') setText(retText, `지금 복귀해야 함 · ${need}`);
    else setText(retText, `${voltText(f.batteryV)} · 복귀 가능 · 임무에 ${formatDuration(r.timeToReturnPointS ?? 0)} 더 쓸 수 있음`);
    level(ret, inAir && r.status === 'insufficient' ? 'bad' : inAir && r.status === 'return-now' ? 'warn' : '');
  }
  ctx.store.subscribe(render);
  render();
  return { el };
}
