/**
 * 경고 규칙.
 * 등급은 세 가지: 비상(즉시 조치, 확인할 때까지 남음, 소리 반복) / 경고(곧 문제, 소리 한 번) / 주의(기록만).
 * 모든 경고는 원인과 할 일을 함께 담는다.
 */
import { voltLimits, voltText, type BatteryLevel } from './battery';
import type { GcsState, VehicleEntry } from './store';
import { vehicleName } from './store';
import { distanceM } from './geo';
import { isFlying } from './flight';
import { contactName, identify, proximity, TRAFFIC_EXPIRE_MS, type ProximityState } from './traffic';
import { fenceState, isApproved, nationalBlocking, NATIONAL_LABEL, zoneStates, ZONE_KIND_LABEL, type AirspaceConfig, type NationalZone } from './airspace';
import { avoidCondition } from './avoid';
import type { StatusSeverity, VehicleCommand } from './types';

export type AlertLevel = 'emergency' | 'warning';

export interface AlertCondition {
  /** 같은 원인은 같은 id (반복 알림을 줄이는 기준) */
  id: string;
  level: AlertLevel;
  sysId: number | null;
  title: string;
  /** 원인·현재 값 */
  detail: string;
  /** 운용자가 할 일 */
  action: string;
  /** 바로 누를 수 있는 대응 명령 */
  command?: { label: string; command: VehicleCommand };
  /** 여러 명령을 차례로 보내는 대응 (올라간 높이로 임무 이어가기) */
  job?: { kind: 'resume-raised'; label: string; altRelM: number } | { kind: 'approve-zone'; label: string; zoneId: string; zoneName: string };
}

export interface Alert extends AlertCondition {
  sinceMs: number;
  /** 조건이 지금도 성립하는가. 비상은 해소된 뒤에도 확인 전까지 남는다 */
  active: boolean;
  acked: boolean;
}

export interface LogEntry {
  timeMs: number;
  level: StatusSeverity;
  sysId: number | null;
  text: string;
}

export const THRESHOLDS = {
  linkStaleMs: 1000,
  linkLostMs: 3000,
  batteryLowPct: 20,
  batteryCriticalPct: 10,
  aglWarningM: 20,
  aglEmergencyM: 10,
  /** 이착륙 구간은 지면 근접으로 보지 않는다 */
  aglIgnoreHomeRadiusM: 30,
  /** 진행 방향 앞쪽 지형과의 여유 */
  aheadWarningM: 15,
  aheadEmergencyM: 5,
  /** 기체끼리의 거리: 수평·수직이 모두 이 값보다 가까우면 알린다 */
  separationWarnM: { horizontal: 20, vertical: 5 },
  separationEmergencyM: { horizontal: 8, vertical: 3 },
  rssiWeakDbm: -90,
  lossWarnPct: 10,
  gpsMinSats: 6,
  gpsMaxHdop: 2.5,
} as const;

const shortTime = (sec: number): string => (sec < 60 ? `${Math.max(0, Math.round(sec))}초` : `${Math.floor(sec / 60)}분`);

/** 배터리 등급: 전압으로 본다. 기체에 기준 전압이 없으면(0 또는 못 읽음) 기체가 알려 주는 잔량으로 대신한다 */
export function batteryLevel(entry: VehicleEntry): BatteryLevel | null {
  if (entry.batt?.level) return entry.batt.level;
  const pct = entry.frame?.batteryPct ?? null;
  if (pct === null) return null;
  return pct < THRESHOLDS.batteryCriticalPct ? 'critical' : pct < THRESHOLDS.batteryLowPct ? 'low' : 'ok';
}

