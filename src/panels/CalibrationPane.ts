/**
 * 보정 화면: 가속도계 6면 · 나침반 · 조종기 · ESC. 한 번에 한 걸음씩, 그림을 보며 따라 한다.
 * 값은 기체가 알려 오는 것(setup 이벤트)만 보여 준다.
 */
import type { CommandResult, SetupLive, VehicleCommand } from '../core/types';
import { addRc, rcParams, RC_MOVED, type RcSpan } from '../core/rcCal';
import { vehicleName } from '../core/store';
import { h, setText, type PanelContext } from './Panel';

const ACCEL_OK = 16777215;
const ACCEL_FAIL = 16777216;
/** 기체가 요구하는 자세 (번호는 MAVLink 의 것). 기울기는 그림을 돌릴 각도 */
const POSES: Array<{ text: string; view: 'back' | 'side'; turn: number }> = [
  { text: '바닥에 바로', view: 'side', turn: 0 },
  { text: '왼쪽이 바닥으로', view: 'back', turn: -90 },
  { text: '오른쪽이 바닥으로', view: 'back', turn: 90 },
  { text: '앞이 바닥으로', view: 'side', turn: 90 },
  { text: '앞이 하늘로', view: 'side', turn: -90 },
  { text: '뒤집어서', view: 'side', turn: 180 },
];
const drawing = (view: 'back' | 'side', turn: number): string => `<svg viewBox="0 0 200 130" class="cal-pose">
  <line x1="20" y1="122" x2="180" y2="122" class="ground"/>
  <g transform="translate(100 ${turn === 0 ? 89 : turn === 180 ? 102 : 64}) rotate(${turn}) scale(0.85)">
    <rect x="-52" y="-4" width="104" height="8" rx="4"/><rect x="-20" y="-14" width="40" height="24" rx="8"/>
    <path d="M-12 10 L-20 34 M12 10 L20 34" class="leg"/>
    <path d="M-48 -4 V-18 M48 -4 V-18 M-66 -18 H-30 M30 -18 H66" class="leg"/>
    ${view === 'side' ? '<circle cx="14" cy="-2" r="5" class="nose"/><path d="M60 0 h14 m-5 -5 l5 5 l-5 5" class="nose-line"/>' : ''}
  </g></svg>`;

export interface CalibrationPane {
  el: HTMLElement;
  /** 다른 기체를 고르거나 시동이 걸리면 부른다 */
  update(sysId: number | null, armed: boolean): void;
}

