/** 비행 전 점검: 이륙을 누르기 전에 GCS 가 스스로 확인할 수 있는 항목들 (순수 계산) */
import { isApproved, nationalBlocking, NATIONAL_LABEL, nationalUnknown } from './airspace';
import { batteryLevel, THRESHOLDS } from './alerts';
import { nearLow, voltLimits, voltsOf, voltText } from './battery';
import type { GcsState, VehicleEntry } from './store';

export interface CheckItem {
  label: string;
  /** ok = 통과, warn = 날 수는 있으나 확인 필요, fail = 이륙하면 안 됨 */
  status: 'ok' | 'warn' | 'fail';
  detail: string;
  /** 통과했을 때 타일에 보일 짧은 값 */
  short: string;
  icon: 'link' | 'gps' | 'home' | 'batt' | 'terrain' | 'fence' | 'law' | 'safe' | 'alert';
  /** 그 자리에서 해결할 수 있으면: 할 일 */
  fix?: { kind: 'push-fence' | 'approve-zone' | 'failsafe' | 'airspace'; label: string; zoneId?: string; zoneName?: string };
}

/** 기체에서 읽은 페일세이프 설정 (못 읽었으면 null) */
export type ParamValues = Record<string, number | null> | null;

export function preflight(entry: VehicleEntry, state: GcsState, params: ParamValues): CheckItem[] {
  const f = entry.frame;
  const items: CheckItem[] = [];
  const add = (icon: CheckItem['icon'], label: string, status: CheckItem['status'], detail: string, short = '', fix?: CheckItem['fix']): void => {
    items.push({ icon, label, status, detail, short: short || detail, ...(fix && status !== 'ok' ? { fix } : {}) });
  };

  add('link', '연결', state.server === 'ok' && entry.link === 'ok' ? 'ok' : 'fail',
    state.server !== 'ok' ? 'GCS 서버 연결 안 됨' : entry.link === 'ok' ? '기체 값 수신 중' : '기체 값이 오지 않음', '정상');
  if (!f) return items;

  const fixOk = f.gpsFix !== 'NO_GPS' && f.gpsFix !== 'NO_FIX' && f.gpsFix !== '2D';
  const gpsOk = fixOk && f.gpsSats >= THRESHOLDS.gpsMinSats && f.gpsHdop <= THRESHOLDS.gpsMaxHdop;
  add('gps', 'GPS', gpsOk ? 'ok' : 'fail', `위성 ${f.gpsSats}개 · 오차 지수 ${f.gpsHdop.toFixed(1)} · ${f.gpsFix}`, `위성 ${f.gpsSats}`);

  add('home', '이륙 지점', entry.info.home ? 'ok' : 'fail', entry.info.home ? '기체가 알려 줌' : '아직 받지 못해 복귀할 곳을 모름', '확인');

  // 전압을 기체에 들어 있는 낮음 기준과 견준다
  const volts = voltText(f.batteryV);
  const { low, critical } = voltLimits(params ?? entry.tuned);
  const level = batteryLevel(entry);
  if (voltsOf(f.batteryV) === null) add('batt', '배터리', 'warn', '전압을 알 수 없음');
  else if (level === 'low' || level === 'critical') add('batt', '배터리', 'fail', low === null ? `${volts} · 교체` : `${volts} · 낮음 기준 ${low.toFixed(1)} V 아래. 교체`);
  else if (low === null && critical === null) add('batt', '배터리', 'warn', `${volts} · 기체에 기준 전압이 없음`, '', { kind: 'failsafe', label: '설정' });
  else add('batt', '배터리', nearLow(f.batteryV, params ?? entry.tuned) ? 'warn' : 'ok', low === null ? volts : `${volts} · 낮음 기준까지 ${Math.max(0, f.batteryV - low).toFixed(1)} V`, volts);

  add('terrain', '지형', state.terrain === 'world' ? 'ok' : 'warn',
    state.terrain === 'world' ? '지형 높이로 경로를 점검함' : '자료가 없어 평지로 보고 계산함', '있음');

  // 국가 공역은 지오펜스와 다른 것이다: 펜스는 우리가 정한 범위, 이것은 법으로 정해진 구역이라 승인이 있어야 난다
  if (nationalUnknown([f], state.nationalCells)) add('law', '비행 승인', 'warn', '국가 공역 자료를 받지 못함. 비행금지·관제권인지 직접 확인');
  else if (state.national) {
    const z = nationalBlocking(f, state.national).find((x) => !isApproved(state.airspace, x.id));
    const zoneName = z ? `${NATIONAL_LABEL[z.kind]} ${z.name}` : '';
    add('law', '비행 승인', z ? 'warn' : 'ok', z ? `지금 자리가 ${zoneName} 안` : '승인이 필요한 구역이 아니거나 승인을 확인함', '문제 없음',
      z ? { kind: 'approve-zone', label: '승인 받음', zoneId: z.id, zoneName } : undefined);
  }
  const { fence } = state.airspace;
  add('fence', '지오펜스 (화면)', fence.enabled ? 'ok' : 'warn',
    fence.enabled ? `반경 ${fence.radiusM} m · 높이 ${fence.maxAltM} m` : '꺼짐. 범위를 벗어나도 알리지 않음', `${fence.radiusM} m`, { kind: 'airspace', label: '켜기' });

  if (!params) add('safe', '끊김 대비', 'warn', '기체 설정을 아직 읽지 못함');
  else {
    const off: string[] = [];
    if (params.FS_GCS_ENABLE === 0) off.push('GCS 링크 두절');
    if (params.BATT_FS_LOW_ACT === 0 && params.BATT_FS_CRT_ACT === 0) off.push('배터리');
    add('safe', '끊김 대비', off.length ? 'warn' : 'ok', off.length ? `${off.join(', ')} 때 기체가 아무것도 하지 않음` : '링크 두절·배터리 동작이 설정돼 있음', '설정됨', { kind: 'failsafe', label: '설정' });
    const onVehicle = (params.FENCE_ENABLE ?? 0) >= 1;
    add('fence', '지오펜스 (기체)', onVehicle ? 'ok' : 'warn',
      onVehicle ? `반경 ${params.FENCE_RADIUS ?? '?'} m · 높이 ${params.FENCE_ALT_MAX ?? '?'} m` : '연결이 끊기면 범위를 지키지 않음', `${params.FENCE_RADIUS ?? '?'} m`,
      fence.enabled ? { kind: 'push-fence', label: '기체에 넣기' } : undefined);
  }

  const open = state.alerts.filter((a) => a.active && a.sysId === entry.info.sysId);
  add('alert', '경고', open.some((a) => a.level === 'emergency') ? 'fail' : open.length ? 'warn' : 'ok',
    open.length ? open.map((a) => a.title).join(', ') : '없음');
  return items;
}