function vehicleConditions(entry: VehicleEntry, nowMs: number, airspace: AirspaceConfig, national: NationalZone[] = [], autoAvoid = false): AlertCondition[] {
  const out: AlertCondition[] = [];
  const f = entry.frame;
  const sysId = entry.info.sysId;
  const name = vehicleName(sysId);
  if (!f) return out;
  const id = (key: string): string => `${sysId}:${key}`;

  if (entry.link === 'lost') {
    const ago = Math.max(0, Math.round((nowMs - entry.frameAtMs) / 1000));
    out.push({
      id: id('link'), level: 'emergency', sysId,
      title: `${name} 연결 끊김`,
      detail: `마지막 수신 ${ago}초 전 · 화면의 위치·자세는 최종 수신 값`,
      action: f.armed ? '기체는 정해 둔 페일세이프대로 움직임. 안테나·거리 확인, 조종기로 인수 준비' : '기체 전원과 통신 장비 확인',
    });
    return out; // 끊긴 동안의 나머지 값은 낡은 값이라 판단하지 않는다
  }
  if (entry.link === 'stale') {
    out.push({
      id: id('link'), level: 'warning', sysId,
      title: `${name} 수신 지연`,
      detail: '1초 넘게 새 값이 오지 않음',
      action: '신호 세기와 거리 확인',
    });
  }

  const landing = f.mode === 'LAND' || f.mode === 'RTL';
  const inAir = isFlying(f);

  // 배터리: "지금 돌아올 수 있는가"가 먼저, 그다음은 전압 (기체에 들어 있는 기준과 견준다)
  {
    const level = batteryLevel(entry);
    const { low, critical } = voltLimits(entry.tuned);
    const volts = voltText(f.batteryV);
    const against = (limit: number | null): string => (limit === null ? volts : `${volts} (기준 ${limit.toFixed(1)} V)`);
    const minutes = entry.ret ? `복귀에 ${shortTime(entry.ret.needS)} 필요 · ${shortTime(entry.ret.leftS)} 남음` : '';
    if (inAir && entry.ret?.status === 'insufficient') {
      out.push({
        id: id('battery'), level: 'emergency', sysId,
        title: `${name} 복귀 배터리 부족`,
        detail: `${volts} · ${minutes}`,
        action: '이륙 지점까지 못 갈 수 있음. 가까운 안전 지점에 착륙',
        command: f.mode === 'LAND' ? undefined : { label: '즉시 착륙', command: { type: 'LAND' } },
      });
    } else if (inAir && level === 'critical') {
      out.push({
        id: id('battery'), level: 'emergency', sysId,
        title: `${name} 배터리 위험`,
        detail: against(critical),
        action: '즉시 착륙',
        command: f.mode === 'LAND' ? undefined : { label: '즉시 착륙', command: { type: 'LAND' } },
      });
    } else if (inAir && (level === 'low' || entry.ret?.status === 'return-now')) {
      out.push({
        id: id('battery'), level: 'warning', sysId,
        title: `${name} 배터리 낮음`,
        detail: [level === 'low' ? against(low) : volts, minutes].filter(Boolean).join(' · '),
        action: landing ? '복귀·착륙 진행 중' : '지금 복귀 권장',
        command: landing ? undefined : { label: '복귀', command: { type: 'RTL' } },
      });
    } else if (!inAir && level !== null && level !== 'ok') {
      out.push({
        id: id('battery'), level: 'warning', sysId,
        title: `${name} 배터리 낮음`,
        detail: against(low),
        action: '이륙 전 배터리 교체',
      });
    }
  }

  // 자동 회피가 한 일의 보고. 피하는 동안에는 같은 원인의 "충돌 예상" 경고를 또 띄우지 않는다
  const avoiding = entry.avoid?.state === 'holding' || entry.avoid?.state === 'climbing';
  if (entry.avoid) out.push(avoidCondition(sysId, name, entry.avoid));

  // 지면 근접 (이착륙 구간 제외)
  const nearHome = entry.homeDistanceM !== null && entry.homeDistanceM < THRESHOLDS.aglIgnoreHomeRadiusM;
  // 임무의 착륙 항목으로 내려오는 중이면 지면이 가까운 것이 당연하다 (여기서 자동으로 올라가면 착륙을 못 한다)
  // 짐 내려놓기(94)도 일부러 내려가는 항목이다
  const nowItem = f.mode === 'AUTO' ? entry.mission?.items[f.missionSeq] : undefined;
  const landingItem = nowItem?.kind === 'LAND' || nowItem?.raw?.command === 94;
  if (inAir && f.altAglM !== null && !nearHome && f.mode !== 'LAND' && !landingItem && !avoiding) {
    if (f.altAglM < THRESHOLDS.aglEmergencyM) {
      out.push({
        id: id('terrain'), level: 'emergency', sysId,
        title: `${name} 지면 근접`,
        detail: `지면까지 ${Math.max(0, f.altAglM).toFixed(0)} m`,
        action: autoAvoid ? '자동으로 멈추고 고도를 올림' : '일시 정지 후 고도 올리기',
        command: { label: '일시 정지', command: { type: 'HOLD' } },
      });
    } else if (f.altAglM < THRESHOLDS.aglWarningM) {
      out.push({
        id: id('terrain'), level: 'warning', sysId,
        title: `${name} 지면 가까움`,
        detail: `지면까지 ${f.altAglM.toFixed(0)} m`,
        action: '경로의 지형·건물 높이 확인',
      });
    }
  }

  // 진행 방향 앞의 지형: 지금은 높이가 충분해도 이대로 가면 부딪히는 경우
  const ahead = entry.terrainAhead;
  if (inAir && ahead && f.mode !== 'LAND' && !landingItem && !avoiding && ahead.clearanceM < THRESHOLDS.aheadWarningM) {
    const hit = ahead.clearanceM < THRESHOLDS.aheadEmergencyM;
    out.push({
      id: id('terrain-ahead'), level: hit ? 'emergency' : 'warning', sysId,
      title: hit ? `${name} 전방 지형·건물 충돌 예상` : `${name} 전방 지형·건물 가까움`,
      detail: hit
        ? `약 ${Math.round(ahead.inS)}초 뒤 지면 여유 ${Math.round(ahead.clearanceM)} m (지금 높이·방향 유지 시)`
        : `약 ${Math.round(ahead.inS)}초 뒤 지면 여유 ${Math.round(ahead.clearanceM)} m`,
      action: hit ? (autoAvoid ? '자동으로 멈추고 고도를 올림' : '즉시 멈추고 고도 올리기') : '고도를 올리거나 경로 바꾸기',
      command: { label: '일시 정지', command: { type: 'HOLD' } },
    });
  }

  // 공역: 지오펜스와 금지·제한 구역
  const home = entry.info.home;
  if (inAir && home) {
    const fence = fenceState(f, f.altRelM, home, airspace.fence);
    if (fence?.breached) {
      out.push({
        id: id('fence'), level: 'emergency', sysId,
        title: `${name} 지오펜스 이탈`,
        detail: fence.edgeM < 0
          ? `허용 반경 ${airspace.fence.radiusM} m 를 ${Math.ceil(-fence.edgeM)} m 벗어남`
          : `높이 상한 ${airspace.fence.maxAltM} m 를 ${Math.ceil(-fence.ceilingM)} m 넘음`,
        action: landing ? '복귀·착륙 진행 중' : '허용 범위 안으로 되돌리기',
        command: landing ? undefined : { label: '복귀', command: { type: 'RTL' } },
      });
    } else if (fence?.near && !landing) {
      out.push({
        id: id('fence'), level: 'warning', sysId,
        title: `${name} 지오펜스 경계 접근`,
        detail: `경계까지 수평 ${Math.round(fence.edgeM)} m · 높이 상한까지 ${Math.round(fence.ceilingM)} m`,
        action: '멈추거나 방향 바꾸기',
        command: { label: '일시 정지', command: { type: 'HOLD' } },
      });
    }
    // 국가 공역: 법으로 정해진 금지·제한구역, 관제권 안에 떠 있으면 알린다
    const legal = isFlying(f) ? nationalBlocking(f, national).filter((z) => !isApproved(airspace, z.id)) : [];
    if (legal.length) {
      const z = legal.find((x) => x.kind === 'prohibited') ?? legal[0];
      out.push({
        id: id('national'), level: 'warning', sysId,
        title: `${name} ${NATIONAL_LABEL[z.kind]} 안`,
        detail: `국가 지정 ${z.name}${z.upper ? ` · ${z.lower || 'SFC'} ~ ${z.upper}` : ''} (지오펜스와 별개)`,
        action: '비행 승인이 없으면 구역 밖으로',
        job: { kind: 'approve-zone', label: '승인 받음', zoneId: z.id, zoneName: `${NATIONAL_LABEL[z.kind]} ${z.name}` },
      });
    }
    const zones = zoneStates(f, f.altRelM, airspace.zones);
    const zone = zones.find((z) => z.inside && z.zone.kind === 'prohibited')
      ?? zones.find((z) => !z.inside && z.zone.kind === 'prohibited')
      ?? zones.find((z) => z.inside);
    if (zone && zone.zone.kind === 'prohibited') {
      out.push({
        id: id('zone'), level: zone.inside ? 'emergency' : 'warning', sysId,
        title: `${name} ${ZONE_KIND_LABEL.prohibited} ${zone.inside ? '진입' : '접근'}`,
        detail: zone.inside
          ? `"${zone.zone.name}" 안쪽 ${Math.round(-zone.edgeM)} m`
          : `"${zone.zone.name}" 경계까지 ${Math.round(Math.max(0, zone.edgeM))} m`,
        action: zone.inside ? '멈춘 뒤 구역 밖으로 이동' : '멈추거나 방향 바꾸기',
        command: { label: '일시 정지', command: { type: 'HOLD' } },
      });
    } else if (zone) {
      out.push({
        id: id('zone'), level: 'warning', sysId,
        title: `${name} ${ZONE_KIND_LABEL.restricted} 안`,
        detail: `"${zone.zone.name}" · 높이 ${zone.zone.floorM}–${zone.zone.ceilingM} m`,
        action: '승인받은 범위인지 확인',
      });
    }
  }

  const gpsBad = f.gpsFix === 'NO_GPS' || f.gpsFix === 'NO_FIX' || f.gpsFix === '2D';
  if (gpsBad || f.gpsSats < THRESHOLDS.gpsMinSats || f.gpsHdop > THRESHOLDS.gpsMaxHdop) {
    out.push({
      id: id('gps'), level: 'warning', sysId,
      title: `${name} GPS 약함`,
      detail: `${f.gpsFix} · 위성 ${f.gpsSats}개 · HDOP ${f.gpsHdop.toFixed(1)}`,
      action: inAir ? '위치가 튈 수 있음. 수동 조종 준비' : 'GPS 고정 전에는 시동하지 않기',
    });
  }

  if ((f.rssiDbm !== null && f.rssiDbm < THRESHOLDS.rssiWeakDbm) || f.linkLossPct > THRESHOLDS.lossWarnPct) {
    const parts = [];
    if (f.rssiDbm !== null) parts.push(`${f.rssiDbm} dBm`);
    parts.push(`손실 ${f.linkLossPct.toFixed(0)}%`);
    out.push({
      id: id('signal'), level: 'warning', sysId,
      title: `${name} 신호 약함`,
      detail: parts.join(' · '),
      action: '곧 끊길 수 있음. 거리를 줄이거나 고도 올리기',
    });
  }
  return out;
}

