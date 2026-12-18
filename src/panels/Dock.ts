/**
 * 아래 한 줄 (도크): 지도만 보이는 화면에서 조작의 전부.
 *  - 왼쪽: 고른 기체의 숫자 (높이 · 속도 · 배터리 · 홈 거리)
 *  - 오른쪽: 지금 할 수 있는 동작만 아이콘으로. 할 수 없는 것은 아예 안 보인다
 * 동작 자체는 명령 창(CommandPanel)이 맡는다: 여기 버튼은 그 창의 버튼을 대신 눌러 주고, 확인 창은 도크 위에 뜬다.
 * 계기·알림 기록·임무 표 같은 자세한 것은 「자세히」를 눌렀을 때만 오른쪽에 나온다.
 */
import { groupMembers, vehicleName, type VehicleEntry } from '../core/store';
import { weatherAround, weatherLevel, weatherLine, type Weather } from '../core/weather';
import { batteryLevel } from '../core/alerts';
import { voltText } from '../core/battery';
import { formatDms, formatLatLon, toMgrs, type LatLon } from '../core/coords';
import type { FlightMode, VehicleCommand } from '../core/types';
import { THRESHOLDS } from '../core/alerts';
import { commandButton, pressCommand, type CommandKey } from './commandButtons';
import { svg } from './icons';
import { setSceneWeather } from '../render/weatherScene';
import { closeOnPressOutside, formatDistance, h, setHtml, setText, type PanelContext } from './Panel';


interface Action {
  /** 명령 창에서 대신 누를 버튼 (아이콘 이름도 같다) */
  key: CommandKey;
  tip: string;
  tone?: 'go' | 'warn' | 'ok' | 'danger';
  /** 켜져 있을 때만 보인다 (끄면 흐리게라도 늘 보인다) */
  always?: boolean;
}