export function createCalibration(ctx: PanelContext, say: (text: string, kind: 'ok' | 'fail' | 'wait') => void): CalibrationPane {
  const el = h('div', 'cal');
  let sysId: number | null = null;
  let armed = false;
  const buttons: HTMLButtonElement[] = [];

  const card = (title: string, hint: string): { box: HTMLElement; state: HTMLElement; body: HTMLElement; go: HTMLButtonElement } => {
    const box = h('div', 'cal-card');
    const state = h('span', 'cal-state', hint);
    const go = h('button', 'tool-button', '시작');
    const body = h('div', 'cal-body');
    const head = h('div', 'cal-head');
    head.append(h('span', 'cal-title', title), state, go);
    box.append(head, body);
    el.append(box);
    buttons.push(go);
    return { box, state, body, go };
  };
  const send = async (label: string, command: VehicleCommand): Promise<CommandResult> => {
    if (sysId === null) return { ok: false };
    const r = await ctx.session.command(sysId, command);
    if (!r.ok) say(`${label}: ${r.message ?? '기체가 응답하지 않음'}`, 'fail');
    return r;
  };

  // ───── 가속도계 6면 ─────
  const accel = card('가속도계', '여섯 자세');
  let accelStep = 0;
  const accelReset = (text: string): void => { accelStep = 0; accel.body.replaceChildren(); setText(accel.state, text); setText(accel.go, '시작'); };
  function accelShow(step: number): void {
    accelStep = step;
    const pose = POSES[step - 1];
    setText(accel.state, `${step} / 6`);
    setText(accel.go, '그만');
    const next = h('button', 'tool-button active', '이렇게 놓았음');
    next.addEventListener('click', () => {
      next.disabled = true;
      setText(next, '재는 중 · 움직이지 마세요');
      const at = step;
      void send('가속도계 보정', { type: 'ACCEL_POS', position: step });
      // 기체가 다음 자세를 부르지 않으면 다시 누를 수 있게 한다
      setTimeout(() => { if (accelStep === at && next.isConnected) { next.disabled = false; setText(next, '이렇게 놓았음'); } }, 8000);
    });
    const art = h('div', 'cal-art');
    art.innerHTML = drawing(pose.view, pose.turn);
    const side = h('div', 'cal-side');
    side.append(h('div', 'cal-big', pose.text), h('div', 'cal-state', pose.view === 'side' ? '옆에서 본 모습 · 주황색이 앞' : '뒤에서 본 모습'), next);
    accel.body.replaceChildren(art, side);
  }
  accel.go.addEventListener('click', () => {
    if (accelStep) return accelReset('멈춤 · 기체를 재시작하면 원래대로 돌아감');
    setText(accel.state, '기체를 부르는 중…');
    void send('가속도계 보정', { type: 'CALIBRATE', what: 'accel' }).then((r) => { if (!r.ok) accelReset('시작하지 못함'); });
  });

  // ───── 나침반 ─────
  const mag = card('나침반', '들고 모든 방향으로 돌리기');
  let magOn = false;
  const magBars = new Map<number, { fill: HTMLElement; text: HTMLElement; done: boolean; ok: boolean; saved: boolean }>();
  const magReset = (text: string): void => { magOn = false; setText(mag.state, text); setText(mag.go, '시작'); };
  mag.go.addEventListener('click', () => {
    if (magOn) { void send('나침반 보정', { type: 'CALIBRATE', what: 'compass-cancel' }); mag.body.replaceChildren(); magReset('멈춤'); return; }
    magBars.clear();
    mag.body.replaceChildren();
    magOn = true;
    setText(mag.go, '그만');
    setText(mag.state, '천천히 모든 방향으로 돌리세요');
    void send('나침반 보정', { type: 'CALIBRATE', what: 'compass-start-auto' }).then((r) => { if (!r.ok) magReset('시작하지 못함'); });
  });
  function magShow(m: NonNullable<SetupLive['mag']>): void {
    if (!magOn) return;
    let b = magBars.get(m.compass);
    if (!b) {
      const row = h('div', 'cal-bar');
      const track = h('span', 'cal-track');
      const fill = h('i');
      const text = h('span', 'cal-num');
      track.append(fill);
      row.append(h('span', 'cal-name', `나침반 ${m.compass + 1}`), track, text);
      mag.body.append(row);
      b = { fill, text, done: false, ok: false, saved: false };
      magBars.set(m.compass, b);
    }
    if (b.done && !m.done) return;
    b.done = m.done;
    b.ok = m.ok;
    b.saved = m.autosaved;
    b.fill.style.width = `${m.pct}%`;
    b.fill.className = m.done ? (m.ok ? 'ok' : 'bad') : '';
    setText(b.text, m.done ? (m.ok ? '됨' : '실패') : `${m.pct} %`);
    const all = [...magBars.values()];
    if (!all.every((x) => x.done)) return;
    if (!all.every((x) => x.ok)) return magReset('실패 · 쇠붙이와 차에서 떨어져 다시');
    if (all.every((x) => x.saved)) magReset('됨 · 기체를 재시작하세요');
    else void send('나침반 보정 저장', { type: 'CALIBRATE', what: 'compass-accept' }).then((r) => magReset(r.ok ? '됨 · 기체를 재시작하세요' : '저장하지 못함'));
  }

  // ───── 조종기 ─────
  const rc = card('조종기', '스틱 끝값');
  let spans: RcSpan[] | null = null;
  let heard: number[] = [];
  let sticks = { roll: 1, pitch: 2, throttle: 3, yaw: 4 };
  let savingRc = false;
  const rcBars: Array<{ row: HTMLElement; span: HTMLElement; dot: HTMLElement; num: HTMLElement; name: HTMLElement }> = [];
  const rcHint = h('div', 'cal-hint');
  const rcList = h('div', 'cal-rc');
  const rcSave = h('button', 'tool-button active', '저장');
  const at = (v: number): number => Math.max(0, Math.min(100, (v - 900) / 12));
  const rcReset = (text: string): void => { spans = null; rc.body.replaceChildren(); setText(rc.state, text); setText(rc.go, '시작'); };
  function rcDraw(): void {
    if (!spans) return;
    const names: Record<number, string> = { [sticks.roll]: '롤', [sticks.pitch]: '피치', [sticks.throttle]: '스로틀', [sticks.yaw]: '요' };
    spans.forEach((s, i) => {
      let b = rcBars[i];
      if (!b) {
        const row = h('div', 'cal-bar');
        const track = h('span', 'cal-track rc');
        b = { row, span: h('i'), dot: h('b'), num: h('span', 'cal-num'), name: h('span', 'cal-name') };
        track.append(b.span, b.dot);
        row.append(b.name, track, b.num);
        rcBars[i] = b;
      }
      if (b.row.parentElement !== rcList) rcList.append(b.row);
      b.row.hidden = s.max === 0;
      setText(b.name, names[i + 1] ?? `${i + 1}번`);
      b.span.style.left = `${at(s.min)}%`;
      b.span.style.width = `${at(s.max) - at(s.min)}%`;
      b.span.className = s.max - s.min >= RC_MOVED ? 'ok' : '';
      b.dot.style.left = `${at(s.now)}%`;
      setText(b.num, `${s.min}–${s.max}`);
    });
    if (savingRc) return;
    const quiet = !spans.some((s) => s.max); // 값이 바뀔 때만 오므로, 처음에는 스틱을 움직여야 보인다
    const { problem } = rcParams(spans, sticks);
    setText(rcHint, quiet ? '조종기를 켜고 스틱을 움직이세요' : problem || '다 됐습니다');
    rcSave.disabled = quiet || !!problem;
  }
  rc.go.addEventListener('click', () => {
    if (spans) return rcReset('멈춤');
    const id = sysId;
    if (id === null) return;
    spans = addRc([], heard);
    savingRc = false;
    rcBars.length = 0;
    rcList.replaceChildren();
    rc.body.replaceChildren(rcList, rcHint, rcSave);
    setText(rc.go, '그만');
    setText(rc.state, '모든 스틱을 끝까지 돌리세요');
    rcDraw();
    void ctx.session.getParams(id, ['RCMAP_ROLL', 'RCMAP_PITCH', 'RCMAP_THROTTLE', 'RCMAP_YAW']).then((r) => {
      const v = r.values ?? {};
      sticks = { roll: v.RCMAP_ROLL || 1, pitch: v.RCMAP_PITCH || 2, throttle: v.RCMAP_THROTTLE || 3, yaw: v.RCMAP_YAW || 4 };
      rcDraw();
    });
  });
  rcSave.addEventListener('click', () => {
    const id = sysId;
    if (!spans || id === null || savingRc) return;
    const { values, problem } = rcParams(spans, sticks);
    if (problem) return;
    savingRc = true;
    rcSave.disabled = true;
    void (async () => {
      const failed: string[] = [];
      for (let i = 0; i < values.length; i += 1) {
        setText(rcHint, `기체에 쓰는 중 ${i + 1} / ${values.length}`);
        if (sysId !== id || armed) { failed.push('중단'); break; }
        if (!(await ctx.session.setParam(id, values[i][0], values[i][1])).ok) failed.push(values[i][0]);
      }
      savingRc = false;
      if (sysId !== id) return;
      if (failed.length) { rcDraw(); say(`조종기 보정: 쓰지 못한 값 ${failed.slice(0, 4).join(', ')} — 다시 저장하세요`, 'fail'); } else rcReset('됨');
    })();
  });

  // ───── ESC ─────
  const esc = card('ESC', '출력 범위');
  let escStep = 0;
  const ESC_STEPS = [
    { text: '프로펠러를 모두 떼세요', button: '모두 뗐음' },
    { text: '배터리와 USB 를 모두 뽑으세요', button: '뽑았음' },
    { text: '배터리만 꽂고 긴 소리가 날 때까지 기다린 뒤 다시 뽑으세요', button: '들었음' },
  ];
  function escShow(): void {
    if (!escStep) { esc.body.replaceChildren(); setText(esc.go, '시작'); return; }
    const s = ESC_STEPS[escStep - 1];
    setText(esc.go, '그만');
    setText(esc.state, `${escStep} / 3`);
    const next = h('button', `tool-button ${escStep === 1 ? 'warn' : 'active'}`, s.button);
    next.addEventListener('click', () => {
      const id = sysId;
      if (id === null) return;
      if (escStep !== 1) { escStep = escStep === 3 ? 0 : escStep + 1; escShow(); if (!escStep) setText(esc.state, '됨 · 모터 시험으로 확인하세요'); return; }
      if (!window.confirm(`${vehicleName(id)} · 다음에 배터리를 꽂으면 모터 출력이 최대로 나갑니다. 프로펠러를 모두 떼었습니까?`)) return;
      next.disabled = true;
      void ctx.session.setParam(id, 'ESC_CALIBRATION', 3).then((r) => {
        if (r.ok) escStep = 2;
        else say(`ESC 보정: ${r.message ?? '이 기체는 지원하지 않음'}`, 'fail');
        escShow();
      });
    });
    const side = h('div', 'cal-side wide');
    side.append(h('div', 'cal-big', s.text), next);
    esc.body.replaceChildren(side);
  }
  esc.go.addEventListener('click', () => {
    if (!escStep) { escStep = 1; return escShow(); }
    const set = escStep > 1;
    escStep = 0;
    escShow();
    setText(esc.state, '멈춤');
    // 걸어 둔 것을 풀지 않으면 다음에 배터리를 꽂을 때 모터가 돈다
    const id = sysId;
    if (set && id !== null) void ctx.session.setParam(id, 'ESC_CALIBRATION', 0).then((r) => { if (!r.ok) { setText(esc.state, '풀지 못함'); say('ESC 보정이 아직 걸려 있습니다. 프로펠러를 단 채 배터리를 꽂지 마세요. 전체 파라미터에서 ESC_CALIBRATION 을 0 으로 바꾸세요.', 'fail'); } });
  });

  ctx.session.setupListeners.add((id, live) => {
    if (id !== sysId) return;
    if (live.rc) { heard = live.rc; if (spans && !savingRc) { spans = addRc(spans, live.rc); rcDraw(); } }
    if (live.mag) magShow(live.mag);
    if (live.accelPos !== undefined) {
      if (live.accelPos === ACCEL_OK) accelReset('됨 · 기체를 재시작하세요');
      else if (live.accelPos === ACCEL_FAIL) accelReset('실패 · 다시 하세요');
      else if (live.accelPos >= 1 && live.accelPos <= 6 && live.accelPos !== accelStep) accelShow(live.accelPos);
    }
  });

  return {
    el,
    update(id, isArmed) {
      if (id !== sysId) {
        if (escStep > 1 && sysId !== null) window.alert(`${vehicleName(sysId)} 에 ESC 보정이 걸려 있습니다. 끝내거나 풀기 전에는 프로펠러를 단 채 배터리를 꽂지 마세요.`);
        escStep = 0;
        sysId = id;
        heard = [];
        accelReset('여섯 자세');
        mag.body.replaceChildren();
        magReset('들고 모든 방향으로 돌리기');
        rcReset('스틱 끝값');
        escShow();
        setText(esc.state, '출력 범위');
      }
      armed = isArmed;
      for (const b of buttons) b.disabled = isArmed;
    },
  };
}