/** 현재 상태에서 성립하는 경고 조건 전체 (순수 함수) */
export function evaluateConditions(state: GcsState, nowMs: number): AlertCondition[] {
  const out: AlertCondition[] = [];
  if (state.server === 'lost') {
    out.push({
      id: 'server', level: 'emergency', sysId: null,
      title: 'GCS 서버 연결 끊김',
      detail: '이 화면의 모든 값이 멈춰 있음. 기체는 계속 비행 중일 수 있음',
      action: '서버·네트워크 확인. 급하면 조종기로 직접 조종',
    });
    return out;
  }
  const entries = Object.values(state.vehicles);
  for (const entry of entries) out.push(...vehicleConditions(entry, nowMs, state.airspace, state.national, state.auto.config.kinds.terrain));

  // 여러 대일 때: 날고 있는 기체끼리 가까워지면 알린다
  const flying = entries.filter((e) => e.frame && e.link !== 'lost' && isFlying(e.frame));
  for (let i = 0; i < flying.length; i++) {
    for (let k = i + 1; k < flying.length; k++) {
      const a = flying[i].frame!;
      const b = flying[k].frame!;
      const horizontal = distanceM(a, b);
      const vertical = Math.abs(a.altMslM - b.altMslM);
      const within = (limit: { horizontal: number; vertical: number }): boolean => horizontal < limit.horizontal && vertical < limit.vertical;
      if (!within(THRESHOLDS.separationWarnM)) continue;
      const hit = within(THRESHOLDS.separationEmergencyM);
      // 나란히 서서 제자리에서 오르내리는 중(군집 동시 이착륙)이면 서로 다가가는 것이 아니므로 「근접」 경고는 내지 않는다.
      // 아주 가까운 「충돌 위험」은 그대로 알린다.
      if (!hit && a.groundSpeedMs < 1 && b.groundSpeedMs < 1) continue;
      const [low, high] = a.sysId < b.sysId ? [a, b] : [b, a];
      // 비키는 쪽은 더 높이 있는 기체: 아래 기체가 올라가면 위 기체에 다가간다. 높이가 같으면 번호가 큰 쪽
      const mover = Math.abs(low.altMslM - high.altMslM) < 0.3 ? high : low.altMslM > high.altMslM ? low : high;
      // 둘 다 제자리에 떠 있으면(동시 이착륙) 서로 다가가는 것이 아니므로 자동으로 움직이지 않는다
      const still = a.groundSpeedMs < 1 && b.groundSpeedMs < 1;
      if (state.vehicles[mover.sysId]?.avoid && ['holding', 'climbing'].includes(state.vehicles[mover.sysId].avoid!.state)) continue;
      out.push({
        id: `sep:${low.sysId}-${high.sysId}`, level: hit ? 'emergency' : 'warning', sysId: mover.sysId,
        title: `${vehicleName(low.sysId)} · ${vehicleName(high.sysId)} ${hit ? '충돌 위험' : '근접'}`,
        detail: `수평 ${Math.round(horizontal)} m · 높이 차 ${Math.round(vertical)} m`,
        action: still || !state.auto.config.kinds.separation ? '한 대를 멈추고 높이를 다르게 하기' : `${vehicleName(mover.sysId)} 자동으로 멈추고 고도를 올림`,
        ...(still ? {} : { command: { label: `${vehicleName(mover.sysId)} 일시 정지`, command: { type: 'HOLD' as const } } }),
      });
    }
  }
  // 주변 비행체: 가장 가까운 내 기체 기준으로 한 번만 알린다 (문서: 다른 비행체가 다가오면 내 드론이 먼저 비켜 선다)
  for (const contact of Object.values(state.traffic)) {
    if (nowMs - contact.timeMs > TRAFFIC_EXPIRE_MS) continue;
    const identity = identify(contact, state.airspace.friends);
    let worst: { sysId: number; p: ProximityState } | null = null;
    for (const e of flying) {
      const p = proximity(e.frame!, contact, identity);
      if (p.level === 'none') continue;
      if (!worst || (p.level === 'emergency' && worst.p.level !== 'emergency') || (p.level === worst.p.level && p.horizontalM < worst.p.horizontalM)) {
        worst = { sysId: e.info.sysId, p };
      }
    }
    if (!worst) continue;
    const hit = worst.p.level === 'emergency';
    const who = identity === 'unknown' ? '미확인 비행체' : identity === 'friendly' ? `아군 ${contactName(contact)}` : `${contact.emitter} ${contactName(contact)}`;
    out.push({
      id: `traffic:${contact.id}`, level: hit ? 'emergency' : 'warning', sysId: worst.sysId,
      title: `${who} ${hit ? '충돌 위험' : '접근'}`,
      detail: `${vehicleName(worst.sysId)} 에서 수평 ${Math.round(worst.p.horizontalM)} m · 높이 차 ${Math.round(worst.p.verticalM)} m${identity === 'unknown' ? ' · 신원 신호 없음' : ''}`,
      action: hit ? '내 기체를 먼저 비키기: 멈추고 높이를 낮추거나 복귀' : '위치와 진행 방향 확인. 다가오면 내 기체를 먼저 멈추기',
      command: { label: `${vehicleName(worst.sysId)} 일시 정지`, command: { type: 'HOLD' } },
    });
  }
  return out;
}

