/**
 * 수동 조종: 키보드나 게임패드로 선택한 기체를 직접 움직인다.
 * 기체는 GUIDED 모드에서 속도 지령을 따른다. 지령은 초당 5번 보내고, 손을 떼거나 지령이 끊기면 기체가 멈춘다.
 * 누가 조종 중인지 모든 창에 보인다 (한 기체를 두 곳에서 동시에 잡지 않도록).
 */
import { profileFor } from '../core/profiles';
import { vehicleName } from '../core/store';
import { h, setText, type PanelContext } from './Panel';

const SEND_MS = 200;
const KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'KeyR', 'KeyF', 'ShiftLeft', 'ShiftRight']);

export function mountManualControl(ctx: PanelContext, parent: HTMLElement): void {
  const el = h('div', 'manual-bar');
  const button = h('button', 'tool-button manual-button', '수동 조종');
  const info = h('div', 'manual-info');
  el.append(button, info);
  parent.append(el);

  const held = new Set<string>();
  let timer: number | null = null;
  let activeId: number | null = null;
  let lastError = '';
  let sentZero = 0;

  const flying = (): boolean => {
    const e = ctx.store.selected;
    return !!e?.frame && e.frame.armed && e.frame.altRelM > 1 && e.link === 'ok';
  };

  function stop(reason = ''): void {
    if (timer !== null) window.clearInterval(timer);
    timer = null;
    held.clear();
    if (activeId !== null) {
      // 마지막으로 "멈춤"을 보내 두고 놓는다
      void ctx.session.sendVelocity(activeId, 0, 0, 0, 0);
      ctx.session.setManual(null);
      ctx.session.log('info', activeId, `수동 조종 끝${reason ? ` — ${reason}` : ''}`);
    }
    activeId = null;
    render();
  }

  function readGamepad(): { fwd: number; right: number; up: number; yaw: number } | null {
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    for (const pad of pads) {
      if (!pad || !pad.connected || pad.axes.length < 4) continue;
      const dead = (v: number): number => (Math.abs(v) < 0.12 ? 0 : v);
      // 모드 2 배치: 왼쪽 스틱 = 상승·하강 / 기수 회전, 오른쪽 스틱 = 전후 / 좌우
      const axes = { yaw: dead(pad.axes[0]), up: -dead(pad.axes[1]), right: dead(pad.axes[2]), fwd: -dead(pad.axes[3]) };
      if (axes.yaw || axes.up || axes.right || axes.fwd) return axes;
    }
    return null;
  }

  function tick(): void {
    const entry = activeId === null ? null : ctx.store.state.vehicles[activeId];
    const f = entry?.frame;
    if (!entry || !f || activeId === null) return stop('기체 없음');
    if (entry.link !== 'ok') return stop('링크 끊김');
    if (f.mode !== 'GUIDED') return stop(`모드가 ${f.mode} 로 바뀜`);
    if (!f.armed || f.altRelM < 0.5) return stop('지상');

    const pad = readGamepad();
    const key = (code: string): number => (held.has(code) ? 1 : 0);
    const fwd = pad ? pad.fwd : key('KeyW') - key('KeyS');
    const right = pad ? pad.right : key('KeyD') - key('KeyA');
    const up = pad ? pad.up : key('KeyR') - key('KeyF');
    const yaw = pad ? pad.yaw : key('KeyE') - key('KeyQ');
    const fast = held.has('ShiftLeft') || held.has('ShiftRight');
    const profile = profileFor(entry.info.vehicleType);
    const speed = Math.min(profile.cruiseMs, fast ? 8 : 4);

    // 손을 뗀 뒤에는 "멈춤"을 몇 번만 더 보내고 쉰다 (기체가 스스로 제자리에 선다)
    const idle = !fwd && !right && !up && !yaw;
    if (idle && ++sentZero > 3) return render(pad ? '게임패드' : '키보드');
    if (!idle) sentZero = 0;

    const heading = (f.yawDeg * Math.PI) / 180;
    const north = (fwd * Math.cos(heading) - right * Math.sin(heading)) * speed;
    const east = (fwd * Math.sin(heading) + right * Math.cos(heading)) * speed;
    const id = activeId;
    void ctx.session.sendVelocity(id, north, east, up * 2, yaw * 45).then((r) => {
      if (!r.ok && r.message && r.message !== lastError) {
        lastError = r.message;
        ctx.session.log('warning', id, r.message);
      }
    });
    render(pad ? '게임패드' : '키보드');
  }

  async function start(): Promise<void> {
    const entry = ctx.store.selected;
    const f = entry?.frame;
    if (!entry || !f || !flying()) return;
    const id = entry.info.sysId;
    const other = ctx.store.state.manual;
    if (other && !other.here && other.sysId === id) return;
    if (f.mode !== 'GUIDED') {
      const r = await ctx.session.command(id, { type: 'SET_MODE', mode: 'GUIDED' });
      if (!r.ok) return;
    }
    activeId = id;
    lastError = '';
    sentZero = 0;
    ctx.session.setManual(id, '키보드');
    ctx.session.log('info', id, '수동 조종 시작 (이 창)');
    timer = window.setInterval(tick, SEND_MS);
    render();
  }

  button.addEventListener('click', () => {
    if (activeId !== null) stop();
    else void start();
    button.blur();
  });

  const typing = (e: KeyboardEvent): boolean => {
    const t = e.target as HTMLElement | null;
    return !!t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA');
  };
  window.addEventListener('keydown', (e) => {
    if (activeId === null || typing(e)) return;
    if (e.code === 'Escape' || e.code === 'Space') {
      e.preventDefault();
      return stop();
    }
    if (KEYS.has(e.code)) {
      e.preventDefault();
      held.add(e.code);
    }
  });
  window.addEventListener('keyup', (e) => { held.delete(e.code); });
  // 창이 가려지면 키를 뗀 것을 알 수 없으므로 조종을 놓는다
  window.addEventListener('blur', () => { if (activeId !== null) stop('창이 뒤로 감'); });
  window.addEventListener('pagehide', () => { if (activeId !== null) stop(); });

  function render(input = ''): void {
    const state = ctx.store.state;
    const id = state.selectedSysId;
    const manual = state.manual;
    const active = activeId !== null;
    if (active && activeId !== id) return stop('다른 기체를 선택함');
    const elsewhere = manual && !manual.here && manual.sysId === id;
    el.classList.toggle('active', active);
    el.classList.toggle('elsewhere', !!elsewhere);
    button.disabled = !active && (!flying() || !!elsewhere);
    setText(button, active ? '수동 조종 끝 (Esc)' : '수동 조종');
    if (active && id !== null) {
      setText(info, `조종 중: ${vehicleName(id)} · 이 창 · ${input || '키보드'} — W/S 전후 · A/D 좌우 · Q/E 회전 · R/F 상승·하강 · Shift 빠르게 · 손 떼면 멈춤`);
    } else if (elsewhere) {
      setText(info, `${vehicleName(manual.sysId)} 은(는) 다른 창에서 수동 조종 중`);
    } else {
      setText(info, '');
    }
  }
  ctx.store.subscribe(() => render());
  render();
}
