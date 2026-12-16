/**
 * ⑥ 명령 버튼. 늘 같은 자리.
 *  - 어느 기체에 보내는지 항상 표시 (여러 대일 때 다른 기체에 보내는 실수 방지)
 *  - 대상은 "선택한 한 대" 또는 "전체". 전체일 때는 대수를 버튼 위에 크게 보여 준다
 *  - 멈추기·복귀는 바로 나가고, 이륙·착륙·임무 시작·시동 끄기는 색과 확인으로 구분
 *  - 보낸 것으로 끝내지 않고 기체 응답(수락·거부 사유)을 기체별로 보여 준다
 *  - 지점 이동은 보내기 전에 가는 길의 지형을 읽어 필요한 최소 높이를 강제한다
 */
import { vehicleName, type VehicleEntry, groupMembers } from '../core/store';
import type { CommandResult, GeoPoint, VehicleCommand } from '../core/types';
import { requiredAltForLeg } from '../mission/plan';
import { checkPath, sampleLeg } from '../core/airspace';
import { emit, h, on, setText, type Panel, type PanelContext } from './Panel';
import { createMissionPanel } from './MissionPanel';

/** 전체 이륙 때 기체마다 벌리는 높이 (같은 높이로 날면 경로가 겹칠 때 부딪힌다) */
export const GROUP_ALT_STEP_M = 6;
/** 함께 이륙할 때 높이 층 수. 대수만큼 쌓으면 30대에서 +174 m 가 되어 고도 제한을 넘는다 → 4층을 돌려 쓴다 (옆자리끼리 층이 다르다) */
export const GROUP_ALT_LAYERS = 4;

interface Pending {
  /** 확인을 띄운 뒤 대상이 바뀌면 닫기 위한 표식 */
  targetKey: string;
  title: string;
  note?: string;
  run: (value: number) => Promise<CommandResult>;
  after?: (value: number) => void;
}

interface NumberInput {
  label: string;
  value: number;
  min: number;
  max: number;
}

const inAir = (v: VehicleEntry): boolean => !!v.frame && v.frame.armed && v.frame.altRelM > 1;

