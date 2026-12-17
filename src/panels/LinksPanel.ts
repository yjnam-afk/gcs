/**
 * 연결 창: USB·모뎀으로 기체 붙이기, RTK 보정 신호 받기.
 * 포트는 「연결」 하나만 누르면 된다. 통신 속도와 달린 것이 무엇인지는 서버가 알아낸다 (server/link/serial.ts).
 */
import type { LinksStatus } from '../../server/link/connections';
import type { PortStatus } from '../../server/link/serial';
import { h, setText } from './Panel';

const POLL_MS = 1500;

export function mountLinksPanel(parent: HTMLElement): void {
  const el = h('div', 'setup-panel links-panel');
  const toggle = h('button', 'tool-button links-toggle', '연결');
  const body = h('div', 'setup-body');
  const head = h('div', 'setup-head');
  const close = h('button', 'tool-button', '닫기');
  head.append(h('div', 'setup-title', '연결'), h('div', 'setup-tabs'), close);
  const note = h('div', 'setup-status');
  const pane = h('div', 'setup-pane');
  const ports = h('div', 'link-list');

  const form = h('form', 'link-form');
  const field = (name: string, label: string, type = 'text', value = ''): HTMLInputElement => {
    const wrap = h('label', `link-field ${name}`, label);
    const input = h('input');
    input.name = name;
    input.type = type;
    input.value = value;
    input.autocomplete = 'off';
    input.spellcheck = false;
    wrap.append(input);
    form.append(wrap);
    return input;
  };
  const host = field('host', '서버 주소');
  const port = field('port', '포트', 'number', '2101');
  const mount = field('mount', '마운트포인트');
  const user = field('user', '아이디');
  const password = field('password', '비밀번호', 'password');
  password.autocomplete = 'new-password';
  const go = h('button', 'tool-button', '받기');
  go.type = 'submit';
  form.append(go);

  const rtk = h('div', 'link-row rtk');
  const rtkDot = h('span', 'link-dot');
  const rtkText = h('span', 'link-name');
  const rtkMore = h('span', 'link-more');
  const rtkStop = h('button', 'tool-button', '그만 받기');
  rtkStop.addEventListener('click', () => void send('/link/rtk/ntrip', { off: true }));
  rtk.append(rtkDot, rtkText, rtkMore, rtkStop);
  pane.append(h('div', 'setup-group-title', 'USB · 모뎀'), ports, h('div', 'setup-group-title', 'RTK 보정 신호'), rtk, form);
  body.append(head, note, pane);
  el.append(toggle, body);
  parent.append(el);

  const say = (text: string): void => { note.className = `setup-status ${text ? 'fail' : ''}`; setText(note, text); };
  async function send(path: string, data: object): Promise<boolean> {
    try {
      const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
      const out = (await r.json()) as { ok: boolean; message?: string };
      say(out.ok ? '' : out.message ?? '하지 못했습니다.');
      void poll();
      return out.ok;
    } catch {
      say('서버가 응답하지 않습니다.');
      return false;
    }
  }
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!host.value.trim() || !mount.value.trim()) return say('서버 주소와 마운트포인트를 넣어 주세요.');
    void send('/link/rtk/ntrip', { host: host.value, port: Number(port.value), mount: mount.value, user: user.value, password: password.value }).then((ok) => { if (ok) password.value = ''; });
  });

  const describe = (p: PortStatus): { dot: string; text: string } => {
    if (p.state === 'probing') return { dot: 'wait', text: `신호 찾는 중 · ${p.message}` };
    if (p.state === 'missing') return { dot: 'wait', text: '뽑혀 있음 · 꽂으면 이어짐' };
    if (p.state === 'failed') return { dot: 'bad', text: p.message };
    if (p.state === 'off') return { dot: '', text: '' };
    const what = p.kind === 'gnss' ? 'RTK 기준국' : '기체';
    if (p.quietMs === null || p.quietMs > 5000) return { dot: 'bad', text: `${what} · 신호 없음` };
    return { dot: 'ok', text: `${what} · ${p.baud}` };
  };
  /** 줄을 포트마다 하나씩 두고 글자만 고친다 (누르려는 단추가 새로 그려져 사라지지 않게) */
  const rows = new Map<string, { row: HTMLElement; dot: HTMLElement; name: HTMLElement; more: HTMLElement; button: HTMLButtonElement }>();
  const empty = h('div', 'airspace-note', '꽂힌 장치가 없습니다.');
  function draw(s: LinksStatus): void {
    for (const [path, r] of rows) if (!s.ports.some((p) => p.path === path)) { r.row.remove(); rows.delete(path); }
    for (const p of s.ports) {
      let r = rows.get(p.path);
      if (!r) {
        const row = h('div', 'link-row');
        r = { row, dot: h('span', 'link-dot'), name: h('span', 'link-name'), more: h('span', 'link-more'), button: h('button', 'tool-button') };
        row.append(r.dot, r.name, r.more, r.button);
        r.button.addEventListener('click', (e) => void send((e.currentTarget as HTMLElement).dataset.on === '1' ? '/link/ports/close' : '/link/ports/open', { path: p.path }));
        rows.set(p.path, r);
        ports.append(row);
      }
      const d = describe(p);
      r.dot.className = `link-dot ${d.dot}`;
      setText(r.name, p.name);
      setText(r.more, d.text);
      r.button.dataset.on = p.state === 'off' ? '0' : '1';
      setText(r.button, p.state === 'off' ? '연결' : p.state === 'missing' ? '지우기' : p.state === 'open' ? '끊기' : '그만');
    }
    if (s.ports.length) empty.remove(); else ports.append(empty);

    const { ntrip, base, source, ageMs, bytesPerS } = s.rtk;
    const flowing = ageMs !== null && ageMs < 5000;
    rtk.classList.toggle('none', source === null);
    form.classList.toggle('none', ntrip !== null);
    rtkStop.classList.toggle('none', ntrip === null);
    const rate = bytesPerS >= 1000 ? `${(bytesPerS / 1000).toFixed(1)} KB/초` : `${bytesPerS} B/초`;
    if (ntrip) {
      rtkDot.className = `link-dot ${flowing ? 'ok' : ntrip.state === 'fail' ? 'bad' : 'wait'}`;
      setText(rtkText, `${ntrip.host} · ${ntrip.mount}`);
      setText(rtkMore, flowing ? rate : ntrip.message || '잇는 중');
    } else if (base) {
      const survey = base.survey?.active ? `기준점 재는 중 · ${base.survey.seconds}초 · 오차 ${base.survey.accM.toFixed(1)} m` : '';
      rtkDot.className = `link-dot ${base.message ? 'bad' : flowing && !survey ? 'ok' : 'wait'}`;
      setText(rtkText, `${base.path} 기준국`);
      setText(rtkMore, base.message || survey || (flowing ? rate : '신호 기다리는 중'));
    }
  }

  let polling = false;
  async function poll(): Promise<void> {
    if (polling || !el.classList.contains('open')) return;
    polling = true;
    try { draw((await (await fetch('/link/ports')).json()) as LinksStatus); } catch { say('서버가 응답하지 않습니다.'); }
    polling = false;
  }
  setInterval(() => void poll(), POLL_MS);
  toggle.addEventListener('click', () => { el.classList.toggle('open'); void poll(); });
  close.addEventListener('click', () => el.classList.remove('open'));
}
