/**
 * ⑤ 메시지 창 · 경고 · 알림. 지도를 가리지 않는 고정 자리.
 *  - 위: 지금 살아 있는 경고 (비상은 확인할 때까지 남음). 원인 + 할 일 + 바로 누를 대응 버튼
 *  - 아래: 시간순 기록 (최신이 위). 주의 등급은 여기에만 남는다
 */
import type { Alert, LogEntry } from '../core/alerts';
import { AUTO_DELAYS_S, AUTO_KINDS, type AutoConfig } from '../core/autoResponse';
import { vehicleName } from '../core/store';
import type { VehicleCommand } from '../core/types';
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
  const alertList = h('div', 'alert-list');
  const logList = h('div', 'log-list');
  el.append(header, autoBox, alertList, logList);
  const cards = new Map<string, Card>();
  let lastLogged: LogEntry | null = null;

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
    const card: Card = { root, title, detail, action, commandButton, ackButton, autoRow, autoText, command: null };
    // 경고를 누르면 그 기체가 선택된다 (계기·명령 대상이 바로 그 기체로 바뀐다)
    if (alert.sysId !== null) {
      const sysId = alert.sysId;
      root.classList.add('selectable');
      root.title = `누르면 ${vehicleName(sysId)} 선택`;
      root.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('button')) return;
        if (ctx.store.state.vehicles[sysId] && ctx.store.state.selectedSysId !== sysId) ctx.session.select(sysId);
      });
    }
    ackButton.addEventListener('click', () => ctx.session.ack(alert.id));
    commandButton.addEventListener('click', () => {
      if (!card.command || alert.sysId === null) return;
      commandButton.disabled = true;
      ctx.session.cancelAuto(alert.id, false); // 직접 조치했으니 자동으로 또 보내지 않는다
      void ctx.session.command(alert.sysId, card.command).then((result) => {
        commandButton.disabled = false;
        if (!result.ok) setText(card.action, `명령 거부: ${result.message ?? '사유 없음'}`);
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
    alerts.forEach((alert, index) => {
      seen.add(alert.id);
      let card = cards.get(alert.id);
      if (!card) {
        card = createCard(alert);
        cards.set(alert.id, card);
      }
      card.root.className = `alert-card ${alert.level}${alert.acked ? ' acked' : ''}${alert.active ? '' : ' resolved'}`;
      card.root.style.order = String(index);
      setText(card.title, `${alert.level === 'emergency' ? '비상' : '경고'} · ${alert.title}`);
      setText(card.detail, alert.active ? alert.detail : `${alert.detail} (지금은 해소됨)`);
      if (!card.commandButton.disabled) setText(card.action, `할 일: ${alert.action}`);
      card.command = alert.active && alert.command ? alert.command.command : null;
      card.commandButton.style.display = card.command ? '' : 'none';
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
      const who = name && !entry.text.startsWith(name) ? `${name} ` : '';
      row.append(h('span', 'log-dot'), h('span', 'log-time', time), h('span', 'log-text', `${who}${entry.text}`));
      logList.prepend(row);
    }
    if (log.length) lastLogged = log[log.length - 1];
    while (logList.childElementCount > 300) logList.lastElementChild?.remove();
  }
  ctx.store.subscribe(render);
  render();
  return { el };
}
