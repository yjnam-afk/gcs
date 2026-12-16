/**
 * 경고 층. 레이아웃과 상관없이 모든 창의 맨 위에 항상 뜬다.
 *  - 비상: 확인을 누를 때까지 남고, 화면 테두리가 깜빡인다
 *  - 경고: 원인이 사라지면 스스로 사라진다
 * 각 경고는 원인과 할 일을 함께 보여 주고, 가능하면 대응 명령 버튼을 붙인다.
 */
import type { Alert } from '../core/alerts';
import { vehicleName } from '../core/store';
import type { VehicleCommand } from '../core/types';
import { h, setText, type PanelContext } from './Panel';

interface Card {
  root: HTMLElement;
  title: HTMLElement;
  detail: HTMLElement;
  action: HTMLElement;
  commandButton: HTMLButtonElement;
  ackButton: HTMLButtonElement;
  command: VehicleCommand | null;
  job: Alert['job'] | null;
  sysId: number | null;
}

export function mountAlertLayer(ctx: PanelContext, parent: HTMLElement): void {
  const layer = h('div', 'alert-layer');
  parent.append(layer);
  const cards = new Map<string, Card>();

  function createCard(alert: Alert): Card {
    const root = h('div', 'alert-card');
    const body = h('div', 'alert-body');
    const title = h('div', 'alert-title');
    const detail = h('div', 'alert-detail');
    const action = h('div', 'alert-action');
    body.append(title, detail, action);
    const buttons = h('div', 'alert-buttons');
    const commandButton = h('button', 'alert-command');
    const ackButton = h('button', 'alert-ack', '확인');
    buttons.append(commandButton, ackButton);
    root.append(body, buttons);
    const card: Card = { root, title, detail, action, commandButton, ackButton, command: null, job: null, sysId: alert.sysId };
    ackButton.addEventListener('click', () => ctx.session.ack(alert.id));
    commandButton.addEventListener('click', () => {
      if (card.sysId === null || (!card.command && !card.job)) return;
      commandButton.disabled = true;
      void (card.job?.kind === 'approve-zone' ? ctx.session.approveZone(card.sysId, card.job.zoneId, card.job.zoneName) : card.job ? ctx.session.resumeRaised(card.sysId, card.job.altRelM) : ctx.session.command(card.sysId, card.command!)).then((result) => {
        commandButton.disabled = false;
        if (!result.ok) setText(card.action, `명령 거부: ${result.message ?? '사유 없음'}`);
      });
    });
    return card;
  }

  function render(): void {
    const alerts = ctx.store.state.alerts;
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
      setText(card.title, `${alert.id.endsWith(':avoid') && alert.level !== 'emergency' ? '자동 회피' : alert.level === 'emergency' ? '비상' : '경고'} · ${alert.title}`);
      setText(card.detail, alert.active ? alert.detail : `${alert.detail} (지금은 해소됨)`);
      if (!card.commandButton.disabled) setText(card.action, `→ ${alert.action}`);
      card.command = alert.active && alert.command ? alert.command.command : null;
      card.job = alert.active && alert.job ? alert.job : null;
      card.commandButton.style.display = card.command || card.job ? '' : 'none';
      if (card.job) setText(card.commandButton, card.job.label);
      if (alert.command) setText(card.commandButton, `${alert.sysId === null ? '' : `${vehicleName(alert.sysId)} `}${alert.command.label}`);
      card.ackButton.style.display = alert.acked ? 'none' : '';
      if (!card.root.isConnected) layer.append(card.root);
      if (alert.level === 'emergency' && alert.active && !alert.acked) emergencyOpen = true; // 끝난 비상은 카드만 남기고 화면 테두리는 끈다
    });
    for (const [id, card] of cards) {
      if (!seen.has(id)) {
        card.root.remove();
        cards.delete(id);
      }
    }
    document.body.classList.toggle('emergency-open', emergencyOpen);
  }
  ctx.store.subscribe(render);
  render();
}
