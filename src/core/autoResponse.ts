/**
 * 자동 대응 (사람이 지켜보는 자율 동작).
 * 비상 경고에 붙어 있는 "바로 누를 대응 명령"을, 운용자가 정한 시간 안에 손을 쓰지 않으면 GCS 가 대신 보낸다.
 *  - 기본은 꺼짐. 켜도 종류별로 고를 수 있다
 *  - 충돌(지형·건물·다른 기체)은 예외: 늘 켜져 있고 1초 만에 실행한다. 멈추고 고도를 올린 뒤 보고한다 (core/avoid.ts)
 *  - 실행 전 남은 시간을 경고에 보여 주고, 운용자는 언제든 취소할 수 있다
 *  - 같은 경고에는 한 번만 실행한다 (경고가 풀렸다가 다시 생기면 다시 센다)
 *  - 수동 조종 중이거나 연결이 끊긴 기체에는 보내지 않는다
 * 기체 자체의 페일세이프(링크 두절·배터리)는 GCS 가 없어도 동작해야 하므로 이것과 별개다.
 */
import type { Alert } from './alerts';
import type { VehicleCommand } from './types';

export type AutoKind = 'fence' | 'zone' | 'terrain' | 'separation' | 'battery';

export const AUTO_KINDS: { kind: AutoKind; label: string; response: string }[] = [
  { kind: 'fence', label: '지오펜스 이탈', response: '복귀' },
  { kind: 'zone', label: '금지·제한 구역 진입', response: '일시 정지' },
  { kind: 'terrain', label: '지면·지형·건물 충돌 예상', response: '즉시 멈추고 고도 올리기' },
  { kind: 'separation', label: '다른 기체·비행체 충돌 위험', response: '즉시 멈추고 비키기' },
  { kind: 'battery', label: '배터리 낮음 · 위험', response: '복귀 · 착륙' },
];

export interface AutoConfig {
  enabled: boolean;
  /** 경고가 뜬 뒤 실행까지 기다리는 시간 (초) */
  delayS: number;
  kinds: Record<AutoKind, boolean>;
}

export const DEFAULT_AUTO_CONFIG: AutoConfig = {
  enabled: false,
  delayS: 10,
  // 배터리는 기본으로 켠다: 낮으면 자동 복귀, 위험하면 자동 착륙. 다른 자동 대응을 꺼 두어도 배터리만은 따로 동작한다
  kinds: { fence: true, zone: true, terrain: true, separation: true, battery: true },
};

export const AUTO_DELAYS_S = [5, 10, 20, 30];

/** 충돌은 사람을 기다리지 않는다. 한 번 튄 값으로 멈추지 않도록 1초만 더 본다 */
export const COLLISION_DELAY_MS = 1000;

export interface AutoPending {
  alertId: string;
  sysId: number;
  title: string;
  label: string;
  command: VehicleCommand;
  dueMs: number;
  /** 충돌 회피: 명령 하나가 아니라 멈추고 올라가는 일을 한다 */
  collision?: boolean;
}

export interface AutoState {
  pending: Record<string, AutoPending>;
  /** 이미 실행했거나 운용자가 취소한 「경고 + 할 일」 (경고가 풀릴 때까지 다시 세지 않는다). 배터리가 낮음 → 위험으로 커지면 할 일이 복귀 → 착륙으로 바뀌므로 따로 센다 */
  handled: string[];
}

export const EMPTY_AUTO_STATE: AutoState = { pending: {}, handled: [] };

const handledKey = (alertId: string, command: VehicleCommand): string => `${alertId}|${command.type}`;

export function autoKindOf(alertId: string): AutoKind | null {
  if (alertId.startsWith('sep:') || alertId.startsWith('traffic:')) return 'separation';
  const key = alertId.slice(alertId.indexOf(':') + 1);
  if (key === 'fence') return 'fence';
  if (key === 'zone') return 'zone';
  if (key === 'terrain' || key === 'terrain-ahead') return 'terrain';
  if (key === 'battery') return 'battery';
  return null;
}