export function createCommandPanel(ctx: PanelContext): Panel {
  const el = h('div', 'panel card command-panel');
  const header = h('div', 'card-title', '명령');
  const target = h('span', 'card-title-value command-target');
  header.append(target);
  const scope = h('div', 'command-scope');
  const scopeOne = h('button', 'scope', '선택 기체');
  const scopeAll = h('button', 'scope', '전체');
  scopeOne.title = '숫자 키 1~9 로 기체를 고릅니다';
  scopeAll.title = '모든 기체에 함께 보냅니다 · 단축키 0';
  scope.append(scopeOne, scopeAll);
  const primary = h('div', 'command-grid');
  const secondary = h('div', 'command-row');
  const confirm = h('div', 'command-confirm');
  const result = h('div', 'command-result');
  const missionPanel = createMissionPanel(ctx);
  el.append(header, scope, primary, secondary, confirm, result);
  // 임무 창은 화면에 고정해 띄우므로 명령 창 안이 아니라 문서 바로 아래에 둔다.
  // (명령 창 카드의 배경 흐림 효과가 고정 위치의 기준을 카드로 바꿔, 오른쪽 창 영역 밖으로 나간 임무 창이 잘려 안 보였다)
  document.body.append(missionPanel.el);

  const button = (parent: HTMLElement, label: string, className: string, title: string): HTMLButtonElement => {
    const b = h('button', `command ${className}`, label);
    b.title = title;
    parent.append(b);
    return b;
  };
  const takeoff = button(primary, '이륙', 'c-takeoff', '시동을 걸고 지정한 높이까지 올라갑니다 (확인 필요) · 단축키 Shift+T');
  const hold = button(primary, '일시 정지', 'c-hold', '지금 자리에서 멈춥니다 (바로 전송) · 단축키 Space');
  const rtl = button(primary, '복귀', 'c-rtl', '이륙 지점으로 돌아옵니다 (바로 전송) · 단축키 Shift+R');
  const land = button(primary, '착륙', 'c-land', '지금 위치에 착륙합니다 (확인 필요) · 단축키 Shift+L');
  const start = button(secondary, '임무 시작', '', '기체에 올라간 임무를 시작하거나 이어서 합니다');
  const goto = button(secondary, '지점 이동', '', '지도에서 고른 지점으로 이동합니다 (한 대씩만)');
  const mission = button(secondary, '임무 계획', '', '임무 경로를 만들고 기체에 올립니다');
  const disarm = button(secondary, '시동 끄기', 'danger', '지상에서만 가능합니다');

  let pending: Pending | null = null;
  let busy = false;
  let resultTimer = 0;

  /** 지금 명령이 나갈 기체들 */
  function targets(): VehicleEntry[] {
    const state = ctx.store.state;
    if (state.groupAll) return groupMembers(state);
    const one = ctx.store.selected;
    return one?.frame ? [one] : [];
  }
  const targetKey = (): string => `${ctx.store.state.groupAll ? 'all' : 'one'}:${targets().map((v) => v.info.sysId).join(',')}`;
  const targetLabel = (list: VehicleEntry[]): string =>
    list.length === 1 ? vehicleName(list[0].info.sysId) : `전체 ${list.length}대`;

  function showResult(text: string, kind: 'ok' | 'fail' | 'wait'): void {
    setText(result, text);
    result.className = `command-result visible ${kind}`;
    window.clearTimeout(resultTimer);
    if (kind !== 'wait') resultTimer = window.setTimeout(() => { result.className = 'command-result'; }, kind === 'ok' ? 6000 : 15000);
  }

  async function send(who: string, title: string, run: () => Promise<CommandResult>): Promise<boolean> {
    busy = true;
    render();
    showResult(`${who} ← ${title} · 기체 응답 대기`, 'wait');
    const r = await run();
    busy = false;
    showResult(r.ok ? `${who} · ${title} 수락됨${r.message ? ` (${r.message})` : ''}` : `${who} · ${title} 거부: ${r.message ?? '사유 없음'}`, r.ok ? 'ok' : 'fail');
    render();
    return r.ok;
  }

  /** 여러 대에 같은 종류의 명령을 보내고 기체별 결과를 한 줄로 모은다 */
  async function sendEach(list: VehicleEntry[], make: (v: VehicleEntry, index: number) => VehicleCommand): Promise<CommandResult> {
    const results = await Promise.all(list.map((v, i) => ctx.session.command(v.info.sysId, make(v, i))));
    if (list.length === 1) return results[0];
    const failed = results
      .map((r, i) => (r.ok ? null : `${vehicleName(list[i].info.sysId)}: ${r.message ?? '사유 없음'}`))
      .filter((x): x is string => x !== null);
    if (!failed.length) return { ok: true, message: `${list.length}대 모두` };
    return { ok: false, message: `${list.length}대 중 ${failed.length}대 거부 — ${failed.join(' / ')}` };
  }

  function ask(next: Pending, input?: NumberInput): void {
    pending = next;
    confirm.textContent = '';
    confirm.append(h('div', 'confirm-title', next.title));
    if (next.note) confirm.append(h('div', 'confirm-note', next.note));
    let field: HTMLInputElement | null = null;
    if (input) {
      const label = h('label', 'confirm-input', input.label);
      field = h('input');
      field.type = 'number';
      field.min = String(input.min);
      field.max = String(input.max);
      field.value = String(input.value);
      label.append(field);
      confirm.append(label);
    }
    const row = h('div', 'confirm-buttons');
    const yes = h('button', 'command confirm-yes', '실행 ↵');
    const no = h('button', 'command', '취소 Esc');
    yes.title = 'Enter 로 실행';
    no.title = 'Esc 로 취소';
    row.append(yes, no);
    confirm.append(row);
    el.classList.add('confirming');
    no.addEventListener('click', cancel);
    yes.addEventListener('click', () => {
      if (!pending) return;
      const current = pending;
      let value = 0;
      if (field && input) {
        value = Number(field.value);
        if (!Number.isFinite(value) || value < input.min || value > input.max) {
          showResult(`${input.label}: ${input.min}~${input.max} 사이 값만 가능`, 'fail');
          return;
        }
      }
      cancel();
      const [who, ...rest] = current.title.split(' · ');
      void send(who, rest.join(' · '), () => current.run(value)).then((ok) => { if (ok) current.after?.(value); });
    });
    yes.focus();
  }

  function cancel(): void {
    pending = null;
    el.classList.remove('confirming');
    if (ctx.store.state.pickingGoto) ctx.store.update((s) => { s.pickingGoto = false; });
  }

  scopeOne.addEventListener('click', () => { cancel(); ctx.store.update((s) => { s.groupAll = false; }); });
  scopeAll.addEventListener('click', () => { cancel(); ctx.store.update((s) => { s.groupAll = true; }); });

  // 안전 쪽 명령: 확인 없이 바로
  hold.addEventListener('click', () => {
    const list = targets().filter(inAir);
    if (list.length) void send(targetLabel(list), '일시 정지', () => sendEach(list, () => ({ type: 'HOLD' })));
  });
  rtl.addEventListener('click', () => {
    const list = targets().filter((v) => inAir(v) && v.frame?.mode !== 'RTL');
    if (list.length) void send(targetLabel(list), '복귀', () => sendEach(list, () => ({ type: 'RTL' })));
  });

  land.addEventListener('click', () => {
    const list = targets().filter((v) => inAir(v) && v.frame?.mode !== 'LAND');
    if (!list.length) return;
    ask({
      targetKey: targetKey(), title: `${targetLabel(list)} · 지금 위치에 착륙`,
      note: '아래 지면이 착륙할 수 있는 곳인지 확인하세요.',
      run: () => sendEach(list, () => ({ type: 'LAND' })),
    });
  });
  takeoff.addEventListener('click', () => {
    const list = targets().filter((v) => !inAir(v));
    if (!list.length) return;
    const many = list.length > 1;
    ask({
      targetKey: targetKey(), title: `${targetLabel(list)} · 시동 걸고 이륙`,
      note: many
        ? `높이를 ${Math.min(list.length, GROUP_ALT_LAYERS)}층으로 벌립니다 (+${GROUP_ALT_STEP_M} m 씩). 주변에 사람이 없는지 확인하세요.`
        : '주변에 사람이 없는지 확인하세요.',
      run: (value) => sendEach(list, (_v, i) => ({ type: 'TAKEOFF', altRelM: value + (i % GROUP_ALT_LAYERS) * GROUP_ALT_STEP_M })),
    }, { label: many ? '가장 낮은 기체의 높이 (m)' : '높이 (m)', value: 30, min: 3, max: 120 - (Math.min(list.length, GROUP_ALT_LAYERS) - 1) * GROUP_ALT_STEP_M });
  });
  start.addEventListener('click', () => {
    const list = targets().filter((v) => v.mission?.items.length && v.frame?.mode !== 'AUTO');
    if (!list.length) return;
    const skipped = targets().length - list.length;
    ask({
      targetKey: targetKey(), title: `${targetLabel(list)} · 임무 시작`,
      note: list.map((v) => `${vehicleName(v.info.sysId)}: ${v.mission?.items.length}개 항목`).join(' / ')
        + (skipped ? ` · 임무가 없거나 이미 수행 중인 ${skipped}대는 제외` : ''),
      run: () => sendEach(list, () => ({ type: 'START_MISSION' })),
    });
  });
  disarm.addEventListener('click', () => {
    const list = targets().filter((v) => v.frame?.armed && !inAir(v));
    if (list.length) ask({ targetKey: targetKey(), title: `${targetLabel(list)} · 시동 끄기`, run: () => sendEach(list, () => ({ type: 'DISARM' })) });
  });
  goto.addEventListener('click', () => {
    if (ctx.store.state.pickingGoto) cancel();
    else {
      cancel();
      ctx.store.update((s) => { s.pickingGoto = true; });
      showResult('지도에서 이동할 지점을 누르세요 (Esc 취소)', 'wait');
    }
  });
  mission.addEventListener('click', () => missionPanel.toggle());

  /** Esc 로 닫을 열린 창이 있으면 닫고 true. 한 번에 하나씩, 위에 뜬 것부터 */
  function closeTopWindow(): boolean {
    if (missionPanel.isOpen()) {
      missionPanel.toggle();
      return true;
    }
    const open = document.querySelector<HTMLElement>('.auto-box.open, .airspace-panel.open, .safety-panel.open, .render-panel.open, .sim-panel.open');
    if (!open) return false;
    open.classList.remove('open');
    return true;
  }
  /** 수동 조종 중이면 글자 키는 조종 키다 */
  const manualActive = (): boolean => !!document.querySelector('.manual-bar.active');

  // ----- 단축키: 숫자 = 기체 선택, 0 = 전체, Space = 일시 정지, Esc = 확인 취소 -----
  // 글자 키는 수동 조종(WASD 등)이 쓰므로 쓰지 않는다. 입력 칸에 글을 쓰는 중에는 동작하지 않는다
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (e.key === 'Escape') {
      if (pending) cancel();
      else if (!ctx.store.state.pickingGoto && !ctx.store.state.pickingPoint && !ctx.store.state.pickingRecon && !manualActive()) closeTopWindow();
      return;
    }
    // Shift+글자: 복귀(R) · 착륙(L) · 이륙(T). 이륙·착륙은 확인 단계를 열 뿐이다
    if (e.shiftKey && !manualActive()) {
      const byKey: Record<string, HTMLButtonElement> = { KeyR: rtl, KeyL: land, KeyT: takeoff };
      const b = byKey[e.code];
      if (b) {
        e.preventDefault();
        if (!b.disabled && !pending) b.click();
        return;
      }
    }
    if (e.code === 'Space') {
      if (t && t.tagName === 'BUTTON') return; // 버튼에 초점이 있으면 그 버튼을 누르는 키다
      e.preventDefault();
      if (!hold.disabled) hold.click();
      return;
    }
    if (/^[0-9]$/.test(e.key)) {
      const ids = Object.keys(ctx.store.state.vehicles).map(Number).sort((a, b) => a - b);
      if (e.key === '0') {
        if (ids.length > 1) scopeAll.click();
        return;
      }
      const id = ids[Number(e.key) - 1];
      if (id === undefined) return;
      if (ctx.store.state.groupAll) scopeOne.click();
      ctx.session.select(id);
    }
  });

  on<GeoPoint>(ctx.bus, 'goto-picked', (point) => {
    const entry = ctx.store.selected;
    const f = entry?.frame;
    if (!entry || !f) return;
    ctx.store.update((s) => { s.pickingGoto = false; });
    const home = entry.info.home;
    if (!home) {
      showResult('이륙 지점을 몰라 가는 길의 지형·건물을 점검할 수 없음. 이동 명령을 보내지 않음', 'fail');
      return;
    }
    // 공역: 가는 길이 지오펜스 밖이거나 금지 구역을 지나면 보내지 않는다
    const cruise = Math.max(5, f.altRelM);
    const air = checkPath(sampleLeg(f, cruise, point, cruise, '가는 길'), home, ctx.store.state.airspace);
    if (air.problems.length) {
      showResult(`${air.problems[0]}. 이동 명령을 보내지 않음`, 'fail');
      return;
    }
    showResult('가는 길의 지형·건물 높이를 읽는 중…', 'wait');
    void requiredAltForLeg(f, point, home, ctx.session.sampleGround).then((required) => {
      if (ctx.store.selected !== entry) return;
      if (required === null) {
        showResult('가는 길의 지형·건물 높이를 읽지 못함. 이동 명령을 보내지 않음', 'fail');
        return;
      }
      result.className = 'command-result';
      const min = Math.max(5, required);
      const fence = ctx.store.state.airspace.fence;
      if (fence.enabled && min > fence.maxAltM) {
        showResult(`가는 길을 넘으려면 ${min} m 가 필요한데 지오펜스 높이 상한은 ${fence.maxAltM} m. 이동 명령을 보내지 않음`, 'fail');
        return;
      }
      const current = Math.round(f.altRelM);
      const raise = min > current;
      ask({
        targetKey: targetKey(),
        title: `${vehicleName(entry.info.sysId)} · 고른 지점으로 이동`,
        note: raise
          ? `가는 길에 높은 지형·건물이 있음. 여유 15 m 를 지키려면 ${min} m 이상 필요 (지금 ${current} m). 먼저 올라간 뒤 이동합니다.`
          : `가는 길의 지형·건물 점검 통과 (최소 ${min} m 필요).`,
        run: (v) => ctx.session.goto(entry.info.sysId, point, v),
        after: (v) => emit(ctx.bus, 'goto-target', { ...point, altMslM: home.altMslM + entry.datumOffsetM + v }),
      }, { label: '높이 (m, 이륙 지점 기준)', value: Math.max(min, current), min, max: Math.max(120, min + 30) });
    });
  });

  function render(): void {
    const state = ctx.store.state;
    const count = Object.keys(state.vehicles).length;
    const all = state.groupAll && count > 1;
    if (state.groupAll && count <= 1) state.groupAll = false;
    scope.style.display = count > 1 ? '' : 'none';
    scopeOne.classList.toggle('active', !all);
    scopeAll.classList.toggle('active', all);
    setText(scopeAll, `전체 ${count}대`);
    const selected = ctx.store.selected;
    setText(scopeOne, selected ? vehicleName(selected.info.sysId) : '선택 기체');
    el.classList.toggle('group', all);

    const list = targets();
    const serverDown = state.server !== 'ok';
    const buttons = [hold, rtl, land, takeoff, start, goto, disarm, mission];
    if (!list.length) {
      setText(target, '대상 없음');
      for (const b of buttons) b.disabled = true;
      return;
    }
    const lost = list.filter((v) => v.link === 'lost').length;
    setText(target, `대상 ${targetLabel(list)}${lost ? ` · ${all ? `${lost}대 ` : ''}연결 끊김` : ''}`);
    target.classList.toggle('warn', lost > 0);
    const off = busy || serverDown;
    const flying = list.filter(inAir);
    hold.disabled = off || !flying.length;
    rtl.disabled = off || !flying.some((v) => v.frame?.mode !== 'RTL');
    land.disabled = off || !flying.some((v) => v.frame?.mode !== 'LAND');
    takeoff.disabled = off || flying.length === list.length;
    start.disabled = off || !list.some((v) => v.mission?.items.length && v.frame?.mode !== 'AUTO');
    setText(start, flying.length ? '임무 재개' : '임무 시작');
    goto.disabled = off || all || !flying.length;
    goto.classList.toggle('active', state.pickingGoto);
    disarm.disabled = off || !list.some((v) => v.frame?.armed && !inAir(v));
    mission.disabled = serverDown;
    if (pending && pending.targetKey !== targetKey()) cancel(); // 대상이 바뀌면 확인을 닫는다
  }
  ctx.store.subscribe(render);
  render();
  return { el };
}
