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
import { MIN_CLEARANCE_M, requiredAltForLeg } from '../mission/plan';
import { detour } from '../mission/detour';
import { checkPath, nationalBlocking, NATIONAL_LABEL, nationalUnknown, sampleLeg } from '../core/airspace';
import { isFlying } from '../core/flight';
import { distanceM } from '../core/geo';
import type { CommandKey } from './commandButtons';
import { emit, escapeHtml, formatDistance, h, isTyping, on, setText, type Panel, type PanelContext } from './Panel';
import { svg } from './icons';
import { voltText } from '../core/battery';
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

const inAir = (v: VehicleEntry): boolean => isFlying(v.frame);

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

  const button = (key: CommandKey, parent: HTMLElement, label: string, className: string, title: string): HTMLButtonElement => {
    const b = h('button', `command ${className}`, label);
    b.dataset.cmd = key; // 도크·드론 메뉴·명령 입력창이 이 이름으로 찾는다 (commandButtons.ts)
    b.title = title;
    parent.append(b);
    return b;
  };
  const takeoff = button('takeoff', primary, '이륙', 'c-takeoff', '시동을 걸고 지정한 높이까지 올라갑니다 (확인 필요) · 단축키 Shift+T');
  const hold = button('hold', primary, '일시 정지', 'c-hold', '지금 자리에서 멈춥니다 (바로 전송) · 단축키 Space');
  const rtl = button('rtl', primary, '복귀', 'c-rtl', '이륙 지점으로 돌아옵니다 (바로 전송) · 단축키 Shift+R');
  const land = button('land', primary, '착륙', 'c-land', '지금 위치에 착륙합니다 (확인 필요) · 단축키 Shift+L');
  const start = button('start', secondary, '임무 시작', '', '기체에 올라간 임무를 시작하거나 이어서 합니다');
  const goto = button('goto', secondary, '지점 이동', '', '지도에서 고른 지점으로 이동합니다 (한 대씩만)');
  const mission = button('plan', secondary, '임무 계획', '', '임무 경로를 만들고 기체에 올립니다');
  const disarm = button('disarm', secondary, '시동 끄기', 'danger', '지상에서만 가능합니다');

  let pending: Pending | null = null;
  /** 응답을 기다리는 명령 수 (기체별). 다른 기체의 명령까지 막지 않는다 */
  const waiting = new Map<number, number>();
  /** 마지막으로 보낸 명령: 먼저 보낸 것의 늦은 결과가 새 결과를 덮지 않게 한다 */
  let lastSend = 0;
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
    list.length === 1 ? vehicleName(list[0].info.sysId) : `${ctx.store.state.groupIds?.length ? '묶음' : '전체'} ${list.length}대`;

  function showResult(text: string, kind: 'ok' | 'fail' | 'wait'): void {
    setText(result, text);
    result.className = `command-result visible ${kind}`;
    window.clearTimeout(resultTimer);
    if (kind !== 'wait') resultTimer = window.setTimeout(() => { result.className = 'command-result'; }, kind === 'ok' ? 6000 : 15000);
  }

  async function send(list: VehicleEntry[], title: string, run: () => Promise<CommandResult>): Promise<boolean> {
    const who = targetLabel(list);
    const mine = (lastSend += 1);
    for (const v of list) waiting.set(v.info.sysId, (waiting.get(v.info.sysId) ?? 0) + 1);
    render();
    showResult(`${who} ← ${title} · 기체 응답 대기`, 'wait');
    const r = await run().catch((err: unknown): CommandResult => ({ ok: false, message: err instanceof Error ? err.message : String(err) }));
    for (const v of list) waiting.set(v.info.sysId, (waiting.get(v.info.sysId) ?? 1) - 1);
    if (mine === lastSend) showResult(r.ok ? `${who} · ${title} 수락됨${r.message ? ` (${r.message})` : ''}` : `${who} · ${title} 거부: ${r.message ?? '사유 없음'}`, r.ok ? 'ok' : 'fail');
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
    // 머리: 무엇을(그림 + 이름) 누구에게. 글만 늘어놓지 않는다
    const [who, ...rest] = next.title.split(' · ');
    const what = rest.join(' · ') || who;
    const look = /이륙/.test(what) ? ['takeoff', 'go'] : /착륙/.test(what) ? ['land', 'warn'] : /임무/.test(what) ? ['start', 'go']
      : /시동 끄기/.test(what) ? ['disarm', 'danger'] : /복귀/.test(what) ? ['rtl', 'warn'] : ['goto', 'go'];
    const head = h('div', 'confirm-head');
    const badge = h('span', `confirm-icon ${look[1]}`);
    badge.innerHTML = svg(look[0], 22);
    const names = h('div', 'confirm-names');
    names.append(h('div', 'confirm-title', what));
    if (rest.length) names.append(h('div', 'confirm-who', who));
    head.append(badge, names);
    confirm.append(head);
    // 지금 상태: 보낼 기체들의 가장 낮은 전압 · 가장 적은 위성 수
    const list = targets().filter((v) => v.frame);
    if (list.length) {
      const facts = h('div', 'confirm-facts');
      const fact = (icon: string, label: string, value: string, bad = false): void => {
        const box = h('div', `confirm-fact${bad ? ' bad' : ''}`);
        box.innerHTML = svg(icon, 16);
        const text = h('div', 'confirm-fact-text');
        text.append(h('b', '', value), h('span', '', label));
        box.append(text);
        facts.append(box);
      };
      const volts = Math.min(...list.map((v) => v.frame!.batteryV));
      const sats = Math.min(...list.map((v) => v.frame!.gpsSats));
      fact('all', '대상', `${list.length}대`);
      fact('batt', list.length > 1 ? '가장 낮은 전압' : '전압', voltText(volts));
      fact('gps', list.length > 1 ? '가장 적은 위성' : 'GPS 위성', `${sats}개`, sats < 6);
      confirm.append(facts);
    }
    if (next.note) {
      const note = h('div', 'confirm-note');
      note.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17v.5"/></svg>';
      note.append(h('span', '', next.note));
      confirm.append(note);
    }
    let field: HTMLInputElement | null = null;
    if (input) {
      const box = h('div', 'confirm-input');
      box.append(h('span', 'confirm-input-label', input.label.replace(/\s*\(m\)$/, '')));
      const stepper = h('div', 'confirm-stepper');
      const down = h('button', 'confirm-step', '−');
      const up = h('button', 'confirm-step', '+');
      field = h('input');
      field.type = 'number';
      field.min = String(input.min);
      field.max = String(input.max);
      field.value = String(input.value);
      const f = field;
      const set = (v: number): void => { f.value = String(Math.min(input.max, Math.max(input.min, Math.round(v)))); paintPresets(); };
      down.type = 'button'; up.type = 'button';
      down.addEventListener('click', () => set(Number(f.value) - 5));
      up.addEventListener('click', () => set(Number(f.value) + 5));
      const wrap = h('label', 'confirm-number');
      wrap.append(field, h('span', '', 'm'));
      stepper.append(down, wrap, up);
      const presets = h('div', 'confirm-presets');
      const chips = [10, 30, 50, 80, 100].filter((v) => v >= input.min && v <= input.max).map((v) => {
        const c = h('button', 'confirm-preset', `${v} m`);
        c.type = 'button';
        c.addEventListener('click', () => set(v));
        presets.append(c);
        return { c, v };
      });
      function paintPresets(): void { for (const { c, v } of chips) c.classList.toggle('on', Number(f.value) === v); }
      field.addEventListener('input', paintPresets);
      paintPresets();
      box.append(stepper);
      confirm.append(box, presets);
    }
    const row = h('div', 'confirm-buttons');
    const yes = h('button', `command confirm-yes ${look[1]}`);
    yes.innerHTML = `${svg(look[0], 18)}<span>${escapeHtml(what.replace(/^지금 위치에 /, ''))}</span><kbd>Enter</kbd>`;
    const no = h('button', 'command confirm-no');
    no.innerHTML = '<span>취소</span><kbd>Esc</kbd>';
    yes.title = 'Enter 로 실행';
    no.title = 'Esc 로 취소';
    row.append(yes, no);
    confirm.append(row);
    el.classList.add('confirming');
    no.addEventListener('click', cancel);
    yes.addEventListener('click', () => {
      if (!pending) return;
      const current = pending;
      previewing = false; // 실행하면 길을 그대로 보여 둔다
      let value = 0;
      if (field && input) {
        value = Number(field.value);
        if (!Number.isFinite(value) || value < input.min || value > input.max) {
          showResult(`${input.label}: ${input.min}~${input.max} 사이 값만 가능`, 'fail');
          return;
        }
      }
      const list = targets();
      if (current.targetKey !== targetKey() || !list.length) { cancel(); return; } // 확인하는 사이 대상이 바뀌었으면 보내지 않는다
      cancel();
      void send(list, current.title.split(' · ').slice(1).join(' · '), () => current.run(value)).then((ok) => { if (ok) current.after?.(value); });
    });
    yes.focus();
  }

  /** 확인을 기다리며 지도에 돌아가는 길을 그려 두었는가 (취소하면 지운다) */
  let previewing = false;
  function cancel(): void {
    if (previewing) { previewing = false; emit(ctx.bus, 'goto-target', null); }
    pending = null;
    el.classList.remove('confirming');
    if (ctx.store.state.pickingGoto) ctx.store.update((s) => { s.pickingGoto = false; });
  }

  scopeOne.addEventListener('click', () => { cancel(); const id = ctx.store.state.selectedSysId; if (id !== null) ctx.session.select(id); });
  scopeAll.addEventListener('click', () => { cancel(); ctx.session.selectGroup(null); });

  // 안전 쪽 명령: 확인 없이 바로
  hold.addEventListener('click', () => {
    const list = targets().filter(inAir);
    if (list.length) void send(list, '일시 정지', () => sendEach(list, () => ({ type: 'HOLD' })));
  });
  rtl.addEventListener('click', () => {
    const list = targets().filter((v) => inAir(v) && v.frame?.mode !== 'RTL');
    if (list.length) void send(list, '복귀', () => sendEach(list, () => ({ type: 'RTL' })));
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
  // Space 는 초점이 어느 단추에 가 있든 「일시 정지」다. 단추에 초점이 남아 있어 그 단추가 눌리면, 멈추려다 다른 명령을 보내게 된다.
  // (날고 있지 않아 정지할 것이 없을 때만 보통처럼 초점이 있는 단추를 누른다)
  let spaceTaken = false;
  window.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || e.ctrlKey || e.altKey || e.metaKey || isTyping(e.target)) return;
    if (e.repeat) { if (spaceTaken) e.preventDefault(); return; }
    spaceTaken = !hold.disabled;
    if (!spaceTaken) return;
    e.preventDefault();
    hold.click();
  }, true);
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space' && spaceTaken) { spaceTaken = false; e.preventDefault(); } // 단추는 키를 뗄 때 눌린다
  }, true);
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
    if (isTyping(e.target)) return;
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
    if (/^[0-9]$/.test(e.key)) {
      const ids = Object.keys(ctx.store.state.vehicles).map(Number).sort((a, b) => a - b);
      if (e.key === '0') {
        if (ids.length > 1) scopeAll.click();
        return;
      }
      const id = ids[Number(e.key) - 1];
      if (id === undefined) return;
      cancel();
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
    const sysId = entry.info.sysId;
    const sample = ctx.session.samplerFor(sysId);
    /** 공역: 가는 길이 그 높이에서 지오펜스 밖이거나 금지 구역을 지나면 그 사유 */
    const airProblem = (altRelM: number): string | null =>
      checkPath(sampleLeg(entry.frame ?? f, altRelM, point, altRelM, '가는 길'), home, ctx.store.state.airspace).problems[0] ?? null;
    const readFrom: GeoPoint = { latDeg: f.latDeg, lonDeg: f.lonDeg };
    showResult('가는 길의 지형·건물 높이를 읽는 중…', 'wait');
    /** 곧장 가면 높이 상한에 걸릴 때: 옆으로 돌아가는 길을 찾아 확인을 받는다 */
    const goAround = async (capM: number, needM: number): Promise<void> => {
      showResult('높은 건물을 돌아가는 길을 찾는 중…', 'wait');
      const { fence, zones } = ctx.store.state.airspace;
      const found = await detour([readFrom, point], sample, {
        topMslM: home.altMslM + capM - MIN_CLEARANCE_M - 5, marginM: 20,
        closed: (p) => distanceM(home, p) > fence.radiusM - 10 || zones.some((z) => z.kind === 'prohibited' && distanceM(z.center, p) < z.radiusM + 10),
      });
      if (ctx.store.selected !== entry) return;
      const refuse = (why: string): void => showResult(`${why}. 이동 명령을 보내지 않음`, 'fail');
      const way = found.route;
      if (!found.changed) return refuse(`곧장 넘으려면 ${needM} m 가 필요하고(상한 ${capM} m), 돌아가는 길도 없음`);
      let min = 5, lengthM = 0;
      for (let i = 1; i < way.length; i += 1) {
        const r = await requiredAltForLeg(way[i - 1], way[i], home, sample);
        if (r === null) return refuse('돌아가는 길의 높이를 읽지 못함');
        min = Math.max(min, r);
        lengthM += distanceM(way[i - 1], way[i]);
      }
      if (ctx.store.selected !== entry) return;
      if (min > capM) return refuse(`고른 지점이 높은 건물 위 (${min} m 필요 · 상한 ${capM} m)`);
      const problemAt = (v: number): string | null => way.slice(1).map((p, i) => checkPath(sampleLeg(way[i], v, p, v, '돌아가는 길'), home, ctx.store.state.airspace).problems[0]).find(Boolean) ?? null;
      const current = Math.round((entry.frame ?? f).altRelM);
      const bad = problemAt(Math.max(min, current));
      if (bad) return refuse(bad);
      result.className = 'command-result';
      const show = (v: number): void => emit(ctx.bus, 'goto-target', { ...point, altMslM: home.altMslM + entry.datumOffsetM + v, via: way });
      const start = Math.min(Math.max(min, current), capM);
      show(start);
      const blocked = new Map(way.slice(1).flatMap((p, i) => sampleLeg(way[i], min, p, min, '')).flatMap((q) => nationalBlocking(q.point, ctx.store.state.national ?? [])).map((z) => [z.id, z]));
      previewing = true;
      ask({
        targetKey: targetKey(),
        title: `${vehicleName(sysId)} · 높은 건물을 돌아 이동`,
        note: `${formatDistance(lengthM)} · ${way.length - 2}번 꺾음 (최소 ${min} m)${[...blocked.values()].map((z) => ` · ${NATIONAL_LABEL[z.kind]} ${z.name} 안을 지남, 비행 승인 필요`).join('')}${nationalUnknown(way, ctx.store.state.nationalCells) ? ' · 국가 공역은 확인하지 못함' : ''}`,
        run: async (v) => {
          const now = problemAt(v);
          if (now) return { ok: false, message: now };
          if (entry.frame && distanceM(entry.frame, readFrom) > 10) return { ok: false, message: '기체가 움직여 길이 바뀜. 지점을 다시 고를 것' };
          return ctx.session.gotoVia(sysId, way.slice(1), v);
        },
        after: show,
      }, { label: '높이 (m, 이륙 지점 기준)', value: start, min, max: capM });
    };
    void requiredAltForLeg(readFrom, point, home, sample).then((required) => {
      if (ctx.store.selected !== entry) return;
      if (required === null) {
        showResult('가는 길의 지형·건물 높이를 읽지 못함. 이동 명령을 보내지 않음', 'fail');
        return;
      }
      result.className = 'command-result';
      const min = Math.max(5, required);
      const fence = ctx.store.state.airspace.fence;
      if (fence.enabled && min > fence.maxAltM) {
        void goAround(fence.maxAltM, min).catch(() => showResult('돌아가는 길을 계산하지 못함. 이동 명령을 보내지 않음', 'fail'));
        return;
      }
      const current = Math.round((entry.frame ?? f).altRelM);
      const raise = min > current;
      const first = airProblem(Math.max(min, current));
      if (first) {
        showResult(`${first}. 이동 명령을 보내지 않음`, 'fail');
        return;
      }
      const zones = new Map(sampleLeg(readFrom, min, point, min, '').flatMap((s) => nationalBlocking(s.point, ctx.store.state.national ?? [])).map((z) => [z.id, z]));
      const legal = [...zones.values()].map((z) => ` · ${NATIONAL_LABEL[z.kind]} ${z.name} 안을 지남, 비행 승인 필요`).join('') + (nationalUnknown([readFrom, point], ctx.store.state.nationalCells) ? ' · 국가 공역은 확인하지 못함' : '');
      ask({
        targetKey: targetKey(),
        title: `${vehicleName(entry.info.sysId)} · 고른 지점으로 이동`,
        note: raise
          ? `가는 길에 높은 지형·건물이 있음. 여유 15 m 를 지키려면 ${min} m 이상 필요 (지금 ${current} m). 먼저 올라간 뒤 이동합니다.${legal}`
          : `가는 길의 지형·건물 점검 통과 (최소 ${min} m 필요).${legal}`,
        run: async (v) => {
          // 넣은 높이에서 공역을 다시 보고, 확인하는 사이 기체가 움직였으면 지금 자리에서 가는 길도 다시 잰다
          const bad = airProblem(v);
          if (bad) return { ok: false, message: bad };
          const at = entry.frame;
          if (at && distanceM(at, readFrom) > 10) {
            const again = await requiredAltForLeg(at, point, home, sample);
            if (again === null || again > v) return { ok: false, message: again === null ? '가는 길의 높이를 다시 읽지 못함' : `기체가 움직여 가는 길이 바뀜. 지금은 ${again} m 이상 필요` };
          }
          return ctx.session.goto(sysId, point, v);
        },
        after: (v) => emit(ctx.bus, 'goto-target', { ...point, altMslM: home.altMslM + entry.datumOffsetM + v }),
      }, { label: '높이 (m, 이륙 지점 기준)', value: Math.min(Math.max(min, current), fence.enabled ? fence.maxAltM : Infinity), min, max: fence.enabled ? fence.maxAltM : Math.max(120, min + 30, current) });
    });
  });

  function render(): void {
    const state = ctx.store.state;
    const count = Object.keys(state.vehicles).length;
    const all = state.groupAll && count > 1;
    if (state.groupAll && count <= 1) { state.groupAll = false; state.groupIds = null; }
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
    // 멈춤·복귀·착륙과 새 이동은 앞선 명령의 응답을 기다리는 중에도 낼 수 있어야 한다 (올라간 뒤 이동하는 동안이 수십 초다)
    const off = serverDown;
    const busy = off || list.some((v) => (waiting.get(v.info.sysId) ?? 0) > 0);
    const flying = list.filter(inAir);
    hold.disabled = off || !flying.length;
    rtl.disabled = off || !flying.some((v) => v.frame?.mode !== 'RTL');
    land.disabled = off || !flying.some((v) => v.frame?.mode !== 'LAND');
    takeoff.disabled = busy || flying.length === list.length;
    start.disabled = busy || !list.some((v) => v.mission?.items.length && v.frame?.mode !== 'AUTO');
    setText(start, flying.length ? '임무 재개' : '임무 시작');
    goto.disabled = off || all || !flying.length;
    goto.classList.toggle('active', state.pickingGoto);
    disarm.disabled = busy || !list.some((v) => v.frame?.armed && !inAir(v));
    mission.disabled = serverDown;
    if (pending && pending.targetKey !== targetKey()) cancel(); // 대상이 바뀌면 확인을 닫는다
  }
  ctx.store.subscribe(render);
  render();
  return { el };
}
