/**
 * 임무 창의 경유점 표. 높이와 머무는 시간을 바로 고치고, 줄을 누르면 지도에서 그 점을 고른다.
 * 고치는 일은 지도의 경로 편집(PathEditor)에 넘긴다: 되돌리기와 높이 맞추기를 함께 쓴다.
 */
import { holdOf, canRemove, finishOf, removeItem, setFinish, setItemAlt, setItemHold, shiftAlt, type Finish } from '../mission/edit';
import type { Mission } from '../core/types';
import { emit, h, on, setText, type PanelContext } from './Panel';
import { svg } from './icons';
import { pathSubject } from './pathSubject';

export function createPathTable(ctx: PanelContext): { el: HTMLDetailsElement; render(): void } {
  const el = h('details', 'path-table hide-on-pick');
  const summary = h('summary');
  const tools = h('div', 'path-tools');
  const list = h('div', 'path-rows');
  el.append(summary, tools, list);

  const edit = (make: (m: Mission) => Mission): void => emit(ctx.bus, 'path-edit', { make });
  const all = h('span', 'path-shift');
  for (const by of [-5, 5]) {
    const b = h('button', '', by < 0 ? '−5' : '+5');
    b.setAttribute('aria-label', `모든 높이 ${by > 0 ? '+' : ''}${by} m`);
    b.addEventListener('click', () => edit((m) => shiftAlt(m, by)));
    all.append(b);
  }
  all.prepend(h('span', '', '전체 높이'));
  const finish = h('span', 'path-finish');
  const FINISH: Array<[Finish, string]> = [['RTL', '복귀'], ['LAND', '착륙'], ['HOLD', '대기']];
  const finishButtons = FINISH.map(([kind, text]) => {
    const b = h('button', '', text);
    b.title = kind === 'RTL' ? '끝나면 이륙 지점으로' : kind === 'LAND' ? '끝나면 마지막 자리에 착륙' : '끝나면 마지막 자리에서 기다림';
    b.addEventListener('click', () => edit((m) => setFinish(m, kind)));
    finish.append(b);
    return [kind, b] as const;
  });
  finish.prepend(h('span', '', '끝나면'));
  tools.append(all, finish);

  let picked: number | null = null;
  let key = '';
  function render(): void {
    const s = pathSubject(ctx);
    el.hidden = !s;
    if (!s) { key = ''; return; }
    const { mission } = s;
    const count = mission.items.filter((it) => it.kind === 'WAYPOINT').length;
    setText(summary, `경유점 ${count}`);
    if (!el.open) return;
    const next = `${s.sysId}|${mission.createdAtMs}|${mission.items.length}|${s.from}`;
    if (next === key) return;
    key = next;
    const end = finishOf(mission);
    finish.hidden = end === null;
    for (const [kind, b] of finishButtons) b.classList.toggle('on', kind === end);
    // 다시 그려도 치던 칸에 머문다
    const focus = document.activeElement as HTMLElement | null;
    const at = focus && list.contains(focus) ? focus.dataset.at : undefined;
    list.replaceChildren();
    mission.items.forEach((it, i) => {
      const row = h('div', `path-row${i === picked ? ' on' : ''}`);
      row.dataset.index = String(i);
      const name = it.kind === 'TAKEOFF' ? '이륙' : it.kind === 'RTL' ? '복귀' : it.kind === 'LAND' ? '착륙' : it.kind === 'JUMP' ? `${(it.jumpTo ?? 0) + 1}번으로 ${it.repeat === -1 ? '계속' : `${it.repeat ?? 0}회`}` : it.kind === 'OTHER' ? '장비 명령' : '';
      row.append(h('b', '', String(i + 1)));
      const number = (value: number, unit: string, label: string, min: number, max: number, set: (m: Mission, v: number) => Mission): HTMLElement => {
        const wrap = h('label', 'path-cell');
        const input = h('input');
        input.type = 'number';
        input.min = String(min);
        input.max = String(max);
        input.value = String(value);
        input.dataset.at = `${i}:${unit}`;
        input.setAttribute('aria-label', `${i + 1}번 ${label}`);
        input.addEventListener('change', () => {
          const v = Number(input.value);
          if (input.value === '' || !Number.isFinite(v)) { input.value = String(value); return; }
          edit((m) => set(m, v));
        });
        wrap.append(input, unit);
        return wrap;
      };
      const flown = it.kind === 'WAYPOINT' || it.kind === 'TAKEOFF';
      row.append(flown ? number(Math.round(it.altRelM), 'm', '높이', 5, 500, (m, v) => setItemAlt(m, i, v)) : h('span', 'path-name', name));
      if (it.kind === 'WAYPOINT' && (it.raw?.command ?? 16) === 16) row.append(number(holdOf(it), '초', '머무는 시간', 0, 600, (m, v) => setItemHold(m, i, v)));
      else if (it.kind === 'WAYPOINT' && it.raw?.command === 94) row.append(h('span', 'path-name', '짐 내려놓기'));
      else if (flown) row.append(h('span', 'path-name', name));
      if (canRemove(mission, i)) {
        const del = h('button', 'path-del');
        del.innerHTML = svg('trash', 15);
        del.setAttribute('aria-label', `${i + 1}번 지우기`);
        del.addEventListener('click', (e) => { e.stopPropagation(); emit(ctx.bus, 'path-edit', { make: (m: Mission) => removeItem(m, i), removed: i }); });
        row.append(del);
      }
      if (flown || it.kind === 'LAND') row.addEventListener('click', (e) => { if (!(e.target as HTMLElement).closest('input')) emit(ctx.bus, 'path-pick', i); });
      list.append(row);
    });
    if (at) (list.querySelector(`[data-at="${at}"]`) as HTMLInputElement | null)?.focus();
  }
  // 지도에서 고른 점을 표에서도 밝힌다
  on<number | null>(ctx.bus, 'path-picked', (i) => {
    if (i === picked) return;
    picked = i;
    for (const row of list.children) {
      const mine = Number((row as HTMLElement).dataset.index) === i;
      row.classList.toggle('on', mine);
      if (mine) (row as HTMLElement).scrollIntoView({ block: 'nearest' });
    }
  });
  el.addEventListener('toggle', () => { key = ''; render(); });
  return { el, render };
}