/**
 * 조건 목록을 화면에 띄울 경고 목록으로 바꾼다.
 *  - 새 경고·등급 상승만 "새로 발생"으로 돌려준다 (같은 경고 반복 줄이기)
 *  - 비상은 해소돼도 확인 전까지 남고, 경고는 해소되면 사라진다
 *  - 값이 경계에서 흔들릴 때 깜빡이지 않도록 해소 후 2초를 더 둔다
 */
export function reconcileAlerts(
  previous: Alert[],
  conditions: AlertCondition[],
  nowMs: number,
  clearedAt: Map<string, number>,
): { alerts: Alert[]; raised: Alert[] } {
  const byId = new Map(conditions.map((c) => [c.id, c]));
  const alerts: Alert[] = [];
  const raised: Alert[] = [];

  for (const prev of previous) {
    const cond = byId.get(prev.id);
    if (cond) {
      byId.delete(prev.id);
      clearedAt.delete(prev.id);
      const escalated = prev.level === 'warning' && cond.level === 'emergency';
      const reappeared = !prev.active;
      const next: Alert = {
        ...cond, sinceMs: escalated || reappeared ? nowMs : prev.sinceMs, active: true,
        acked: escalated || reappeared ? false : prev.acked,
      };
      alerts.push(next);
      if (escalated || reappeared) raised.push(next);
      continue;
    }
    if (!prev.active) {
      if (!prev.acked) alerts.push(prev); // 해소된 비상: 확인 대기
      continue;
    }
    const gone = clearedAt.get(prev.id) ?? nowMs;
    clearedAt.set(prev.id, gone);
    if (nowMs - gone < 2000) {
      alerts.push(prev);
    } else {
      clearedAt.delete(prev.id);
      if (prev.level === 'emergency' && !prev.acked) alerts.push({ ...prev, active: false });
    }
  }
  for (const cond of byId.values()) {
    const next: Alert = { ...cond, sinceMs: nowMs, active: true, acked: false };
    alerts.push(next);
    raised.push(next);
  }
  alerts.sort((a, b) => (a.level === b.level ? a.sinceMs - b.sinceMs : a.level === 'emergency' ? -1 : 1));
  return { alerts, raised };
}
