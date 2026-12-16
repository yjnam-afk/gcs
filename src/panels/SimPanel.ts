/** 시험 주입 패널. 내장 시뮬레이션 기체가 있을 때만 보인다 (실기체에는 아무 영향 없음) */
import { vehicleName } from '../core/store';
import type { SimInjection } from '../core/types';
import { h, setText, type PanelContext } from './Panel';

export function mountSimPanel(ctx: PanelContext, parent: HTMLElement): void {
  const el = h('div', 'sim-panel');
  const toggle = h('button', 'sim-toggle', '시험 주입');
  const body = h('div', 'sim-body');
  const note = h('div', 'sim-note');
  el.append(toggle, body);
  body.append(note);
  parent.append(el);

  let radioBlocked = false;
  let lowAltitude = false;
  const inject = (injection: SimInjection): void => {
    const id = ctx.store.state.selectedSysId;
    if (id !== null) void ctx.session.inject(id, injection);
  };
  const button = (label: string, onClick: (b: HTMLButtonElement) => void): HTMLButtonElement => {
    const b = h('button', 'tool-button', label);
    b.addEventListener('click', () => onClick(b));
    body.append(b);
    return b;
  };
  button('배터리 14.5 V (낮음)', () => inject({ type: 'battery', pct: 19 }));
  button('배터리 14.1 V (위험)', () => inject({ type: 'battery', pct: 5 }));
  button('배터리 16.8 V (가득)', () => inject({ type: 'battery', pct: 100 }));
  button('무선 끊기', (b) => {
    radioBlocked = !radioBlocked;
    inject({ type: 'radioBlocked', blocked: radioBlocked });
    setText(b, radioBlocked ? '무선 다시 잇기' : '무선 끊기');
    b.classList.toggle('active', radioBlocked);
  });
  button('저고도 (지면 8 m)', (b) => {
    const f = ctx.store.selected?.frame;
    lowAltitude = !lowAltitude;
    // 보고되는 고도만 낮춘다: 지금 고도에서 지면 위 8 m 가 되도록
    inject({ type: 'altOffset', offsetM: lowAltitude && f ? -Math.max(0, (f.altAglM ?? f.altRelM) - 8) : 0 });
    setText(b, lowAltitude ? '저고도 해제' : '저고도 (지면 8 m)');
    b.classList.toggle('active', lowAltitude);
  });

  let trafficOn = false;
  button('주변 비행체 띄우기', (b) => {
    trafficOn = !trafficOn;
    // 가상의 ADS-B 보고는 첫 시뮬레이션 기체가 대신 전해 준다
    void ctx.session.inject(1, { type: 'traffic', on: trafficOn });
    setText(b, trafficOn ? '주변 비행체 끄기' : '주변 비행체 띄우기');
    b.classList.toggle('active', trafficOn);
  });

  toggle.addEventListener('click', () => el.classList.toggle('open'));
  const render = (): void => {
    const state = ctx.store.state;
    el.style.display = state.source?.simulated ? '' : 'none';
    setText(note, state.selectedSysId === null ? '' : `시뮬레이션 전용 · 대상 ${vehicleName(state.selectedSysId)}`);
  };
  ctx.store.subscribe(render);
  render();
}
