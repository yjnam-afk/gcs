/** 비행 전 점검: 이륙을 누르기 전에 GCS 가 스스로 확인할 수 있는 항목들 (순수 계산) */
import { THRESHOLDS } from './alerts';
import type { GcsState, VehicleEntry } from './store';

export interface CheckItem {
  label: string;
  /** ok = 통과, warn = 날 수는 있으나 확인 필요, fail = 이륙하면 안 됨 */
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

/** 기체에서 읽은 페일세이프 설정 (못 읽었으면 null) */
export type ParamValues = Record<string, number | null> | null;

export function preflight(entry: VehicleEntry, state: GcsState, params: ParamValues): CheckItem[] {
  const f = entry.frame;
  const items: CheckItem[] = [];
  const add = (label: string, status: CheckItem['status'], detail: string): void => { items.push({ label, status, detail }); };

  add('연결', state.server === 'ok' && entry.link === 'ok' ? 'ok' : 'fail',
    state.server !== 'ok' ? 'GCS 서버 연결 안 됨' : entry.link === 'ok' ? '기체 값 수신 중' : '기체 값이 오지 않음');
  if (!f) return items;

  const fixOk = f.gpsFix !== 'NO_GPS' && f.gpsFix !== 'NO_FIX' && f.gpsFix !== '2D';
  const gpsOk = fixOk && f.gpsSats >= THRESHOLDS.gpsMinSats && f.gpsHdop <= THRESHOLDS.gpsMaxHdop;
  add('GPS', gpsOk ? 'ok' : 'fail', `${f.gpsFix} · 위성 ${f.gpsSats}개 · HDOP ${f.gpsHdop.toFixed(1)}`);

  add('이륙 지점', entry.info.home ? 'ok' : 'fail', entry.info.home ? '기체가 알려 줌' : '아직 받지 못함 (복귀 지점을 모름)');

  if (f.batteryPct === null) add('배터리', 'warn', '잔량을 알 수 없음');
  else add('배터리', f.batteryPct >= 50 ? 'ok' : f.batteryPct >= 30 ? 'warn' : 'fail', `${Math.round(f.batteryPct)}% · ${f.batteryV.toFixed(1)} V`);

  add('지형 자료', state.terrain === 'world' ? 'ok' : 'warn',
    state.terrain === 'world' ? '지형 높이로 경로를 점검함' : '없음: 평지로 보고 계산함');

  const { fence, zones } = state.airspace;
  add('공역', fence.enabled ? 'ok' : 'warn',
    fence.enabled ? `지오펜스 반경 ${fence.radiusM} m · 상한 ${fence.maxAltM} m · 구역 ${zones.length}곳` : '지오펜스 꺼짐');

  if (!params) add('페일세이프', 'warn', '기체 설정을 읽지 못함');
  else {
    const off: string[] = [];
    if (params.FS_GCS_ENABLE === 0) off.push('GCS 링크 두절');
    if (params.BATT_FS_LOW_ACT === 0 && params.BATT_FS_CRT_ACT === 0) off.push('배터리');
    add('페일세이프', off.length ? 'warn' : 'ok', off.length ? `동작 없음으로 설정됨: ${off.join(', ')}` : '링크 두절·배터리 동작이 설정돼 있음');
    const onVehicle = (params.FENCE_ENABLE ?? 0) >= 1;
    add('기체 쪽 지오펜스', onVehicle ? 'ok' : 'warn',
      onVehicle ? `반경 ${params.FENCE_RADIUS ?? '?'} m · 상한 ${params.FENCE_ALT_MAX ?? '?'} m` : '꺼짐: 링크가 끊기면 범위를 지키지 않음');
  }

  const open = state.alerts.filter((a) => a.active && a.sysId === entry.info.sysId);
  add('열린 경고', open.some((a) => a.level === 'emergency') ? 'fail' : open.length ? 'warn' : 'ok',
    open.length ? open.map((a) => a.title).join(', ') : '없음');
  return items;
}
