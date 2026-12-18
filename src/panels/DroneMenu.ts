/**
 * 드론을 누르면 그 옆에 뜨는 「시킬 일」.
 *  - 지금 할 수 있는 일만 보인다 (땅에 있으면 이륙, 날고 있으면 보내기·멈춤·복귀·착륙)
 *  - 비행 명령은 명령 창(CommandPanel)의 버튼을, 정찰은 지도의 「지점 고르기」를 그대로 쓴다: 확인 창과 지형·공역 점검을 건너뛰는 길을 만들지 않는다
 *  - 드론이 움직이면 따라다닌다
 */
import { groupMembers, vehicleName, type VehicleEntry } from '../core/store';
import { RECON_LABEL } from '../mission/recon';
import { commandButton, pressCommand } from './commandButtons';
import { reconSvg, svg } from './icons';
import { closeOnPressOutside, h, setText, type PanelContext } from './Panel';

export interface DroneMenu {
  /** 그 기체 옆에 연다. 무엇이 선택돼 있는지(한 대·묶음)는 부르는 쪽이 먼저 정한다 */
  open(sysId: number): void;
  close(): void;
  isOpen(): boolean;
  /** 방금 누르면서 닫힌 기체인가: 열려 있던 기체를 다시 누르면 닫히기만 한다 */
  justClosed(sysId: number): boolean;
  /** 화면을 그릴 때마다 기체 옆자리로 옮긴다 */
  follow(): void;
}

