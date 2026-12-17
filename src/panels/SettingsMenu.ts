/**
 * 설정 창 하나: 왼쪽에 갈래(기체 · 공역 · 화면 · 시험), 오른쪽에 그 내용. 켜고 끄는 것은 왼쪽 아래 스위치.
 * 각 갈래의 내용은 원래 있던 창이다: 그 창의 단추를 감추고 여기서 대신 눌러 주며, 자리는 CSS 가 오른쪽 칸으로 옮긴다.
 */
import { h, setText } from './Panel';

interface Entry {
  selector: string;
  label: string;
  note: string;
  group: string;
  /** 창을 여닫는 것이면 true, 누르면 바로 바뀌는 것(소리 등)이면 false */
  panel: boolean;
}

/** 설정 창의 갈래. 갈래마다 기존 창 하나가 오른쪽 칸에 들어온다 */
const SECTIONS: Entry[] = [
  { selector: '.setup-toggle', label: '기체', note: '파라미터 · 보정 · 장비 · 기록', group: '', panel: true },
  { selector: '.links-toggle', label: '연결', note: 'USB · 모뎀 · RTK', group: '', panel: true },
  { selector: '.airspace-toggle', label: '공역', note: '지오펜스 · 금지 구역 · 랠리', group: '', panel: true },
  { selector: '.render-toggle', label: '화면', note: '해 · 그림자 · 지명', group: '', panel: true },
  { selector: '.sim-toggle', label: '시험', note: '모의 고장 주입', group: '', panel: true },
];
/** 켜고 끄기만 하는 것 */
const SWITCHES: Entry[] = [
  { selector: '.outdoor-toggle', label: '야외 모드', note: '', group: '', panel: false },
  { selector: '.bar-mute', label: '경고음', note: '', group: '', panel: false },
];
/** 설정이 아닌 것(보기 전환)은 여기 두지 않는다: 숨기기만 하고 도크가 대신 눌러 준다 */
const HIDDEN = ['.twin-toggle', '.bar-window'];

export function mountSettingsMenu(root: HTMLElement): void {
  // 야외 모드: 반투명 유리는 햇빛 아래에서 글자가 묻힌다. 불투명·고대비로 바꾼다 (이 기기에 기억)
  const outdoor = h('button', 'bar-button outdoor-toggle');
  const setOutdoor = (on: boolean): void => {
    document.body.classList.toggle('outdoor', on);
    outdoor.classList.toggle('active', on);
    try { localStorage.setItem('gcs-outdoor', on ? '1' : '0'); } catch { /* 저장 못 해도 동작은 한다 */ }
  };
  let outdoorOn = false;
  try { outdoorOn = localStorage.getItem('gcs-outdoor') === '1'; } catch { /* 없음 */ }
  setOutdoor(outdoorOn);
  outdoor.addEventListener('click', () => setOutdoor(!document.body.classList.contains('outdoor')));
  (document.querySelector('.bar-actions') ?? root).append(outdoor);

  const pick = (list: Entry[]): Array<{ e: Entry; button: HTMLElement }> =>
    list.map((e) => ({ e, button: document.querySelector<HTMLElement>(e.selector) })).filter((x): x is { e: Entry; button: HTMLElement } => x.button !== null);
  const found = pick(SECTIONS);
  const switches = pick(SWITCHES);
  if (!found.length) return;
  for (const { button } of [...found, ...switches]) button.classList.add('tucked');
  for (const sel of HIDDEN) document.querySelector(sel)?.classList.add('tucked');

  const opener = h('button', 'bar-button settings-opener', '설정');
  const sheet = h('div', 'settings-sheet');
  const rail = h('div', 'settings-rail');
  const close = h('button', 'settings-close', '✕');
  close.title = '닫기 (Esc)';
  const title = h('div', 'settings-title', '설정');
  title.append(close);
  rail.append(title);
  sheet.append(rail);
  (document.querySelector('.bar-actions') ?? root).append(opener);
  root.append(sheet);

  const isOpen = (button: HTMLElement): boolean => button.parentElement?.classList.contains('open') ?? false;
  const openOne = (): { e: Entry; button: HTMLElement } | undefined => found.find((x) => isOpen(x.button));
  let last = 0;
  let shown = false;

  const tabs = found.map((x, i) => {
    const tab = h('button', 'settings-tab');
    tab.append(h('span', 'settings-label', x.e.label), h('span', 'settings-note', x.e.note));
    tab.addEventListener('click', () => show(i));
    rail.append(tab);
    return tab;
  });
  rail.append(h('div', 'settings-gap'));
  const toggles = switches.map((x) => {
    const row = h('button', 'settings-switch');
    row.append(h('span', 'settings-label', x.e.label), h('span', 'settings-knob'));
    row.addEventListener('click', () => { x.button.click(); sync(); });
    rail.append(row);
    return row;
  });

  function show(i: number): void {
    last = i;
    for (const other of found) if (other !== found[i] && isOpen(other.button)) other.button.click();
    if (!isOpen(found[i].button)) found[i].button.click();
    shown = true;
    sync();
  }
  function hide(): void {
    const cur = openOne();
    if (cur) cur.button.click();
    shown = false;
    sync();
  }
  function sync(): void {
    const cur = openOne();
    // 창이 스스로 닫혔으면(안의 닫기 단추) 설정 창도 닫는다
    if (shown && !cur) shown = false;
    sheet.classList.toggle('open', shown);
    document.body.classList.toggle('sheet-open', shown);
    opener.classList.toggle('active', shown);
    tabs.forEach((tab, i) => tab.classList.toggle('on', found[i] === cur));
    switches.forEach((x, i) => toggles[i].classList.toggle('on', x.e.selector === '.bar-mute' ? !x.button.classList.contains('active') : x.button.classList.contains('active')));
  }
  opener.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (shown) hide();
    else show(last);
  });
  close.addEventListener('click', hide);
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && shown) hide();
  });
  sync();
  // 휴대전화 화면: 계기·명령 줄은 아래 서랍으로 들어간다. 처음에는 닫아 지도를 넓게 보인다 (단추는 좁은 화면에서만 보인다)
  const drawer = h('button', 'drawer-toggle', '계기 · 명령');
  root.append(drawer);
  const narrow = window.matchMedia('(max-width: 760px)');
  const setDrawer = (closed: boolean): void => {
    document.body.classList.toggle('drawer-closed', closed);
    setText(drawer, closed ? '계기 · 명령' : '닫기 ✕');
  };
  setDrawer(narrow.matches);
  drawer.addEventListener('click', () => setDrawer(!document.body.classList.contains('drawer-closed')));
  narrow.addEventListener('change', () => setDrawer(narrow.matches));
  // 창이 스스로 닫히는 경우(다른 곳에서 닫음)에도 단추 글자를 맞춘다
  window.setInterval(sync, 500);
}
