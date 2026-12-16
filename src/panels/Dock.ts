/**
 * 아래 한 줄 (도크): 지도만 보이는 화면에서 조작의 전부.
 *  - 왼쪽: 고른 기체의 숫자 (높이 · 속도 · 배터리 · 홈 거리)
 *  - 오른쪽: 지금 할 수 있는 동작만 아이콘으로. 할 수 없는 것은 아예 안 보인다
 * 동작 자체는 명령 창(CommandPanel)이 맡는다: 여기 버튼은 그 창의 버튼을 대신 눌러 주고, 확인 창은 도크 위에 뜬다.
 * 계기·알림 기록·임무 표 같은 자세한 것은 「자세히」를 눌렀을 때만 오른쪽에 나온다.
 */
import { groupMembers, vehicleName, type VehicleEntry } from '../core/store';
import { batteryLevel } from '../core/alerts';
import { voltText } from '../core/battery';
import type { FlightMode, VehicleCommand } from '../core/types';
import { formatDistance, h, setText, type PanelContext } from './Panel';

const ICON: Record<string, string> = {
  alt: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  speed: '<path d="M4 12h14M13 6l6 6-6 6"/>',
  batt: '<rect x="3" y="8" width="16" height="9" rx="2"/><path d="M21 11v3"/>',
  home: '<path d="M4 11l8-7 8 7M6 10v9h12v-9"/>',
  gps: '<circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>',
  takeoff: '<path d="M12 20V6M6 12l6-6 6 6M5 22h14"/>',
  hold: '<path d="M9 5v14M15 5v14"/>',
  rtl: '<path d="M4 11l8-7 8 7M6 10v9h12v-9M10 19v-5h4v5"/>',
  land: '<path d="M12 3v13M6 10l6 6 6-6M5 21h14"/>',
  goto: '<path d="M12 21s7-6.2 7-11.5A7 7 0 0 0 5 9.5C5 14.800 12 21 12 21z"/><circle cx="12" cy="9.500" r="2.500"/>',
  start: '<path d="M7 4l12 8-12 8z"/>',
  plan: '<path d="M5 18l4-10 5 7 5-11"/><circle cx="5" cy="18" r="1.500"/><circle cx="19" cy="4" r="1.500"/>',
  disarm: '<path d="M12 3v8M6.300 7.200a8 8 0 1 0 11.400 0"/>',
  detail: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M14 4v16"/>',
  follow: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  check: '<path d="M12 3l8 3v6c0 4.500-3.200 7.800-8 9-4.800-1.200-8-4.500-8-9V6z"/><path d="M8.500 12l2.500 2.500 4.500-5"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.900 4.900l2.100 2.100M17 17l2.100 2.100M4.900 19.100L7 17M17 7l2.100-2.100"/>',
  kill: '<path d="M7.900 3h8.200L21 7.900v8.200L16.100 21H7.900L3 16.100V7.900z"/><path d="M9 9l6 6M15 9l-6 6"/>',
  pop: '<rect x="3" y="5" width="13" height="10" rx="2"/><path d="M19 9v10H8"/>',
  twin: '<path d="M12 3l8 4.500v9L12 21l-8-4.500v-9z"/><path d="M4 7.500l8 4.500 8-4.500M12 12v9"/>',
  search: '<circle cx="11" cy="11" r="6.500"/><path d="M16 16l5 5"/>',
  all: '<circle cx="7" cy="8" r="2.500"/><circle cx="17" cy="8" r="2.500"/><circle cx="12" cy="16" r="2.500"/>',
};
const svg = (name: string): string => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICON[name]}</svg>`;

interface Action {
  /** 명령 창에서 대신 누를 버튼 */
  find: () => HTMLButtonElement | null;
  icon: string;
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

  // ----- 누르면 바로 바꾸는 것: 모드 · 높이 · 속도 -----
  const pop = h('div', 'dock-pop');
  status.append(pop);
  let popFor = '';
  const closePop = (): void => { popFor = ''; pop.classList.remove('open'); };
  const targetsNow = (): VehicleEntry[] => {
    const state = ctx.store.state;
    if (state.groupAll) return groupMembers(state);
    const one = ctx.store.selected;
    return one?.frame ? [one] : [];
  };
  const send = (make: (v: VehicleEntry) => VehicleCommand, label: string): void => {
    const list = targetsNow();
    closePop();
    if (!list.length) return;
    void Promise.all(list.map((v) => ctx.session.command(v.info.sysId, make(v)))).then((results) => {
      const bad = results.filter((r) => !r.ok);
      flash(bad.length ? `${label} 거부 ${bad.length}/${list.length}${bad[0].message ? ` · ${bad[0].message}` : ''}` : `${label} ✓`, bad.length > 0);
    });
  };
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
  const MODES: FlightMode[] = ['LOITER', 'GUIDED', 'AUTO', 'BRAKE', 'RTL', 'LAND', 'ALT_HOLD', 'STABILIZE'];
  function openPop(kind: 'mode' | 'alt' | 'speed', anchor: HTMLElement): void {
    if (popFor === kind) return closePop();
    const one = targetsNow()[0];
    if (!one?.frame) return;
    popFor = kind;
    pop.replaceChildren();
    if (kind === 'mode') {
      pop.className = 'dock-pop modes open';
      for (const m of MODES) {
        const b = h('button', `dock-mode${one.frame.mode === m ? ' on' : ''}${MANUAL_MODES.has(m) ? ' manual' : ''}`, m);
        if (MANUAL_MODES.has(m)) b.title = '조종기로 직접 조종하는 모드 · 두 번 눌러야 들어갑니다';
        let armed = false;
        b.addEventListener('click', () => {
          if (MANUAL_MODES.has(m) && !armed) { armed = true; b.classList.add('armed'); setText(b, `${m} ?`); return; }
          send(() => ({ type: 'SET_MODE', mode: m }), m);
        });
        pop.append(b);
      }
    } else {
      pop.className = 'dock-pop step open';
      const isAlt = kind === 'alt';
      let value = Math.round(isAlt ? one.frame.altRelM : Math.max(1, one.frame.groundSpeedMs));
      const min = isAlt ? 5 : 1;
      const max = isAlt ? 120 : 25;
      const step = isAlt ? 5 : 1;
      const out = h('b', 'dock-step-value');
      const show = (): void => setText(out, `${value} ${isAlt ? 'm' : 'm/s'}`);
      const down = h('button', 'dock-step', '−');
      const up = h('button', 'dock-step', '+');
      const go = h('button', 'dock-step go', '✓');
      down.addEventListener('click', () => { value = Math.max(min, value - step); show(); });
      up.addEventListener('click', () => { value = Math.min(max, value + step); show(); });
      go.addEventListener('click', () => send(() => (isAlt ? { type: 'CHANGE_ALT', altRelM: value } : { type: 'CHANGE_SPEED', speedMs: value }), isAlt ? `높이 ${value} m` : `속도 ${value} m/s`));
      show();
      pop.append(down, out, up, go);
    }
    const a = anchor.getBoundingClientRect();
    const d = el.getBoundingClientRect();
    pop.style.left = `${a.left - d.left + a.width / 2}px`;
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
  window.addEventListener('mousedown', (e) => { if (popFor && !status.contains(e.target as Node)) closePop(); });

  const byClass = (c: string) => () => document.querySelector<HTMLButtonElement>(`.command-panel .command.${c}`);
  const byText = (t: string) => () => [...document.querySelectorAll<HTMLButtonElement>('.command-panel .command-row .command')].find((b) => (b.textContent ?? '').includes(t)) ?? null;
  const list: Action[] = [
    { find: byClass('c-takeoff'), icon: 'takeoff', tip: '이륙', tone: 'go' },
    { find: byText('임무 시작'), icon: 'start', tip: '임무 시작', tone: 'go' },
    { find: byClass('c-hold'), icon: 'hold', tip: '일시 정지 (Space)' },
    { find: byText('지점 이동'), icon: 'goto', tip: '지점 이동' },
    { find: byClass('c-rtl'), icon: 'rtl', tip: '복귀', tone: 'warn' },
    { find: byClass('c-land'), icon: 'land', tip: '착륙', tone: 'ok' },
    { find: byText('시동 끄기'), icon: 'disarm', tip: '시동 끄기', tone: 'danger' },
    { find: byText('임무 계획'), icon: 'plan', tip: '임무 만들기', always: true },
  ];
  const buttons = list.map((a) => {
    const b = h('button', `dock-act${a.tone ? ` ${a.tone}` : ''}`);
    b.innerHTML = svg(a.icon);
    b.title = a.tip;
    b.setAttribute('aria-label', a.tip);
    b.addEventListener('click', () => a.find()?.click());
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
    kill.classList.add('holding');
    killTimer = window.setTimeout(() => { killOff(); send(() => ({ type: 'EMERGENCY_STOP' }), '비상 정지'); }, 1000);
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
    fleet.innerHTML = `<div class="dock-fleet-top">${all}${multi}</div><div class="dock-fleet-grid" style="grid-template-columns: repeat(${Math.min(10, Math.max(1, list.length))}, 38px)">${cells.join('')}</div>`;
  }
  fleet.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('[data-multi]')) { fleetMulti = !fleetMulti; drawFleet(); return; }
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-all],[data-id]');
    if (!t) return;
    const id = t.dataset.id ? Number(t.dataset.id) : null;
    const add = (e as MouseEvent).ctrlKey || (e as MouseEvent).shiftKey || fleetMulti;
    ctx.store.update((s) => {
      if (id === null) { s.groupIds = null; s.groupAll = !(s.groupAll && !s.groupIds); return; }
      if (!add) { s.selectedSysId = id; s.groupAll = false; s.groupIds = null; return; }
      // 여러 대 고르기: 누를 때마다 묶음에 넣고 뺀다
      const cur = new Set(s.groupAll ? groupMembers(s).map((v) => v.info.sysId) : s.selectedSysId !== null ? [s.selectedSysId] : []);
      if (cur.has(id)) cur.delete(id); else cur.add(id);
      const ids = [...cur].sort((a, b) => a - b);
      if (ids.length <= 1) { s.groupAll = false; s.groupIds = null; if (ids.length) s.selectedSysId = ids[0]; } else { s.groupAll = true; s.groupIds = ids; }
    });
    if (id !== null && !add) fleet.classList.remove('open');
  });
  who.addEventListener('click', () => {
    if (Object.keys(ctx.store.state.vehicles).length < 2) return;
    closePop();
    if (fleet.classList.toggle('open')) drawFleet();
  });
  window.addEventListener('mousedown', (e) => { if (!status.contains(e.target as Node)) fleet.classList.remove('open'); });
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') fleet.classList.remove('open'); });

  function render(): void {
    const state = ctx.store.state;
    const entry = ctx.store.selected;
    const count = Object.keys(state.vehicles).length;
    const f = entry?.frame;
    who.innerHTML = state.groupAll ? `${svg('all')}<b>${groupMembers(state).length}</b>` : `<b>${entry ? vehicleName(entry.info.sysId).replace(/[^0-9]/g, '') || '1' : '—'}</b>`;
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
    setText(home, entry && entry.homeDistanceM !== null ? formatDistance(entry.homeDistanceM) : '—');
    // 명령 창이 제 버튼을 켜고 끈 다음에 따라 한다
    queueMicrotask(sync);
    if (fleet.classList.contains('open')) drawFleet();
  }
  function sync(): void {
    syncTools();
    list.forEach((a, i) => {
      const real = a.find();
      const off = !real || real.disabled;
      buttons[i].disabled = off;
      buttons[i].hidden = off && !a.always;
      buttons[i].classList.toggle('on', !!real && real.classList.contains('active'));
    });
  }
  ctx.store.subscribe(render);
  render();
  window.setInterval(sync, 500);
}