export function createDroneMenu(ctx: PanelContext, host: HTMLElement, screenOf: (sysId: number) => { x: number; y: number } | null): DroneMenu {
  const el = h('div', 'drone-menu');
  const title = h('div', 'drone-menu-title');
  const fly = h('div', 'drone-menu-row');
  const recon = h('div', 'drone-menu-row');
  el.append(title, fly, recon);
  host.append(el);
  let anchor: number | null = null;
  /** 기체의 어느 쪽에 떠 있는가 (0 오른쪽 · 1 왼쪽 · 2 위 · 3 아래). 흔들리지 않게 열 때 정하고, 자리가 모자랄 때만 다시 정한다 */
  let side = -1;

  /** 연 순간의 대상. 다른 곳에서 대상이 바뀌면 닫는다 (메뉴를 보고 누른 일이 다른 기체로 가지 않게) */
  let openedFor = '';
  const targets = (): VehicleEntry[] => {
    const group = groupMembers(ctx.store.state);
    const one = ctx.store.selected;
    return group.length ? group : one && !ctx.store.state.groupAll ? [one] : [];
  };
  const keyOf = (list: VehicleEntry[]): string => list.map((v) => v.info.sysId).join(',');

  const tile = (row: HTMLElement, icon: string, label: string, tone: string, run: () => void): { b: HTMLButtonElement; text: HTMLElement } => {
    const b = h('button', `drone-act${tone ? ` ${tone}` : ''}`);
    b.innerHTML = icon;
    const text = h('span', '', label);
    b.append(text);
    b.addEventListener('click', () => { close(); run(); });
    row.append(b);
    return { b, text };
  };

  const commands = ([
    ['takeoff', '이륙', 'go'],
    ['start', '임무 시작', 'go'],
    ['goto', '보내기', ''],
    ['hold', '멈춤', ''],
    ['rtl', '복귀', 'warn'],
    ['land', '착륙', 'ok'],
    ['disarm', '시동 끄기', 'danger'],
  ] as const).map(([key, label, tone]) => ({ key, ...tile(fly, svg(key), label, tone, () => pressCommand(key)) }));

  const path = tile(recon, reconSvg('path'), '경로 찍기', '', () => ctx.store.update((s) => { s.pickingPath = []; s.pickingRecon = null; s.pickingGoto = false; s.pickingPoint = null; }));
  const kinds = (['grid', 'orbit', 'perimeter', 'spiral'] as const).map((kind) => tile(recon, reconSvg(kind), RECON_LABEL[kind], '', () => ctx.store.update((s) => { s.pickingRecon = kind; s.pickingPath = null; s.pickingGoto = false; s.pickingPoint = null; })));

  tile(recon, reconSvg('delivery'), '수송', '', () => ctx.store.update((s) => { s.pickingRecon = 'delivery'; s.pickingPath = null; s.pickingGoto = false; s.pickingPoint = null; }));

  function render(): void {
    if (anchor === null) return;
    const state = ctx.store.state;
    const list = targets();
    if (keyOf(list) !== openedFor || !list.some((v) => v.info.sysId === anchor)) return close();
    const lost = list.filter((v) => v.link === 'lost').length;
    setText(title, `${list.length > 1 ? `${list.length}대` : vehicleName(list[0].info.sysId)}${lost ? ' · 연결 끊김' : ''}`);
    for (const c of commands) {
      const real = commandButton(c.key);
      c.b.hidden = !real || real.disabled;
      if (c.key === 'start' && real) setText(c.text, real.textContent ?? '임무 시작');
    }
    // 정찰은 이륙 지점을 알아야 경로를 만들 수 있다
    const ready = state.server === 'ok' && !lost && list.every((v) => v.info.home);
    path.b.hidden = !ready || list.length > 1;
    for (const k of kinds) k.b.hidden = !ready;
    recon.hidden = !ready;
  }

  function follow(): void {
    if (anchor === null) return;
    const at = screenOf(anchor);
    el.classList.toggle('away', !at);
    if (!at) return;
    const W = host.clientWidth;
    const H = host.clientHeight;
    const w = el.offsetWidth;
    const t = el.offsetHeight;
    const GAP = 34;
    const spots = [
      { x: at.x + GAP, y: at.y - t / 2 }, { x: at.x - GAP - w, y: at.y - t / 2 },
      { x: at.x - w / 2, y: at.y - GAP - t - 30 }, { x: at.x - w / 2, y: at.y + GAP },
    ];
    const fits = (p: { x: number; y: number }): boolean => p.x >= 8 && p.x + w <= W - 8 && p.y >= 76 && p.y + t <= H - 96;
    if (side < 0 || !fits(spots[side])) {
      // 옆에 붙어 있는 다른 기체를 가장 적게 가리는 쪽에 놓는다 (가리면 그 기체를 누를 수 없다)
      const others = Object.keys(ctx.store.state.vehicles).map(Number).filter((id) => id !== anchor).map(screenOf).filter((p) => p !== null);
      const cost = spots.map((p) => (fits(p) ? 0 : 1000) + others.filter((o) => o.x > p.x - 14 && o.x < p.x + w + 14 && o.y > p.y - 14 && o.y < p.y + t + 14).length);
      side = cost.indexOf(Math.min(...cost));
    }
    const p = spots[side];
    el.style.transform = `translate(${Math.round(Math.max(8, Math.min(W - w - 8, p.x)))}px, ${Math.round(Math.max(76, Math.min(H - t - 96, p.y)))}px)`;
  }

  function close(): void {
    anchor = null;
    el.classList.remove('open');
  }
  function open(sysId: number): void {
    // 묶음에서 뺀 기체 옆에 띄우지 않는다
    const list = targets();
    anchor = list.some((v) => v.info.sysId === sysId) ? sysId : list[0]?.info.sysId ?? null;
    if (anchor === null) return close();
    openedFor = keyOf(list);
    side = -1;
    el.classList.add('open');
    render();
    follow();
  }
  // 명령 창이 제 버튼을 켜고 끈 다음에 따라 한다
  ctx.store.subscribe(() => { if (anchor !== null) queueMicrotask(render); });
  let pressed = { id: -1, at: Number.NEGATIVE_INFINITY };
  closeOnPressOutside(el, () => anchor !== null, () => { pressed = { id: anchor!, at: performance.now() }; close(); });
  return { open, close, isOpen: () => anchor !== null, justClosed: (id) => pressed.id === id && performance.now() - pressed.at < 600, follow };
}
