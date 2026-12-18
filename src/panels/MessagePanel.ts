/**
 * ⑤ 메시지 창 · 경고 · 알림. 지도를 가리지 않는 고정 자리.
 *  - 위: 지금 살아 있는 경고 (비상은 확인할 때까지 남음). 원인 + 할 일 + 바로 누를 대응 버튼
 *  - 아래: 시간순 기록 (최신이 위). 주의 등급은 여기에만 남는다
 */
import type { Alert, LogEntry } from '../core/alerts';
import { AUTO_DELAYS_S, AUTO_KINDS, type AutoConfig } from '../core/autoResponse';
import { vehicleName } from '../core/store';
import type { VehicleCommand } from '../core/types';
import { respond } from './AlertLayer';
import { h, setText, type Panel, type PanelContext } from './Panel';

interface Card {
  root: HTMLElement;
  title: HTMLElement;
  detail: HTMLElement;
  action: HTMLElement;
  commandButton: HTMLButtonElement;
  ackButton: HTMLButtonElement;
  autoRow: HTMLElement;
  autoText: HTMLElement;
  command: VehicleCommand | null;
  job: Alert['job'] | null;
  sysId: number | null;
  failed: string;
  failedUntilMs: number;
}

export function createMessagePanel(ctx: PanelContext): Panel {
  const el = h('div', 'panel card message-panel');
  const header = h('div', 'card-title', '알림');
  const count = h('span', 'card-title-value');
  // 자동 대응: 켜져 있는지 늘 보이게 제목 줄에 둔다. 누르면 설정이 펼쳐진다
  const autoButton = h('button', 'auto-toggle', '자동 꺼짐');
  autoButton.title = '비상 경고의 대응 명령을, 정한 시간 안에 손쓰지 않으면 GCS 가 대신 보냅니다';
  const right = h('span', 'card-title-right');
  right.append(autoButton, count);
  header.append(right);
  const autoBox = h('div', 'auto-box');
  const autoOn = h('input');
  autoOn.type = 'checkbox';
  const autoOnLabel = h('label', 'auto-row auto-master');
  autoOnLabel.append(autoOn, h('span', '', '비상 경고에 자동 대응'));
  const delay = h('select', 'auto-delay');
  for (const s of AUTO_DELAYS_S) {
    const o = h('option', '', `${s}초 뒤`);
    o.value = String(s);
    delay.append(o);
  }
  autoOnLabel.append(delay);
  autoBox.append(autoOnLabel);
  const kindBoxes = AUTO_KINDS.map(({ kind, label, response }) => {
    const box = h('input');
    box.type = 'checkbox';
    const row = h('label', 'auto-row');
    row.append(box, h('span', '', label), h('span', 'auto-response', `→ ${response}`));
    autoBox.append(row);
    return { kind, box };
  });
  autoBox.append(h('div', 'auto-note', '실행 전 남은 시간이 경고에 표시되고 취소할 수 있습니다. 수동 조종 중이거나 연결이 끊긴 기체에는 보내지 않습니다.'));
  const readConfig = (): AutoConfig => ({
    enabled: autoOn.checked,
    delayS: Number(delay.value),
    kinds: Object.fromEntries(kindBoxes.map(({ kind, box }) => [kind, box.checked])) as AutoConfig['kinds'],
  });
  autoBox.addEventListener('change', () => ctx.session.setAutoConfig(readConfig()));
  autoButton.addEventListener('click', () => autoBox.classList.toggle('open'));
  const alertList = h('div', 'alert-list alert-top');
  const logList = h('div', 'log-list');
  el.append(header, autoBox, logList);
  // 알림 카드는 창 안이 아니라 화면 위 가운데에 띄운다 (창을 닫아도, 어느 화면에서도 같은 자리)
  document.body.append(alertList);
  const cards = new Map<string, Card>();
  const groupCards = new Map<string, { root: HTMLElement; title: HTMLElement; detail: HTMLElement; ids: string[] }>();
  let lastLogged: LogEntry | null = null;
  /** 기체 번호 칩들. 이름을 쉼표로 늘어놓지 않는다. 누르면 그 기체를 고른다 */
  const chipsOf = (box: HTMLElement, ids: number[]): void => {
    const key = ids.join(',');
    if (box.dataset.ids === key) return;
    box.dataset.ids = key;
    box.replaceChildren(...ids.map((id) => {
      const c = h('button', 'who-chip', String(id));
      c.title = `${vehicleName(id)} 선택`;
      c.addEventListener('click', (e) => { e.stopPropagation(); if (ctx.store.state.vehicles[id]) ctx.session.select(id); });
      return c;
    }));
  };
  /** 기록에서 방금 올린 줄: 같은 내용이 여러 기체에서 잇달아 나면 한 줄로 모은다 */
  let lastRow: { key: string; timeMs: number; ids: number[]; text: HTMLElement; chips: HTMLElement; what: string } | null = null;

  function createCard(alert: Alert): Card {
    const root = h('div', 'alert-card');
    const title = h('div', 'alert-title');
    const detail = h('div', 'alert-detail');
    const action = h('div', 'alert-action');
    const buttons = h('div', 'alert-buttons');
    const commandButton = h('button', 'alert-command');
    const ackButton = h('button', 'alert-ack', '확인');
    buttons.append(commandButton, ackButton);
    const autoRow = h('div', 'alert-auto');
    const autoText = h('span', 'alert-auto-text');
    const autoCancel = h('button', 'alert-auto-cancel', '자동 취소');
    autoRow.append(autoText, autoCancel);
    autoCancel.addEventListener('click', () => ctx.session.cancelAuto(alert.id));
    root.append(title, detail, action, autoRow, buttons);
    const card: Card = { root, title, detail, action, commandButton, ackButton, autoRow, autoText, command: null, job: null, sysId: alert.sysId, failed: '', failedUntilMs: 0 };
    // 경고를 누르면 그 기체가 선택된다 (계기·명령 대상이 바로 그 기체로 바뀐다)
    root.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      if (card.sysId !== null && ctx.store.state.vehicles[card.sysId]) ctx.session.select(card.sysId);
    });
    ackButton.addEventListener('click', () => ctx.session.ack(alert.id));
    commandButton.addEventListener('click', () => {
      if (card.sysId === null || (!card.command && !card.job)) return;
      commandButton.disabled = true;
      void respond(ctx, alert.id, card.sysId, card.command, card.job).then((result) => {
        commandButton.disabled = false;
        card.failed = result.ok ? '' : `명령 거부: ${result.message ?? '사유 없음'}`;
        card.failedUntilMs = performance.now() + 10_000;
      });
    });
    return card;
  }

  /** 초점을 한 번 옮겨 준 비상 경고 (다시 빼앗지 않는다) */
  const suggested = new Set<string>();

  function render(): void {
    const { alerts, log, auto } = ctx.store.state;
    setText(autoButton, auto.config.enabled ? `자동 ${auto.config.delayS}초` : '자동 꺼짐');
    autoButton.classList.toggle('on', auto.config.enabled);
    autoOn.checked = auto.config.enabled;
    if (document.activeElement !== delay) delay.value = String(auto.config.delayS);
    for (const { kind, box } of kindBoxes) box.checked = auto.config.kinds[kind];
    const seen = new Set<string>();
    let emergencyOpen = false;
    // 접혀 있을 때 아래에 붙는 줄: 지금 살아 있는 알림이 모두 몇 건인지

    alerts.forEach((alert, index) => {
      seen.add(alert.id);
      let card = cards.get(alert.id);
      if (!card) {
        card = createCard(alert);
        cards.set(alert.id, card);
      }
      card.sysId = alert.sysId;
      card.root.className = `alert-card ${alert.level}${alert.acked ? ' acked' : ''}${alert.active ? '' : ' resolved'}${alert.sysId === null ? '' : ' selectable'}`;
      card.root.title = alert.sysId === null ? '' : `누르면 ${vehicleName(alert.sysId)} 선택`;
      card.root.style.order = String(index);
      setText(card.title, `${alert.level === 'emergency' ? '비상' : '경고'} · ${alert.title}`);
      setText(card.detail, alert.active ? alert.detail : `${alert.detail} (지금은 해소됨)`);
      setText(card.action, card.failed && performance.now() < card.failedUntilMs ? card.failed : `할 일: ${alert.action}`);
      card.command = alert.active && alert.command ? alert.command.command : null;
      card.job = alert.active && alert.job ? alert.job : null;
      card.commandButton.style.display = card.command || card.job ? '' : 'none';
      if (card.job) setText(card.commandButton, card.job.label);
      if (alert.command) setText(card.commandButton, alert.command.label);
      card.ackButton.style.display = alert.acked ? 'none' : '';
      const waiting = auto.state.pending[alert.id];
      card.autoRow.classList.toggle('visible', !!waiting);
      if (waiting) setText(card.autoText, `${Math.max(0, Math.ceil((waiting.dueMs - performance.now()) / 1000))}초 뒤 자동 실행: ${waiting.label}`);
      if (!card.root.isConnected) alertList.append(card.root);
      // 새 비상 경고: 할 일 버튼(복귀 등)에 초점을 옮겨 Enter 한 번으로 대응하게 한다.
      // 글을 쓰는 중이거나 확인 단계가 열려 있으면 빼앗지 않는다. 명령은 보내지 않는다
      if (alert.level === 'emergency' && !alert.acked && alert.active && card.command && !suggested.has(alert.id)) {
        suggested.add(alert.id);
        const busy = document.activeElement?.closest('input, select, textarea, .command-confirm');
        if (!busy) {
          card.commandButton.classList.add('suggested');
          card.commandButton.focus({ preventScroll: false });
        }
      }
      if (alert.acked || !alert.active) card.commandButton.classList.remove('suggested');
      if (alert.level === 'emergency' && alert.active && !alert.acked) emergencyOpen = true; // 끝난 비상은 카드만 남기고 화면 테두리는 끈다
    });
    // 같은 경고가 여러 기체에서 나면 한 장으로 묶는다 ("배터리 낮음 · 24대"). 비상은 기체마다 대응 단추가 있어야 해서 묶지 않는다
    const groups = new Map<string, { title: string; list: Alert[]; first: number }>();
    alerts.forEach((a, index) => {
      if (a.level !== 'warning' || !a.active || a.acked || a.sysId === null || !/^\d+:/.test(a.id)) return;
      const title = a.title.replace(`${vehicleName(a.sysId)} `, '');
      const key = `${a.id.slice(a.id.indexOf(':') + 1)}|${title}`;
      const g = groups.get(key) ?? { title, list: [], first: index };
      g.list.push(a);
      groups.set(key, g);
    });
    const grouped = new Set<string>();
    for (const [key, g] of groups) {
      if (g.list.length < 2) { groups.delete(key); continue; }
      for (const a of g.list) grouped.add(a.id);
      let box = groupCards.get(key);
      if (!box) {
        const root = h('div', 'alert-card warning alert-group selectable');
        const title = h('div', 'alert-title');
        const detail = h('div', 'alert-chips');
        const ack = h('button', 'alert-ack', '모두 확인');
        const buttons = h('div', 'alert-buttons');
        buttons.append(ack);
        root.append(title, detail, buttons);
        root.title = '누르면 기체별로 펼침';
        const made = { root, title, detail, ids: [] as string[] };
        root.addEventListener('click', (e) => { if (!(e.target as HTMLElement).closest('button')) alertList.classList.toggle('spread'); });
        ack.addEventListener('click', () => { for (const id of made.ids) ctx.session.ack(id); });
        groupCards.set(key, made);
        alertList.prepend(root);
        box = made;
      }
      box.ids = g.list.map((a) => a.id);
      box.root.style.order = String(g.first);
      setText(box.title, g.title + " · " + g.list.length + "대");
      box.root.dataset.count = `${g.list.length}대`;
      chipsOf(box.detail, g.list.map((a) => a.sysId!).sort((a, b) => a - b));
    }
    for (const [key, box] of groupCards) if (!groups.has(key)) { box.root.remove(); groupCards.delete(key); }
    if (!groups.size) alertList.classList.remove('spread');
    for (const [id, card] of cards) card.root.classList.toggle('grouped', grouped.has(id));
    // 접혀 있을 때 아래에 붙는 줄: 지금 살아 있는 알림이 모두 몇 건인지 (묶음은 한 건)
    const shownCount = alerts.filter((a) => a.active && !a.acked).length - grouped.size + groups.size;
    alertList.dataset.more = shownCount > 2 ? `알림 모두 ${shownCount}건 · 올리면 펼침` : '';
    for (const [id, card] of cards) {
      if (!seen.has(id)) {
        card.root.remove();
        cards.delete(id);
        suggested.delete(id);
      }
    }
    document.body.classList.toggle('emergency-open', emergencyOpen);
    setText(count, alerts.length ? `경고 ${alerts.length}건` : '경고 없음');
    count.classList.toggle('has-alerts', alerts.length > 0);

    // 기록: 새로 생긴 것만 위에 끼워 넣는다
    const from = lastLogged ? log.lastIndexOf(lastLogged) + 1 : 0;
    for (let i = from; i < log.length; i++) {
      const entry = log[i];
      const row = h('div', `log-row ${entry.level}`);
      const time = new Date(entry.timeMs).toLocaleTimeString('ko-KR', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const name = entry.sysId === null ? '' : vehicleName(entry.sysId);
      // 기체 이름은 번호 칩으로, 글에서는 뺀다
      const body = name && entry.text.startsWith(name) ? entry.text.slice(name.length).trim() : entry.text;
      const what = body.split(' — ')[0];
      const key = `${entry.level}|${what.replace(/[\d.]+/g, '#')}`;
      if (entry.sysId !== null && lastRow && lastRow.key === key && entry.timeMs - lastRow.timeMs < 60_000) {
        // 같은 내용이 다른 기체에서 또 났다: 줄을 늘리지 않고 그 줄에 기체를 보탠다
        if (!lastRow.ids.includes(entry.sysId)) lastRow.ids.push(entry.sysId);
        lastRow.timeMs = entry.timeMs;
        setText(lastRow.text, lastRow.ids.length > 1 ? `${lastRow.what} · ${lastRow.ids.length}대` : body);
        chipsOf(lastRow.chips, [...lastRow.ids].sort((a, b) => a - b));
        continue;
      }
      const text = h('span', 'log-text', body);
      const chips = h('span', 'log-who');
      if (entry.sysId !== null) chipsOf(chips, [entry.sysId]);
      row.append(h('span', 'log-dot'), h('span', 'log-time', time), chips, text);
      logList.prepend(row);
      lastRow = entry.sysId === null ? null : { key, timeMs: entry.timeMs, ids: [entry.sysId], text, chips, what };
    }
    if (log.length) lastLogged = log[log.length - 1];
    while (logList.childElementCount > 300) logList.lastElementChild?.remove();
  }
  ctx.store.subscribe(render);
  render();
  return { el };
}