export function mountDock(ctx: PanelContext, root: HTMLElement): void {
  const el = h('div', 'dock');
  const who = h('button', 'dock-who');
  who.title = '기체 고르기';
  const stats = h('div', 'dock-stats');
  const actions = h('div', 'dock-actions');
  // 쓰임에 따라 세 자리로 나눈다:
  //  - 위 왼쪽 (보는 것): 어느 기체 · 모드 · 높이 · 속도 · 배터리 · 홈 거리 · GPS
  //  - 아래 가운데 (지금 할 일): 이륙·정지·복귀·착륙처럼 비행 단계에 맞는 동작만
  //  - 아래 오른쪽 구석 (가끔): 따라가기 · 자세히 · 설정
  const status = h('div', 'dock-status');
  const corner = h('div', 'dock-corner');
  status.append(who, stats);
  el.append(actions);
  root.append(status, el, corner);
  document.body.classList.add('lean');

  const stat = (icon: string, tip: string): HTMLElement => {
    const box = h('div', 'dock-stat');
    box.title = tip;
    box.innerHTML = svg(icon);
    const value = h('span', 'dock-value', '—');
    box.append(value);
    stats.append(box);
    return value;
  };
  const alt = stat('alt', '높이 (이륙 지점 기준)');
  const speed = stat('speed', '대지 속도');
  const batt = stat('batt', '배터리 전압');
  const home = stat('home', '이륙 지점까지 거리');
  const gps = stat('gps', 'GPS 위성 수');
  const wind = stat('wind', '기상 예보');
  let wx: { key: string; w: Weather | null } | null = null;
  // 늘 보이는 것은 번호 · 모드 · 높이 · 전압 넷. 나머지는 문제가 있을 때(경고 색)나 펼쳤을 때만 보인다
  for (const v of [speed, home, gps, wind]) v.parentElement!.classList.add('more');

  // ----- 고른 기체의 현재 위치: 동 이름과 좌표 -----
  type WhereAs = 'deg' | 'mgrs' | 'dms';
  const WHERE_NAME: Record<WhereAs, string> = { deg: '위도 · 경도', mgrs: 'MGRS', dms: '도분초' };
  let whereAs: WhereAs = 'deg';
  try { const saved = window.localStorage.getItem('gcs-where-as'); if (saved === 'mgrs' || saved === 'dms') whereAs = saved; } catch { /* 기본값을 쓴다 */ }
  function whereText(p: LatLon, as: WhereAs): string {
    if (as === 'dms') return formatDms(p);
    if (as === 'deg') return formatLatLon(p, 5);
    const m = toMgrs(p); // 52SCG1489654321 → 52S CG 14896 54321
    return m.replace(/\s+/g, '').replace(/^(\d{1,2}[A-Z])([A-Z]{2})(\d{5})(\d{5})$/, '$1 $2 $3 $4');
  }
  async function copyText(text: string): Promise<boolean> {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* 암호화되지 않은 원격 접속에서는 막혀 있다: 옛 방식으로 */ }
    const t = document.createElement('textarea');
    t.value = text;
    t.style.cssText = 'position:fixed;opacity:0';
    document.body.append(t);
    t.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    t.remove();
    return ok;
  }
  const where = h('button', 'dock-where');
  where.title = '고른 기체의 현재 위치 · 누르면 좌표 복사';
  const whereName = h('b', 'dock-where-name');
  const whereAt = h('span', 'dock-where-at');
  const whereBox = h('span', 'dock-where-text');
  whereBox.append(whereName, whereAt);
  where.innerHTML = svg('goto');
  where.append(whereBox);
  where.classList.add('more');
  status.append(where);
  const more = h('button', 'dock-more', '더보기 ▾');
  more.title = '속도 · 이륙 지점 거리 · GPS · 바람 · 위치 펼치기';
  more.setAttribute('aria-label', '상태 더 보기');
  more.addEventListener('click', () => { const open = status.classList.toggle('expanded'); more.classList.toggle('on', open); more.textContent = open ? '접기 ▴' : '더보기 ▾'; closePop(); });
  status.append(more);
  // 상태 줄의 아래 끝: 설정 창·점검 창이 그 아래에서 시작한다 (줄이 바뀌어 높아져도 가리지 않게)
  new ResizeObserver(() => document.documentElement.style.setProperty('--status-bottom', `${status.offsetTop + status.offsetHeight}px`)).observe(status);
  where.addEventListener('click', () => openPop('where', where));
  /** 이름을 물어본 자리와 답. 50 m 넘게 움직이거나 기체를 바꾸면 다시 묻는다 */
  let named: (LatLon & { id: number; name: string; full: string }) | null = null;
  let nameBusy = false;
  let nameRetryAt = 0;
  function askName(id: number, p: LatLon): void {
    if (nameBusy || performance.now() < nameRetryAt) return;
    if (named && named.id === id && Math.hypot((named.lonDeg - p.lonDeg) * 88_000, (named.latDeg - p.latDeg) * 110_540) < 50) return;
    nameBusy = true;
    void fetch(`/twin/where?lon=${p.lonDeg.toFixed(5)}&lat=${p.latDeg.toFixed(5)}`, { signal: AbortSignal.timeout(15_000) })
      .then(async (r) => { if (!r.ok) throw new Error(String(r.status)); return (await r.json()) as { at: { name: string; full: string } | null }; })
      .then((r) => { named = { ...p, id, name: r.at?.name ?? '', full: r.at?.full ?? '' }; nameRetryAt = performance.now() + 1000; })
      // 못 받으면 옛 이름을 남겨 두지 않는다 (틀린 동 이름보다 좌표만 있는 편이 낫다)
      .catch(() => { named = null; nameRetryAt = performance.now() + 5000; })
      .finally(() => { nameBusy = false; render(); });
  }

  // ----- 누르면 바로 바꾸는 것: 모드 · 높이 · 속도 -----
  const pop = h('div', 'dock-pop');
  status.append(pop);
  let popFor = '';
  /** 창을 연 순간의 대상. 그 뒤 다른 기체를 고르면 창을 닫는다 (창에 보이는 값과 명령을 받을 기체가 어긋나지 않게) */
  let popList: VehicleEntry[] = [];
  const idsOf = (list: VehicleEntry[]): string => list.map((v) => v.info.sysId).join(',');
  const nameOf = (list: VehicleEntry[]): string => (list.length === 1 ? vehicleName(list[0].info.sysId) : `${list.length}대`);
  const closePop = (): void => { popFor = ''; pop.classList.remove('open'); };
  const targetsNow = (): VehicleEntry[] => {
    const state = ctx.store.state;
    if (state.groupAll) return groupMembers(state);
    const one = ctx.store.selected;
    return one?.frame ? [one] : [];
  };
  const send = (list: VehicleEntry[], make: (v: VehicleEntry) => VehicleCommand, label: string): void => {
    closePop();
    if (!list.length) return;
    void Promise.all(list.map((v) => ctx.session.command(v.info.sysId, make(v)))).then((results) => {
      const bad = results.filter((r) => !r.ok);
      flash(bad.length ? `${label} 거부 ${bad.length}/${list.length}${bad[0].message ? ` · ${bad[0].message}` : ''}` : `${label} ✓`, bad.length > 0);
    });
  };
  /**
   * 높이 바꾸기. 여러 대면 가장 낮은 기체를 그 높이로 보내고 나머지는 지금의 간격을 지킨다 (같은 높이로 모으면 층이 사라져 부딪힐 수 있다).
   * 높이 상한을 넘기지 않고, 아래의 땅·건물과 너무 가까워지는 높이로는 내리지 않는다.
   */
  async function changeAlt(list: VehicleEntry[], value: number): Promise<void> {
    closePop();
    const low = Math.min(...list.map((v) => v.frame!.altRelM));
    const fence = ctx.store.state.airspace.fence;
    const jobs = list.map((v) => ({ v, to: Math.round(value + (v.frame!.altRelM - low)) }));
    const top = Math.max(...jobs.map((j) => j.to));
    if (fence.enabled && top > fence.maxAltM) return flash(`간격을 지키면 가장 높은 기체가 ${top} m · 상한 ${fence.maxAltM} m`, true);
    for (const { v, to } of jobs) {
      const f = v.frame!;
      const home = v.info.home;
      if (to >= f.altRelM) continue;
      const [surface] = home ? await ctx.session.samplerFor(v.info.sysId)([f]) : [null];
      const under = surface === null || !home ? null : home.altMslM + to - surface;
      // 이륙 지점 바로 위에서는 낮게 떠 있을 수 있다
      const nearHome = v.homeDistanceM !== null && v.homeDistanceM < THRESHOLDS.aglIgnoreHomeRadiusM;
      if (under === null ? !nearHome : under < (nearHome ? 3 : THRESHOLDS.aglEmergencyM)) return flash(under === null ? `${vehicleName(v.info.sysId)} 아래 높이를 읽지 못해 내리지 않음` : `${vehicleName(v.info.sysId)} · 아래 땅·건물까지 ${Math.round(under)} m 가 되어 내리지 않음`, true);
    }
    const to = new Map(jobs.map((j) => [j.v.info.sysId, j.to]));
    send(list, (v) => ({ type: 'CHANGE_ALT', altRelM: to.get(v.info.sysId)! }), `높이 ${value} m`);
  }
  const note = h('div', 'dock-note');
  el.append(note);
  let noteTimer = 0;
  function flash(text: string, bad: boolean): void {
    setText(note, text);
    note.classList.toggle('bad', bad);
    note.classList.add('open');
    window.clearTimeout(noteTimer);
    noteTimer = window.setTimeout(() => note.classList.remove('open'), bad ? 6000 : 2200);
  }
  /** 조종기 없이 들어가면 떨어질 수 있는 모드: 한 번 더 눌러야 들어간다 */
  const MANUAL_MODES = new Set<FlightMode>(['STABILIZE', 'ALT_HOLD']);
  const VIA_PANEL: Partial<Record<FlightMode, CommandKey>> = { AUTO: 'start', LAND: 'land', RTL: 'rtl' };
  const MODES: FlightMode[] = ['LOITER', 'GUIDED', 'AUTO', 'BRAKE', 'RTL', 'LAND', 'ALT_HOLD', 'STABILIZE'];
  function openPop(kind: 'mode' | 'alt' | 'speed' | 'where', anchor: HTMLElement): void {
    if (popFor === kind) return closePop();
    const picked = targetsNow();
    // 여러 대면 가장 낮은 기체의 높이에서 시작한다
    const one = kind === 'where' ? ctx.store.selected : kind === 'alt' ? [...picked].sort((a, b) => a.frame!.altRelM - b.frame!.altRelM)[0] : picked[0];
    if (!one?.frame) return;
    popFor = kind;
    popList = kind === 'where' ? [one] : picked;
    const to = popList;
    pop.replaceChildren();
    if (kind === 'mode') {
      pop.className = 'dock-pop modes open';
      for (const m of MODES) {
        const b = h('button', `dock-mode${one.frame.mode === m ? ' on' : ''}${MANUAL_MODES.has(m) ? ' manual' : ''}`, m);
        if (MANUAL_MODES.has(m)) b.title = '조종기로 직접 조종하는 모드 · 두 번 눌러야 들어갑니다';
        let armed = false;
        b.addEventListener('click', () => {
          if (MANUAL_MODES.has(m) && !armed) { armed = true; b.classList.add('armed'); setText(b, `${m} ?`); return; }
          // 임무 시작·복귀·착륙은 모드만 바꾸지 않는다: 명령 창의 단추로 보내 점검과 확인을 똑같이 거친다
          const viaPanel = VIA_PANEL[m];
          if (viaPanel) {
            closePop();
            if (!pressCommand(viaPanel)) flash(`지금은 ${m} 로 바꿀 수 없음`, true);
            return;
          }
          send(to, () => ({ type: 'SET_MODE', mode: m }), m);
        });
        pop.append(b);
      }
    } else if (kind === 'where') {
      pop.className = 'dock-pop where open';
      // 누르면 그 꼴의 좌표를 복사하고, 상태 줄에도 앞으로 그 꼴로 보인다
      /** 움직이는 중이면 누른 순간의 자리를 준다 */
      const here = (): LatLon => ({ latDeg: one.frame!.latDeg, lonDeg: one.frame!.lonDeg });
      for (const key of ['deg', 'mgrs', 'dms'] as const) {
        const b = h('button', `dock-where-row${whereAs === key ? ' on' : ''}`);
        b.append(h('span', '', WHERE_NAME[key]), h('b', '', whereText(here(), key)));
        b.title = '눌러서 복사';
        b.addEventListener('click', () => {
          whereAs = key;
          try { window.localStorage.setItem('gcs-where-as', key); } catch { /* 저장 못 해도 동작은 한다 */ }
          const text = whereText(here(), key);
          closePop();
          render();
          void copyText(text).then((ok) => flash(ok ? '좌표 복사됨' : '복사하지 못했습니다', !ok));
        });
        pop.append(b);
      }
    } else {
      pop.className = 'dock-pop step open';
      const isAlt = kind === 'alt';
      let value = Math.round(isAlt ? one.frame.altRelM : Math.max(1, one.frame.groundSpeedMs));
      const min = isAlt ? 5 : 1;
      const fence = ctx.store.state.airspace.fence;
      const max = isAlt ? (fence.enabled ? fence.maxAltM : 120) : 25;
      const step = isAlt ? 5 : 1;
      const out = h('b', 'dock-step-value');
      const show = (): void => setText(out, `${value} ${isAlt ? 'm' : 'm/s'}`);
      const down = h('button', 'dock-step', '−');
      const up = h('button', 'dock-step', '+');
      const go = h('button', 'dock-step go', '✓');
      down.addEventListener('click', () => { value = Math.max(min, value - step); show(); });
      up.addEventListener('click', () => { value = Math.min(max, value + step); show(); });
      go.addEventListener('click', () => {
        if (isAlt) void changeAlt(to, value);
        else send(to, () => ({ type: 'CHANGE_SPEED', speedMs: value }), `속도 ${value} m/s`);
      });
      show();
      pop.append(down, out, up, go);
    }
    const a = anchor.getBoundingClientRect();
    // 창은 상태 줄에 붙어 있다: 자리도 상태 줄을 기준으로, 화면 왼쪽 밖으로 나가지 않게 잡는다
    const d = status.getBoundingClientRect();
    pop.style.left = `${Math.max(pop.offsetWidth / 2, a.left - d.left + a.width / 2)}px`;
  }
  alt.parentElement!.classList.add('tap');
  speed.parentElement!.classList.add('tap');
  alt.parentElement!.addEventListener('click', () => openPop('alt', alt.parentElement!));
  speed.parentElement!.addEventListener('click', () => openPop('speed', speed.parentElement!));
  const modeButton = h('button', 'dock-modebtn', '—');
  modeButton.title = '비행 모드 바꾸기';
  modeButton.addEventListener('click', () => openPop('mode', modeButton));
  who.after(modeButton);
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && popFor) closePop(); });
  closeOnPressOutside(status, () => popFor !== '', closePop);

  const list: Action[] = [
    { key: 'takeoff', tip: '이륙', tone: 'go' },
    { key: 'start', tip: '임무 시작', tone: 'go' },
    { key: 'hold', tip: '일시 정지 (Space)' },
    { key: 'goto', tip: '지점 이동' },
    { key: 'rtl', tip: '복귀', tone: 'warn' },
    { key: 'land', tip: '착륙', tone: 'ok' },
    { key: 'disarm', tip: '시동 끄기', tone: 'danger' },
    { key: 'plan', tip: '임무 만들기', always: true },
  ];
  const buttons = list.map((a) => {
    const b = h('button', `dock-act${a.tone ? ` ${a.tone}` : ''}`);
    b.innerHTML = svg(a.key);
    b.title = a.tip;
    b.setAttribute('aria-label', a.tip);
    b.addEventListener('click', () => pressCommand(a.key));
    actions.append(b);
    return b;
  });
  const detail = h('button', 'dock-act dock-detail');
  detail.innerHTML = svg('detail');
  detail.title = '자세히 (계기 · 기록)';
  detail.setAttribute('aria-label', '자세히');
  detail.addEventListener('click', () => {
    detail.classList.toggle('on', document.body.classList.toggle('detail-open'));
    window.dispatchEvent(new Event('resize'));
  });
  corner.append(detail);

  // ----- 늘 쓰는 도구: 따라가기 · 비행 전 점검 · 설정 (지도 위에 따로 떠 있던 단추들을 이 줄로 모았다) -----
  const tools = corner;
  const tool = (icon: string, tip: string, onClick: (ev: MouseEvent) => void): HTMLButtonElement => {
    const b = h('button', 'dock-act') as HTMLButtonElement;
    b.innerHTML = svg(icon);
    b.title = tip;
    b.setAttribute('aria-label', tip);
    b.addEventListener('click', onClick);
    tools.append(b);
    return b;
  };
  const real = (sel: string): HTMLElement | null => document.querySelector<HTMLElement>(sel);
  tool('search', '지역 찾기 (Ctrl+K)', () => window.dispatchEvent(new Event('gcs-search')));
  const followTool = tool('follow', '기체 따라가기', () => real('.follow-toggle')?.click());
  const checkTool = tool('check', '비행 전 점검', () => real('.safety-toggle')?.click());
  // 점검은 뜨기 전에 하는 일이다: 땅에 있을 때만, 이륙 단추 옆에 보인다
  actions.prepend(checkTool);
  const checkBadge = h('span', 'dock-badge');
  checkTool.append(checkBadge);
  const gearTool = tool('gear', '설정', (ev) => {
    ev.stopPropagation();
    real('.settings-opener')?.click();
  });
  // 비상 정지 (모터 즉시 끔): 떠 있을 때만 보이고, 1초 꾹 눌러야 나간다 (잘못 스치면 추락하므로)
  const kill = h('button', 'dock-act dock-kill') as HTMLButtonElement;
  kill.innerHTML = `${svg('kill')}<span class="dock-kill-fill"></span>`;
  kill.title = '비상 정지 · 모터 즉시 끔 (1초 꾹)';
  kill.setAttribute('aria-label', '비상 정지');
  let killTimer = 0;
  const killOff = (): void => { window.clearTimeout(killTimer); kill.classList.remove('holding'); };
  kill.addEventListener('pointerdown', () => {
    // 누구의 모터가 꺼지는지 누르는 동안 보여 주고, 그사이 대상이 바뀌면 보내지 않는다
    const list = targetsNow().filter((v) => v.frame?.armed);
    if (!list.length) return;
    kill.classList.add('holding');
    flash(`${nameOf(list)} · 모터 끄는 중 (떼면 취소)`, true);
    killTimer = window.setTimeout(() => {
      killOff();
      if (idsOf(targetsNow().filter((v) => v.frame?.armed)) !== idsOf(list)) return flash('대상이 바뀌어 보내지 않음', true);
      send(list, () => ({ type: 'EMERGENCY_STOP' }), '비상 정지');
    }, 1000);
  });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) kill.addEventListener(ev, killOff);
  actions.append(kill);
  // 보기 전환(트윈 · 영상 창 분리)은 설정이 아니다: 기체 영상 창 모서리에 둔다
  const pip = real('.slot-pip');
  if (pip) {
    const views = h('div', 'pip-views');
    for (const [icon, tip, sel] of [['twin', '디지털 트윈으로 보기', '.twin-toggle'], ['pop', '영상 창 분리 (두 번째 모니터)', '.bar-window']] as const) {
      const b = h('button', 'pip-view');
      b.innerHTML = svg(icon);
      b.title = tip;
      b.setAttribute('aria-label', tip);
      b.addEventListener('click', (ev) => { ev.stopPropagation(); real(sel)?.click(); });
      views.append(b);
    }
    pip.append(views);
  }
  corner.append(gearTool);
  for (const sel of ['.follow-toggle', '.safety-toggle', '.twin-toggle']) real(sel)?.classList.add('docked');
  function syncTools(): void {
    const flying = targetsNow().some((v) => v.frame?.armed);
    kill.hidden = !flying;
    // 지도가 쉴지 말지 정하는 신호: 한 대라도 시동이 걸려 있으면 계속 그린다
    document.body.dataset.flying = Object.values(ctx.store.state.vehicles).some((v) => v.frame?.armed) ? '1' : '0';
    // 시동만 걸려 있고 제자리인지, 실제로 움직이는지: 제자리면 지도를 드문드문만 그린다
    document.body.dataset.moving = Object.values(ctx.store.state.vehicles).some((v) => v.frame?.armed && (v.frame.groundSpeedMs > 0.5 || Math.abs(v.frame.climbRateMs) > 0.3)) ? '1' : '0';
    checkTool.hidden = flying;
    el.classList.toggle('empty', ![...actions.children].some((c) => !(c as HTMLElement).hidden));
    followTool.classList.toggle('on', !!real('.follow-toggle')?.classList.contains('active'));
    const text = real('.safety-toggle')?.textContent ?? '';
    const m = /([✕!])\s*(\d+)/.exec(text);
    setText(checkBadge, m ? m[2] : '');
    checkBadge.className = `dock-badge${m ? (m[1] === '✕' ? ' bad' : ' warn') : ''}`;
    checkTool.classList.toggle('on', !!real('.safety-panel')?.classList.contains('open'));
    gearTool.classList.toggle('on', !!real('.settings-opener')?.classList.contains('active'));
  }

  // ----- 기체 고르기: 번호를 누르면 전체 기체가 줄 맞춰 뜬다 -----
  const fleet = h('div', 'dock-fleet');
  /** 「여러 대」를 켜면 누르는 대로 묶음에 넣고 뺀다 (Ctrl 없이, 터치 화면용) */
  let fleetMulti = false;
  status.append(fleet);
  function drawFleet(): void {
    const state = ctx.store.state;
    const list = Object.values(state.vehicles).sort((a, b) => a.info.sysId - b.info.sysId);
    const inGroup = new Set(groupMembers(state).map((v) => v.info.sysId));
    const all = `<button class="dock-fleet-all${state.groupAll && !state.groupIds?.length ? ' on' : ''}" data-all>${svg('all')}<b>전체 ${list.length}</b></button>`;
    const cells = list.map((v) => {
      const id = v.info.sysId;
      const mine = state.alerts.filter((a) => a.active && a.sysId === id);
      const tone = v.link === 'lost' || mine.some((a) => a.level === 'emergency') ? ' bad' : mine.length ? ' warn' : '';
      return `<button class="dock-fleet-cell${inGroup.has(id) || (!state.groupAll && id === state.selectedSysId) ? ' on' : ''}${v.frame?.armed ? ' air' : ''}${tone}" data-id="${id}" title="${v.frame ? `${v.frame.mode} · ${v.frame.altRelM.toFixed(0)} m` : ''}">${id}</button>`;
    });
    const multi = `<button class="dock-fleet-all dock-fleet-multi${fleetMulti ? ' on' : ''}" data-multi>여러 대 고르기</button>`;
    setHtml(fleet, `<div class="dock-fleet-top">${all}${multi}</div><div class="dock-fleet-grid" style="grid-template-columns: repeat(${Math.min(10, Math.max(1, list.length))}, 38px)">${cells.join('')}</div>`);
  }
  fleet.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('[data-multi]')) { fleetMulti = !fleetMulti; drawFleet(); return; }
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-all],[data-id]');
    if (!t) return;
    const id = t.dataset.id ? Number(t.dataset.id) : null;
    const add = (e as MouseEvent).ctrlKey || (e as MouseEvent).shiftKey || fleetMulti;
    const s = ctx.store.state;
    if (id === null) {
      if (s.groupAll && !s.groupIds?.length && s.selectedSysId !== null) ctx.session.select(s.selectedSysId);
      else ctx.session.selectGroup(null);
    } else if (add) ctx.session.toggleInGroup(id); // 여러 대 고르기: 누를 때마다 묶음에 넣고 뺀다
    else ctx.session.select(id);
    if (id !== null && !add) fleet.classList.remove('open');
  });
  who.addEventListener('click', () => {
    if (Object.keys(ctx.store.state.vehicles).length < 2) return;
    closePop();
    if (fleet.classList.toggle('open')) drawFleet();
  });
  closeOnPressOutside(status, () => fleet.classList.contains('open'), () => fleet.classList.remove('open'));
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') fleet.classList.remove('open'); });

  function render(): void {
    const state = ctx.store.state;
    const entry = ctx.store.selected;
    const count = Object.keys(state.vehicles).length;
    const f = entry?.frame;
    if (popFor && idsOf(popFor === 'where' ? (entry ? [entry] : []) : targetsNow()) !== idsOf(popList)) closePop();
    setHtml(who, state.groupAll ? `${svg('all')}<b>${groupMembers(state).length}</b>` : `<b>${entry ? entry.info.sysId : '—'}</b>`);
    who.classList.toggle('all', state.groupAll);
    who.style.display = count > 1 || entry ? '' : 'none';
    setText(modeButton, f ? f.mode : '—');
    modeButton.classList.toggle('armed', !!f?.armed);
    setText(gps, f ? String(f.gpsSats) : '—');
    const fixOk = !!f && (f.gpsFix === '3D' || f.gpsFix === 'DGPS' || f.gpsFix === 'RTK_FLOAT' || f.gpsFix === 'RTK_FIXED');
    gps.parentElement?.classList.toggle('bad', !!f && !fixOk);
    gps.parentElement?.classList.toggle('warn', fixOk && f!.gpsSats < 8);
    if (gps.parentElement) gps.parentElement.title = f ? `GPS ${f.gpsFix} · 위성 ${f.gpsSats} · HDOP ${f.gpsHdop.toFixed(1)}` : 'GPS';
    status.classList.toggle('lost', !!entry && entry.link === 'lost');
    setText(alt, f ? `${f.altRelM.toFixed(0)} m` : '—');
    setText(speed, f ? `${f.groundSpeedMs.toFixed(0)} m/s` : '—');
    setText(batt, f ? voltText(f.batteryV) : '—');
    const battLevel = entry && f ? batteryLevel(entry) : null;
    batt.parentElement?.classList.toggle('bad', battLevel === 'critical');
    batt.parentElement?.classList.toggle('warn', battLevel === 'low');
    where.hidden = !entry || !f || (f.latDeg === 0 && f.lonDeg === 0);
    if (entry && f && !where.hidden) {
      const here = { latDeg: f.latDeg, lonDeg: f.lonDeg };
      if (entry.link !== 'lost') askName(entry.info.sysId, here);
      // 기상: 고른 기체가 있는 곳의 예보 (10분마다 새로)
      const wxKey = `${Math.round(here.lonDeg * 20)}_${Math.round(here.latDeg * 20)}_${Math.floor(Date.now() / 600_000)}`;
      if (wx?.key !== wxKey) {
        wx = { key: wxKey, w: wx?.w ?? null };
        void weatherAround(here).then((w) => { if (wx?.key === wxKey) { wx.w = w; setSceneWeather(w); ctx.store.update(() => undefined); } });
      }
      const mine = named?.id === entry.info.sysId ? named : null;
      // 시·도는 빼고 시군구부터 (전체 이름은 올려 두면 보인다)
      // 지도가 아니라 고른 기체가 있는 곳이라, 기체 이름을 앞에 붙인다
      setText(whereName, mine ? `${vehicleName(entry.info.sysId)} · ${mine.full.split(' ').slice(1).join(' ') || mine.name}` : '');
      setText(whereAt, whereText(here, whereAs));
      where.title = `${mine?.full ? `${mine.full} · ` : ''}고른 기체의 현재 위치 · 누르면 좌표 복사`;
    }
    setText(home, entry && entry.homeDistanceM !== null ? formatDistance(entry.homeDistanceM) : '—');
    const w = wx?.w ?? null;
    setText(wind, w ? `${w.windMs.toFixed(0)}/${w.gustMs.toFixed(0)} m/s` : '—');
    if (wind.parentElement) {
      wind.parentElement.title = w ? `기상 예보 · 바람/돌풍\n${weatherLine(w)}\n기온 ${w.tempC.toFixed(0)}° · 구름 ${w.cloudPct.toFixed(0)}%\n${w.at.replace('T', ' ')} · ${w.source}` : '기상 예보를 받지 못함';
      const lv = w ? weatherLevel(w) : 'ok';
      wind.parentElement.classList.toggle('warn', lv === 'warn');
      wind.parentElement.classList.toggle('bad', lv === 'bad');
    }
    // 명령 창이 제 버튼을 켜고 끈 다음에 따라 한다
    queueMicrotask(sync);
    if (fleet.classList.contains('open')) drawFleet();
  }
  function sync(): void {
    syncTools();
    list.forEach((a, i) => {
      const real = commandButton(a.key);
      const off = !real || real.disabled;
      buttons[i].disabled = off;
      buttons[i].hidden = off && !a.always;
      buttons[i].classList.toggle('on', !!real && real.classList.contains('active'));
      if (a.key === 'start' && real) buttons[i].title = real.textContent ?? a.tip; // 시작 · 재개
    });
  }
  ctx.store.subscribe(render);
  render();
  window.setInterval(sync, 500);
}