export function parseAutoConfig(value: unknown): AutoConfig {
  const v = (value && typeof value === 'object' ? value : {}) as Partial<AutoConfig>;
  const kinds = { ...DEFAULT_AUTO_CONFIG.kinds };
  for (const { kind } of AUTO_KINDS) {
    const saved = (v.kinds as Record<string, unknown> | undefined)?.[kind];
    if (typeof saved === 'boolean') kinds[kind] = saved;
  }
  return {
    enabled: v.enabled === true,
    delayS: AUTO_DELAYS_S.includes(v.delayS as number) ? (v.delayS as number) : DEFAULT_AUTO_CONFIG.delayS,
    kinds,
  };
}

/**
 * 한 주기 진행. blocked = 지금 자동 명령을 보내면 안 되는 기체 (수동 조종 중, 연결 끊김).
 * fire 에 담긴 것은 이번에 보내야 하는 명령이다.
 */
export function stepAuto(
  state: AutoState,
  alerts: readonly Alert[],
  config: AutoConfig,
  nowMs: number,
  blocked: ReadonlySet<number>,
  /** 이미 복귀·착륙 중인 기체. 여기에 '일시 정지'를 보내면 복귀가 끊기므로 보내지 않는다 */
  returning: ReadonlySet<number> = new Set(),
): { state: AutoState; fire: AutoPending[]; armed: AutoPending[] } {
  const live = new Map(alerts.filter((a) => a.active).map((a) => [a.id, a]));
  const handled = state.handled.filter((key) => live.has(key.slice(0, key.lastIndexOf('|'))));
  const pending: Record<string, AutoPending> = {};
  const fire: AutoPending[] = [];
  const armed: AutoPending[] = [];

  for (const alert of live.values()) {
    if (!alert.command || alert.sysId === null) continue;
    const kind = autoKindOf(alert.id);
    if (!kind || !config.kinds[kind] || handled.includes(handledKey(alert.id, alert.command.command)) || blocked.has(alert.sysId)) continue;
    // 배터리: 경고 단계(지금 복귀 권장)부터, 전체 자동 대응이 꺼져 있어도 동작한다. 나머지는 비상 단계이고 자동 대응이 켜져 있을 때만
    // 충돌(지면 근접 · 기체 간 근접)도 비상 단계면 전체 자동 대응이 꺼져 있어도 동작한다: 사람이 볼 때까지 기다릴 수 없다
    const always = kind === 'battery' || ((kind === 'terrain' || kind === 'separation') && alert.level === 'emergency');
    if (!always && (alert.level !== 'emergency' || !config.enabled)) continue;
    const collision = (kind === 'terrain' || kind === 'separation') && alert.level === 'emergency';
    // 복귀 중이라도 앞에 장애물이 있거나 다른 기체와 부딪힐 것 같으면 피한다 (피한 뒤 복귀를 이어서 한다)
    const keepsReturn = alert.id.endsWith(':terrain-ahead') || alert.id.startsWith('sep:');
    if (alert.command.command.type === 'HOLD' && returning.has(alert.sysId) && !keepsReturn) continue;
    const same = state.pending[alert.id];
    const before = same?.command.type === alert.command.command.type ? same : undefined;
    const item: AutoPending = {
      alertId: alert.id,
      sysId: alert.sysId,
      title: alert.title,
      label: alert.command.label,
      command: alert.command.command,
      dueMs: before ? before.dueMs : nowMs + (collision ? COLLISION_DELAY_MS : config.delayS * 1000),
      collision,
    };
    if (!before) armed.push(item);
    if (nowMs >= item.dueMs) {
      fire.push(item);
      handled.push(handledKey(alert.id, item.command));
    } else {
      pending[alert.id] = item;
    }
  }
  return { state: { pending, handled }, fire, armed };
}

/** 운용자가 취소했거나 직접 조치했다: 이 경고에는 더 자동으로 보내지 않는다 */
export function cancelAuto(state: AutoState, alertId: string): AutoState {
  const item = state.pending[alertId];
  if (!item) return state;
  const pending = { ...state.pending };
  delete pending[alertId];
  return { pending, handled: [...state.handled, handledKey(alertId, item.command)] };
}
