/**
 * ④ 계기: 고도 · 대지 속도 · 홈 거리 · 상승률, 그리고 "지금 돌아올 수 있는가".
 * 고도는 기준(이륙 지점 / 지면 / 해발)을 항상 함께 적는다.
 */
import { voltText } from '../core/battery';
import { isFlying } from '../core/flight';
import { THRESHOLDS } from '../core/alerts';
import { formatDistance, formatDuration, h, setText, type Panel, type PanelContext } from './Panel';
import { svg } from './icons';

const FIX_TEXT: Record<string, string> = { NO_GPS: 'GPS 없음', NO_FIX: '위치 못 잡음', '2D': '2D', '3D': '3D', DGPS: 'DGPS', RTK_FLOAT: 'RTK 부동', RTK_FIXED: 'RTK 고정' };
const COMPASS = ['북', '북동', '동', '남동', '남', '남서', '서', '북서'];

export function createInstrumentPanel(ctx: PanelContext): Panel {
  const el = h('div', 'panel card instrument-panel');
  el.append(h('div', 'card-title', '계기'));
  const grid = h('div', 'instrument-grid');
  el.append(grid);

  const gauge = (label: string, icon: string): { root: HTMLElement; value: HTMLElement; note: HTMLElement } => {
    const root = h('div', 'gauge big');
    const value = h('div', 'gauge-value', '—');
    const note = h('div', 'gauge-note');
    const name = h('div', 'gauge-label');
    name.innerHTML = svg(icon, 14);
    name.append(label);
    root.append(name, value, note);
    grid.append(root);
    return { root, value, note };
  };
  const altitude = gauge('고도', 'alt');
  const agl = gauge('지면 위', 'land');

  // 상태 칸: 통신 · GPS · 바람 · 진동. 숫자 하나와 한 줄 설명, 나쁘면 색이 바뀐다
  const health = h('div', 'health-grid');
  el.append(health);
  const tile = (icon: string, label: string): { root: HTMLElement; value: HTMLElement; note: HTMLElement } => {
    const root = h('div', 'health');
    const mark = h('span', 'health-icon');
    mark.innerHTML = svg(icon, 16);
    const value = h('b', 'health-value', '—');
    const note = h('span', 'health-note', '');
    const text = h('div', 'health-text');
    text.append(h('span', 'health-label', label), value, note);
    root.append(mark, text);
    health.append(root);
    return { root, value, note };
  };
  const speed = tile('speed', '속도');
  const climb = tile('takeoff', '상승');
  const home = tile('home', '홈까지');
  const mission = tile('plan', '임무');
  const linkTile = tile('link', '통신');
  const gpsTile = tile('gps', 'GPS');
  const windTile = tile('wind', '바람');
  const vibeTile = tile('vibe', '진동');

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
  const retHead = h('div', 'return-head');
  const retIcon = h('span', 'health-icon');
  retIcon.innerHTML = svg('batt', 16);
  const retVolt = h('b', 'return-volt', '—');
  retHead.append(retIcon, retVolt, retText);
  ret.append(retTitle, retHead, bar, legend);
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
      for (const g of [altitude, agl, speed, climb, home, mission, linkTile, gpsTile, windTile, vibeTile]) {
        setText(g.value, '—');
        setText(g.note, '');
        level(g.root, '');
      }
      setText(retText, '');
      setText(retVolt, '—');
      bar.style.visibility = 'hidden';
      return;
    }
    setText(altitude.value, `${f.altRelM.toFixed(1)} m`);
    setText(altitude.note, `이륙 지점 기준 · 해발 ${f.altMslM.toFixed(0)} m`);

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

    // 통신: 마지막으로 받은 지 몇 초, 손실률, 신호 세기
    const ageS = Math.max(0, (performance.now() - entry.frameAtMs) / 1000);
    const lost = entry.link === 'lost';
    setText(linkTile.value, lost || ageS > 3 ? `${Math.round(ageS)}초 전` : `손실 ${f.linkLossPct.toFixed(0)}%`);
    setText(linkTile.note, lost ? '끊김' : f.rssiDbm === null ? '신호 세기 모름' : `${Math.round(f.rssiDbm)} dBm`);
    level(linkTile.root, lost ? 'bad' : entry.link !== 'ok' || f.linkLossPct > 10 || (f.rssiDbm !== null && f.rssiDbm < -95) ? 'warn' : '');

    // GPS: 오차(m)를 알려 주면 그것을, 아니면 위성 수와 HDOP
    const acc = f.gpsHAccM ?? null;
    const noFix = f.gpsFix === 'NO_GPS' || f.gpsFix === 'NO_FIX' || f.gpsFix === '2D';
    setText(gpsTile.value, noFix ? FIX_TEXT[f.gpsFix] : acc !== null ? `±${acc < 1 ? acc.toFixed(2) : acc.toFixed(1)} m` : `위성 ${f.gpsSats}`);
    setText(gpsTile.note, noFix ? `위성 ${f.gpsSats}` : `${FIX_TEXT[f.gpsFix] ?? f.gpsFix} · 위성 ${f.gpsSats}`);
    level(gpsTile.root, noFix ? 'bad' : f.gpsSats < 6 || f.gpsHdop > 2 || (acc !== null && acc > 3) ? 'warn' : '');

    // 바람: 기체가 잰 값만 (예보는 날씨 표시에 따로 있다)
    const wind = f.windSpeedMs ?? null;
    setText(windTile.value, wind === null ? '—' : `${wind.toFixed(1)} m/s`);
    setText(windTile.note, wind === null ? '기체 값 없음' : `${COMPASS[Math.round((f.windFromDeg ?? 0) / 45) % 8]}풍`);
    level(windTile.root, wind !== null && wind >= 12 ? 'bad' : wind !== null && wind >= 8 ? 'warn' : '');

    // 진동: 30 m/s² 를 넘으면 위치 추정이 흔들리고, 60 을 넘으면 위험 (ArduPilot 기준)
    const vibe = f.vibeMs2 ?? null;
    const clips = f.vibeClips ?? 0;
    setText(vibeTile.value, vibe === null ? '—' : `${vibe.toFixed(0)} m/s²`);
    setText(vibeTile.note, vibe === null ? '기체 값 없음' : clips > 0 ? `한계 닿음 ${clips}회` : vibe < 30 ? '정상' : '큼');
    level(vibeTile.root, vibe !== null && (vibe >= 60 || clips > 100) ? 'bad' : vibe !== null && (vibe >= 30 || clips > 0) ? 'warn' : '');

    // 배터리: 전압과 "지금 돌아올 수 있는가"
    const r = entry.ret;
    setText(retVolt, voltText(f.batteryV));
    if (f.batteryPct === null || !r) {
      bar.style.visibility = 'hidden';
      setText(retText, f.batteryPct === null ? '남은 비행 시간은 계산할 수 없음' : '이륙 지점을 몰라 계산 불가');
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
    const need = `복귀에 ${formatDuration(r.needS)} 필요`;
    if (!inAir) setText(retText, `지상 · ${need}`);
    else if (r.status === 'insufficient') setText(retText, `복귀 불가 · ${need} → 가까운 곳에 착륙`);
    else if (r.status === 'return-now') setText(retText, `지금 복귀해야 함 · ${need}`);
    else setText(retText, `복귀 가능 · 임무에 ${formatDuration(r.timeToReturnPointS ?? 0)} 더`);
    level(ret, inAir && r.status === 'insufficient' ? 'bad' : inAir && r.status === 'return-now' ? 'warn' : '');
  }
  ctx.store.subscribe(render);
  render();
  return { el };
}
