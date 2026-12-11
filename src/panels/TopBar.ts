/**
 * ① 상태 바. 늘 보는 값이 늘 같은 자리에 있다: 연결 · 모드 · 시동 · 배터리 · GPS · 신호 · 비행 시간.
 * 정상은 조용히(흰 글자), 이상은 크게(주황·빨강 바탕).
 */
import { THRESHOLDS } from '../core/alerts';
import { vehicleName } from '../core/store';
import { escapeHtml, formatDuration, h, setHtml, setText, type Panel, type PanelContext } from './Panel';

interface Item {
  root: HTMLElement;
  value: HTMLElement;
}

export function createTopBar(ctx: PanelContext): Panel {
  const el = h('div', 'panel top-bar');
  const brand = h('div', 'brand', 'GCS');
  const vehicles = h('div', 'vehicle-chips');
  const items = h('div', 'bar-items');
  const actions = h('div', 'bar-actions');
  el.append(brand, vehicles, items, actions);

  const item = (label: string): Item => {
    const root = h('div', 'bar-item');
    const value = h('div', 'bar-value', '—');
    root.append(h('div', 'bar-label', label), value);
    items.append(root);
    return { root, value };
  };
  const link = item('연결');
  const mode = item('모드');
  const armed = item('시동');
  const battery = item('배터리');
  const gps = item('GPS');
  const signal = item('신호');
  const time = item('비행 시간');

  const muteButton = h('button', 'bar-button', '소리 켬');
  const windowButton = h('button', 'bar-button', '영상 창 분리');
  windowButton.title = '두 번째 모니터용 기체 시점 창을 엽니다';
  actions.append(muteButton);
  if (ctx.windowId === 1) actions.append(windowButton);

  muteButton.addEventListener('click', () => ctx.session.setMuted(!ctx.store.state.muted));
  windowButton.addEventListener('click', () => {
    window.open('?layout=dual&window=2', 'gcs-twin-window-2', 'popup,width=1280,height=800');
    if (ctx.layoutName !== 'dual') window.location.search = '?layout=dual&window=1';
  });
  vehicles.addEventListener('click', (e) => {
    const chip = (e.target as HTMLElement).closest<HTMLElement>('[data-sysid]');
    if (chip) ctx.session.select(Number(chip.dataset.sysid));
  });

  const level = (it: Item, state: '' | 'warn' | 'bad'): void => {
    it.root.classList.toggle('warn', state === 'warn');
    it.root.classList.toggle('bad', state === 'bad');
  };

  function render(): void {
    const state = ctx.store.state;
    const list = Object.values(state.vehicles);
    // 여러 대일 때: 기체마다 모드·높이·배터리를 함께 보여 주고, 이상이 생긴 기체가 먼저 눈에 띄게 색을 바꾼다
    const many = list.length > 1;
    setHtml(vehicles, list.map((v) => {
      const id = v.info.sysId;
      const selected = id === state.selectedSysId ? ' selected' : '';
      const mine = state.alerts.filter((a) => a.active && (a.sysId === id || a.id.startsWith(`sep:${id}-`)));
      const worst = mine.some((a) => a.level === 'emergency') ? ' alert-emergency' : mine.length ? ' alert-warning' : '';
      const f = v.frame;
      const brief = many && f
        ? `<span class="chip-brief">${escapeHtml(f.mode)} · ${f.altRelM.toFixed(0)} m${f.batteryPct === null ? '' : ` · ${Math.round(f.batteryPct)}%`}</span>`
        : '';
      const tip = mine.length ? mine.map((a) => a.title).join(', ') : `${v.info.autopilot} ${v.info.vehicleType} · System ID ${id}`;
      return `<button class="chip${selected}${worst} link-${v.link}" data-sysid="${id}" title="${escapeHtml(tip)}"><span class="dot"></span>${vehicleName(id)}${brief}</button>`;
    }).join(''));
    el.classList.toggle('many', many);
    setText(muteButton, state.muted ? '소리 끔' : '소리 켬');
    muteButton.classList.toggle('active', state.muted);

    const entry = ctx.store.selected;
    const f = entry?.frame;
    const sourceLabel = state.source ? `${state.source.label.replace('MAVLink ', '')}${state.source.simulated ? ' · 모의' : ''}` : '';
    if (state.server === 'lost') {
      setText(link.value, '서버 끊김');
      level(link, 'bad');
    } else if (!entry || !f) {
      setText(link.value, state.server === 'ok' ? `${sourceLabel} · 기체 대기` : '서버 연결 중');
      level(link, 'warn');
    } else if (entry.link === 'lost') {
      setText(link.value, `끊김 ${Math.round((performance.now() - entry.frameAtMs) / 1000)}초`);
      level(link, 'bad');
    } else {
      setText(link.value, entry.link === 'stale' ? `${sourceLabel} · 지연` : sourceLabel);
      level(link, entry.link === 'stale' ? 'warn' : '');
    }
    el.classList.toggle('stale', !!entry && entry.link === 'lost');

    if (!entry || !f) {
      for (const it of [mode, armed, battery, gps, signal, time]) {
        setText(it.value, '—');
        level(it, '');
      }
      return;
    }
    setText(mode.value, f.mode);
    setText(armed.value, f.armed ? 'ARMED' : '꺼짐');
    armed.root.classList.toggle('on', f.armed);

    if (f.batteryPct === null) {
      setText(battery.value, `${f.batteryV.toFixed(1)} V`);
      level(battery, '');
    } else {
      setText(battery.value, `${f.batteryV.toFixed(1)} V · ${Math.round(f.batteryPct)}%`);
      const inAir = f.armed && f.altRelM > 1;
      const bad = f.batteryPct < THRESHOLDS.batteryCriticalPct || (inAir && entry.ret?.status === 'insufficient');
      const warn = f.batteryPct < THRESHOLDS.batteryLowPct || (inAir && entry.ret?.status === 'return-now');
      level(battery, bad ? 'bad' : warn ? 'warn' : '');
    }

    const gpsBad = f.gpsFix === 'NO_GPS' || f.gpsFix === 'NO_FIX' || f.gpsFix === '2D'
      || f.gpsSats < THRESHOLDS.gpsMinSats || f.gpsHdop > THRESHOLDS.gpsMaxHdop;
    const fixName = f.gpsFix.startsWith('RTK') ? 'RTK' : f.gpsFix === '3D' || f.gpsFix === 'DGPS' ? '3D Fix' : f.gpsFix === '2D' ? '2D' : '없음';
    setText(gps.value, `${fixName} · ${f.gpsSats}`);
    level(gps, gpsBad ? 'warn' : '');

    const weak = (f.rssiDbm !== null && f.rssiDbm < THRESHOLDS.rssiWeakDbm) || f.linkLossPct > THRESHOLDS.lossWarnPct;
    setText(signal.value, f.rssiDbm === null ? `손실 ${f.linkLossPct.toFixed(0)}%` : `${f.rssiDbm} dBm`);
    level(signal, weak ? 'warn' : '');

    setText(time.value, entry.armedSinceMs === null ? '—' : formatDuration((Date.now() - entry.armedSinceMs) / 1000));
  }
  ctx.store.subscribe(render);
  render();
  return { el };
}
