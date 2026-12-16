/**
 * 충돌 자동 회피. 충돌이 예상되면 운용자를 기다리지 않고 멈춘 뒤 장애물보다 높이 올라가고, 한 일을 보고한다.
 * 여기는 계산과 보고 문구만 (실제 명령은 session.avoid). 화면에는 "무엇을 하라"가 아니라 "무엇을 했다"가 나온다.
 */
import type { AlertCondition } from './alerts';

export type AvoidCause = 'obstacle' | 'ground' | 'vehicle' | 'traffic';

export interface AvoidReport {
  cause: AvoidCause;
  /** holding = 멈추는 중, climbing = 올리는 중, done = 올림, blocked = 올릴 수 없어 멈춰 있음, failed = 명령이 듣지 않음 */
  state: 'holding' | 'climbing' | 'done' | 'blocked' | 'failed';
  fromM: number;
  toM: number | null;
  /** 장애물 꼭대기 (이륙 지점 기준 m) */
  obstacleM: number | null;
  /** blocked 일 때: 필요한 높이와 상한 */
  needM?: number;
  capM?: number;
  /** 회피 전 비행 모드 */
  before: string;
  /** 회피 뒤 하던 일을 이어서 하고 있는가 */
  resumed: boolean;
  /** 실패 사유 */
  why?: string;
  /** 마지막으로 바뀐 시각 (performance.now) */
  atMs: number;
}

/** 장애물 꼭대기 위로 두는 여유. 전방 경고 기준(15 m)보다 커야 올라간 뒤 같은 경고가 다시 뜨지 않는다 */
export const AVOID_MARGIN_M = 18;

/** 올라갈 높이를 정한다. 상한을 넘어야 하면 blocked (어중간하게 올라가 부딪히지 않게 그 자리에 멈춘다) */
export function planClimb(altRelM: number, needRelM: number, capRelM: number): { toM: number } | { blocked: true; needM: number } {
  const toM = Math.ceil(Math.max(needRelM, altRelM + 3));
  return toM <= capRelM ? { toM } : { blocked: true, needM: toM };
}

const WHY: Record<AvoidCause, string> = {
  obstacle: '충돌이 예상되어', ground: '지면이 가까워', vehicle: '다른 기체와 가까워', traffic: '비행체가 다가와',
};

/** 자동 회피가 한 일을 알리는 보고 */
export function avoidCondition(sysId: number, name: string, r: AvoidReport): AlertCondition {
  const why = WHY[r.cause];
  const from = Math.round(r.fromM);
  const top = r.obstacleM === null ? '' : ` · 장애물 꼭대기 ${Math.round(r.obstacleM)} m`;
  const base = { id: `${sysId}:avoid`, level: 'warning' as const, sysId };
  const paused = r.resumed ? (r.before === 'RTL' ? '복귀를 이어서 하는 중' : r.before === 'GUIDED' ? '올린 높이로 이어서 이동 중' : '임무를 이어서 하는 중')
    : r.before === 'AUTO' ? '임무는 멈춰 있음' : '제자리에서 대기 중';
  switch (r.state) {
    case 'holding':
      return { ...base, title: `${name} ${why} 멈추는 중`, detail: `지금 ${from} m${top}`, action: '자동 회피 중' };
    case 'climbing':
      return { ...base, title: `${name} ${why} 고도를 올리는 중`, detail: `${from} m → ${r.toM} m${top}`, action: '자동 회피 중' };
    case 'done':
      return r.toM === null
        ? { ...base, title: `${name} ${why} 멈췄습니다`, detail: `높이 ${from} m`, action: paused }
        : {
            ...base, title: `${name} ${why} 고도를 올렸습니다`, detail: `${from} m → ${r.toM} m${top}`, action: paused,
            ...(r.before === 'AUTO' && !r.resumed && r.cause !== 'vehicle' ? { job: { kind: 'resume-raised' as const, label: `${r.toM} m 로 임무 이어가기`, altRelM: r.toM } } : {}),
          };
    case 'blocked':
      return {
        ...base, title: `${name} ${why} 멈췄습니다`, detail: `넘으려면 ${r.needM} m 필요 · 높이 상한 ${r.capM} m${top}`,
        action: `${paused} · 돌아가는 길로 바꾸거나 복귀`, command: { label: '복귀', command: { type: 'RTL' } },
      };
    case 'failed':
      return {
        ...base, level: 'emergency', title: `${name} 자동 회피 실패`, detail: r.why ?? '기체가 명령을 받지 않음',
        action: '조종기로 바로 멈추기', command: { label: '일시 정지', command: { type: 'HOLD' } },
      };
  }
}
