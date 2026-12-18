/**
 * 기체 설정 창: 실제 기체를 띄우기 전에 맞춰야 하는 것들.
 *  - 설정 항목: 기체 형태 · 비행모드 스위치 · 배터리 · 모터/출력 · 조종기 · 시리얼 포트 · 센서 · 튜닝 (기체 파라미터를 뜻 있는 이름으로 묶은 것)
 *  - 전체 파라미터: 기체에 든 값 전부. 검색 · 고치기 · 파일로 저장 · 파일과 비교해 다른 것만 보기/적용
 *  - 보정 · 시험: 자이로 · 기압 · 수평 · 나침반 보정, 모터 시험, 기체 재시작
 *  - 장비 명령: 짐벌 · 카메라 · 서보 · 릴레이 · 그리퍼 · 속도/고도 변경 · VTOL 전환 · 착륙 중단 · 비상정지
 * 값을 바꾸면 기체가 돌려준 값으로 확인한다. 설정 이름은 ArduPilot(ArduCopter) 기준이며, 기체에 없는 이름은 "기체에 없음" 으로 보인다.
 */
import { vehicleName } from '../core/store';
import { formatDms, parseCoordinate, toMgrs } from '../core/coords';
import type { GeoPoint, VehicleCommand } from '../core/types';
import { paramsToCopy } from '../core/paramCopy';
import { createCalibration } from './CalibrationPane';
import { emit, escapeHtml, h, on, setText, type PanelContext } from './Panel';
import { svg } from './icons';

interface Spec {
  name: string;
  label: string;
  options?: Record<number, string>;
  unit?: string;
  step?: number;
  help?: string;
}
interface Group {
  title: string;
  note?: string;
  params: Spec[];
  /** 이 묶음이 맞춰졌는지 (설정 진행 표시). 판단할 수 없으면 null */
  done?: (v: Record<string, number | null>) => boolean | null;
}

const MODES: Record<number, string> = { 0: 'Stabilize (수동 자세)', 2: 'AltHold (고도 유지)', 3: 'Auto (임무)', 4: 'Guided (GCS 지령)', 5: 'Loiter (위치 유지)', 6: 'RTL (복귀)', 7: 'Circle', 9: 'Land (착륙)', 16: 'PosHold', 17: 'Brake', 21: 'Smart RTL' };
const SERIAL_PROTOCOL: Record<number, string> = { [-1]: '사용 안 함', 1: 'MAVLink 1', 2: 'MAVLink 2', 5: 'GPS', 10: 'FrSky 텔레메트리', 19: 'ADS-B', 23: 'RC 입력', 28: '스크립트', 42: 'DDS/ROS2' };
const BAUD: Record<number, string> = { 9: '9600', 19: '19200', 38: '38400', 57: '57600', 111: '111100', 115: '115200', 230: '230400', 460: '460800', 500: '500000', 921: '921600', 1500: '1500000' };
const SERVO_FN: Record<number, string> = { 0: '사용 안 함', 1: 'RC 통과', 7: '짐벌 요', 8: '짐벌 피치', 9: '짐벌 롤', 10: '카메라 셔터', 28: '그리퍼', 33: '모터 1', 34: '모터 2', 35: '모터 3', 36: '모터 4', 37: '모터 5', 38: '모터 6', 39: '모터 7', 40: '모터 8' };
const set = (v: Record<string, number | null>, name: string): boolean | null => (v[name] === undefined || v[name] === null ? null : (v[name] as number) > 0);

const GROUPS: Group[] = [
  {
    title: '기체 형태', done: (v) => set(v, 'FRAME_CLASS'),
    params: [
      { name: 'FRAME_CLASS', label: '프레임 종류', options: { 0: '정하지 않음', 1: '쿼드', 2: '헥사', 3: '옥타', 4: '옥타쿼드', 5: 'Y6', 6: '헬리', 7: '트라이', 10: '싱글/코액스', 12: '도데카헥사' } },
      { name: 'FRAME_TYPE', label: '배치', options: { 0: '+ (플러스)', 1: 'X', 2: 'V', 3: 'H', 4: 'V-Tail', 5: 'A-Tail', 12: 'BetaFlight X', 13: 'DJI X', 14: 'CW X' } },
    ],
  },
  {
    title: '비행모드 스위치', note: '조종기의 모드 스위치 여섯 자리에 걸 모드',
    params: [
      { name: 'FLTMODE_CH', label: '모드 스위치 채널' },
      ...[1, 2, 3, 4, 5, 6].map((i) => ({ name: `FLTMODE${i}`, label: `자리 ${i}`, options: MODES })),
    ],
  },
  {
    title: '전원 · 배터리', done: (v) => set(v, 'BATT_MONITOR'),
    params: [
      { name: 'BATT_MONITOR', label: '배터리 측정', options: { 0: '끔', 3: '전압만', 4: '전압 + 전류', 5: 'Solo', 6: 'Bebop', 7: 'SMBus', 8: 'DroneCAN' } },
      { name: 'BATT_CAPACITY', label: '용량', unit: 'mAh', step: 50 },
      { name: 'BATT_VOLT_MULT', label: '전압 배율', step: 0.01, help: '전압계로 잰 값 ÷ 기체가 읽은 값 × 지금 배율' },
      { name: 'BATT_AMP_PERVLT', label: '전류 배율 (A/V)', step: 0.1 },
      { name: 'BATT_LOW_VOLT', label: '낮음 기준 전압', unit: 'V', step: 0.1 },
      { name: 'BATT_CRT_VOLT', label: '위험 기준 전압', unit: 'V', step: 0.1 },
      { name: 'BATT_LOW_MAH', label: '낮음 기준 잔량', unit: 'mAh', step: 50 },
      { name: 'BATT_CRT_MAH', label: '위험 기준 잔량', unit: 'mAh', step: 50 },
    ],
  },
  {
    title: '모터 · 출력',
    params: [
      { name: 'MOT_SPIN_ARM', label: '시동 때 회전', step: 0.01 },
      { name: 'MOT_SPIN_MIN', label: '비행 중 최소 회전', step: 0.01 },
      { name: 'MOT_THST_HOVER', label: '제자리 비행 출력', step: 0.01 },
      { name: 'MOT_PWM_MIN', label: 'ESC PWM 최소', unit: 'µs' },
      { name: 'MOT_PWM_MAX', label: 'ESC PWM 최대', unit: 'µs' },
      ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => ({ name: `SERVO${i}_FUNCTION`, label: `출력 ${i} 기능`, options: SERVO_FN })),
    ],
  },
  {
    title: '조종기', note: '스틱 끝값은 조종기를 실제로 움직여 맞춰야 한다. 여기서는 기체에 저장된 값을 보고 고친다',
    params: [
      { name: 'RCMAP_ROLL', label: '롤 채널' }, { name: 'RCMAP_PITCH', label: '피치 채널' }, { name: 'RCMAP_THROTTLE', label: '스로틀 채널' }, { name: 'RCMAP_YAW', label: '요 채널' },
      ...[1, 2, 3, 4].flatMap((i) => [
        { name: `RC${i}_MIN`, label: `채널 ${i} 최소`, unit: 'µs' }, { name: `RC${i}_TRIM`, label: `채널 ${i} 중립`, unit: 'µs' }, { name: `RC${i}_MAX`, label: `채널 ${i} 최대`, unit: 'µs' },
      ]),
    ],
  },
  {
    title: '시리얼 포트',
    params: [1, 2, 3, 4, 5].flatMap((i) => [
      { name: `SERIAL${i}_PROTOCOL`, label: `포트 ${i} 용도`, options: SERIAL_PROTOCOL },
      { name: `SERIAL${i}_BAUD`, label: `포트 ${i} 속도`, options: BAUD },
    ]),
  },
  {
    title: '센서 · 선택 장치',
    params: [
      { name: 'COMPASS_USE', label: '나침반 사용', options: { 0: '안 씀', 1: '씀' } },
      { name: 'COMPASS_AUTODEC', label: '편각 자동', options: { 0: '끔', 1: '켬' } },
      { name: 'GPS_TYPE', label: 'GPS 종류', options: { 0: '없음', 1: '자동', 2: 'u-blox', 5: 'NMEA', 9: 'DroneCAN', 17: 'u-blox RTK 기준', 18: 'u-blox RTK 이동' } },
      { name: 'RNGFND1_TYPE', label: '거리계', options: { 0: '없음', 1: '아날로그', 8: 'LightWare 시리얼', 10: 'MAVLink', 20: 'Benewake TFmini' } },
      { name: 'FLOW_TYPE', label: '옵티컬 플로', options: { 0: '없음', 1: 'PX4Flow', 5: 'MAVLink', 6: 'DroneCAN' } },
      { name: 'PRX1_TYPE', label: '근접 센서', options: { 0: '없음', 2: 'MAVLink', 4: '거리계', 5: 'RPLidar' } },
      { name: 'MNT1_TYPE', label: '짐벌', options: { 0: '없음', 1: '서보', 3: 'AlexMos', 4: 'SToRM32 MAVLink', 6: 'MAVLink v2', 8: 'Siyi' } },
      { name: 'CAM1_TYPE', label: '카메라 셔터', options: { 0: '없음', 1: '서보', 2: '릴레이', 5: 'MAVLink', 6: 'MAVLink v2' } },
    ],
  },
  {
    title: '비행 한계 · 속도',
    params: [
      { name: 'WPNAV_SPEED', label: '임무 수평 속도', unit: 'cm/s', step: 50 },
      { name: 'WPNAV_SPEED_UP', label: '임무 상승 속도', unit: 'cm/s', step: 10 },
      { name: 'WPNAV_SPEED_DN', label: '임무 하강 속도', unit: 'cm/s', step: 10 },
      { name: 'WPNAV_RADIUS', label: '경로점 도달 반경', unit: 'cm', step: 10 },
      { name: 'PILOT_SPEED_UP', label: '수동 상승 속도', unit: 'cm/s', step: 10 },
      { name: 'LAND_SPEED', label: '착륙 하강 속도', unit: 'cm/s', step: 5 },
      { name: 'RTL_ALT', label: '복귀 고도', unit: 'cm', step: 100 },
      { name: 'DISARM_DELAY', label: '착지 후 자동 시동 꺼짐', unit: '초' },
      { name: 'ARMING_CHECK', label: '시동 전 점검 (1 = 전부)', help: '0 으로 두면 시동 전 점검을 건너뛴다' },
    ],
  },
  {
    title: '튜닝', note: '값을 잘못 넣으면 기체가 떨거나 뒤집힌다. 조금씩 바꾸고 낮은 고도에서 확인한다',
    params: [
      { name: 'ATC_RAT_RLL_P', label: '롤 각속도 P', step: 0.001 }, { name: 'ATC_RAT_RLL_I', label: '롤 각속도 I', step: 0.001 }, { name: 'ATC_RAT_RLL_D', label: '롤 각속도 D', step: 0.0001 },
      { name: 'ATC_RAT_PIT_P', label: '피치 각속도 P', step: 0.001 }, { name: 'ATC_RAT_PIT_I', label: '피치 각속도 I', step: 0.001 }, { name: 'ATC_RAT_PIT_D', label: '피치 각속도 D', step: 0.0001 },
      { name: 'ATC_RAT_YAW_P', label: '요 각속도 P', step: 0.001 }, { name: 'ATC_RAT_YAW_I', label: '요 각속도 I', step: 0.001 },
      { name: 'ATC_ANG_RLL_P', label: '롤 각도 P', step: 0.1 }, { name: 'ATC_ANG_PIT_P', label: '피치 각도 P', step: 0.1 }, { name: 'ATC_ANG_YAW_P', label: '요 각도 P', step: 0.1 },
      { name: 'PSC_POSXY_P', label: '수평 위치 P', step: 0.1 }, { name: 'PSC_VELXY_P', label: '수평 속도 P', step: 0.1 }, { name: 'PSC_POSZ_P', label: '고도 P', step: 0.1 },
      { name: 'INS_GYRO_FILTER', label: '자이로 필터', unit: 'Hz' }, { name: 'INS_ACCEL_FILTER', label: '가속도 필터', unit: 'Hz' },
    ],
  },
];

type Tab = 'guide' | 'all' | 'cal' | 'gear' | 'logs';
interface LogList { recording: string | null; dir: string | null; files: Array<{ name: string; bytes: number; modifiedMs: number }> }

export function mountSetupPanel(ctx: PanelContext, parent: HTMLElement): void {
  const el = h('div', 'setup-panel');
  const toggle = h('button', 'tool-button setup-toggle', '기체 설정');
  toggle.title = '기체 형태 · 배터리 · 비행모드 · 보정 · 전체 파라미터 · 장비 명령';
  const body = h('div', 'setup-body');
  const head = h('div', 'setup-head');
  const title = h('div', 'setup-title', '기체 설정');
  const tabs = h('div', 'setup-tabs');
  const close = h('button', 'tool-button', '닫기');
  const status = h('div', 'setup-status');
  const pane = h('div', 'setup-pane');
  head.append(title, tabs, close);
  body.append(head, status, pane);
  el.append(toggle, body);
  parent.append(el);

  let tab: Tab = 'guide';
  const TAB_LABEL: Record<Tab, string> = { guide: '설정 항목', all: '전체 파라미터', cal: '보정 · 시험', gear: '장비 명령', logs: '비행 기록' };
  const tabButtons = (Object.keys(TAB_LABEL) as Tab[]).map((t) => {
    const b = h('button', 'tool-button', TAB_LABEL[t]);
    b.addEventListener('click', () => { tab = t; paneKey = ''; if (t === 'logs') loadLogs(); render(); });
    tabs.append(b);
    return [t, b] as const;
  });

  /** 기체별로 받아 둔 전체 파라미터 */
  const cache = new Map<number, Record<string, number | null>>();
  const loading = new Set<number>();
  /** 불러온 파일의 값 (비교용) */
  let fileValues: Record<string, number> | null = null;
  let fileName = '';
  let filter = '';
  let onlyDiff = false;
  let message: { text: string; kind: 'ok' | 'fail' | 'wait' } | null = null;
  let paneKey = '';
  let logList: LogList | null = null;
  const loadLogs = (): void => {
    void fetch('/link/logs').then((r) => r.json() as Promise<LogList>).then((l) => { logList = l; paneKey = ''; render(); }, () => say('비행 기록 목록을 받지 못했습니다.', 'fail'));
  };

  const say = (text: string, kind: 'ok' | 'fail' | 'wait'): void => { message = { text, kind }; render(); };
  const current = (): number | null => ctx.store.state.selectedSysId;
  const calibration = createCalibration(ctx, say);

  async function load(sysId: number): Promise<void> {
    if (loading.has(sysId)) return;
    loading.add(sysId);
    say('기체에서 전체 파라미터를 받는 중… (실기체는 수백~천 개라 수십 초 걸릴 수 있습니다)', 'wait');
    const r = await ctx.session.listParams(sysId);
    loading.delete(sysId);
    if (r.ok && r.values) {
      cache.set(sysId, r.values);
      say(r.missing ? `파라미터 ${r.count}개 중 ${r.missing}개를 받지 못했습니다. 다시 받기를 눌러 주세요.` : `파라미터 ${Object.keys(r.values).length}개를 받았습니다.`, r.missing ? 'fail' : 'ok');
    } else say(`파라미터를 받지 못함: ${r.message ?? '응답 없음'}`, 'fail');
    paneKey = '';
    render();
  }

  async function write(sysId: number, name: string, value: number): Promise<boolean> {
    say(`${name} = ${value} 보내는 중…`, 'wait');
    const r = await ctx.session.setParam(sysId, name, value);
    const values = cache.get(sysId);
    if (values && r.values && r.values[name] !== undefined) values[name] = r.values[name];
    say(r.ok ? `${name} = ${r.values?.[name] ?? value} (기체가 확인함)` : `변경 실패 — ${r.message ?? name}`, r.ok ? 'ok' : 'fail');
    paneKey = '';
    render();
    return r.ok;
  }

  async function run(label: string, command: VehicleCommand, confirmText?: string): Promise<void> {
    const id = current();
    if (id === null) return say('선택한 기체가 없습니다.', 'fail');
    if (confirmText && !window.confirm(`${vehicleName(id)} · ${confirmText}`)) return;
    say(`${vehicleName(id)} ← ${label} · 기체 응답 대기`, 'wait');
    const r = await ctx.session.command(id, command);
    say(r.ok ? `${vehicleName(id)} · ${label} 수락됨` : `${vehicleName(id)} · ${label} 거부: ${r.message ?? '사유 없음'}`, r.ok ? 'ok' : 'fail');
  }

  /** 관심 지점: 그 자리 표면 높이(해발)를 읽어 함께 보낸다 */
  async function roi(point: GeoPoint): Promise<void> {
    const [surface] = await ctx.session.samplerFor(current())([point]);
    const home = ctx.store.selected?.info.home;
    const alt = surface ?? home?.altMslM;
    if (alt === undefined || alt === null) return say('그 지점의 높이를 알 수 없어 ROI 를 보내지 않았습니다.', 'fail');
    await run('카메라로 지점 보기 (ROI)', { type: 'ROI', latDeg: point.latDeg, lonDeg: point.lonDeg, altMslM: alt });
  }
  on<GeoPoint>(ctx.bus, 'roi-picked', (point) => {
    if (!el.classList.contains('open')) { el.classList.add('open'); tab = 'gear'; paneKey = ''; }
    void roi(point);
  });
  /** 좌표 입력 칸의 글자를 좌표로. 못 읽으면 알리고 null */
  function typedPoint(): GeoPoint | null {
    const text = (pane.querySelector('[data-in="coord"]') as HTMLInputElement | null)?.value ?? '';
    const p = parseCoordinate(text);
    if (!p) { say('좌표를 읽지 못했습니다. 예: 37.5124, 127.0613 · 37°30\'44"N 127°03\'40"E · 52S CG 28800 52500 · 52S 328800 4152500', 'fail'); return null; }
    return p;
  }

  // ---- 값 고치기: 입력이 바뀌면 바로 보낸다
  pane.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    const id = current();
    const name = t.dataset.param;
    if (t.id === 'setup-filter' || t.id === 'setup-diff') return;
    if (!name || id === null) return;
    const value = Number(t.value);
    if (!Number.isFinite(value)) return say(`${name}: 숫자가 아닙니다.`, 'fail');
    void write(id, name, value);
  });
  pane.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement;
    if (t.id === 'setup-filter') { filter = t.value.trim().toUpperCase(); renderRows(); }
    if (t.id === 'setup-diff') { onlyDiff = t.checked; renderRows(); }
  });
  pane.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest('button');
    const id = current();
    if (!t || id === null) return;
    const act = t.dataset.act;
    const num = (key: string): number => Number((pane.querySelector(`[data-in="${key}"]`) as HTMLInputElement | null)?.value);
    if (act === 'reload') void load(id);
    else if (act === 'copy-compare') void compareFleet(id);
    else if (act === 'copy-write') void writeFleet();
    else if (act === 'logs') loadLogs();
    else if (act === 'save') saveFile(id);
    else if (act === 'open') openFile();
    else if (act === 'apply-file') void applyFile(id);
    else if (act === 'cal') void run(t.textContent ?? '보정', { type: 'CALIBRATE', what: t.dataset.what as 'gyro' }, t.dataset.confirm);
    else if (act === 'motor') void run(`모터 ${num('motor')} 시험`, { type: 'MOTOR_TEST', motor: num('motor'), throttlePct: num('thr'), seconds: num('sec') }, `모터 ${num('motor')}번을 ${num('thr')} % 로 ${num('sec')}초 돌립니다. 프로펠러를 떼었는지 확인하세요. 계속할까요?`);
    else if (act === 'reboot') void run('기체 재시작', { type: 'REBOOT' }, '기체(비행 제어기)를 재시작합니다. 계속할까요?');
    else if (act === 'gimbal') void run('짐벌', { type: 'GIMBAL', pitchDeg: num('gp'), yawDeg: num('gy') });
    else if (act === 'gimbal-preset') void run('짐벌', { type: 'GIMBAL', pitchDeg: Number(t.dataset.pitch), yawDeg: 0 });
    else if (act === 'roi-none') void run('ROI 해제', { type: 'ROI_NONE' });
    else if (act === 'photo') void run('사진 촬영', { type: 'CAMERA_PHOTO' });
    else if (act === 'rec') void run(t.dataset.on === '1' ? '녹화 시작' : '녹화 정지', { type: 'CAMERA_VIDEO', on: t.dataset.on === '1' });
    else if (act === 'zoom') void run('카메라 줌', { type: 'CAMERA_ZOOM', percent: num('zoom') });
    else if (act === 'servo') void run(`서보 ${num('sch')}`, { type: 'SET_SERVO', channel: num('sch'), pwm: num('spwm') });
    else if (act === 'relay') void run(`릴레이 ${num('rno')}`, { type: 'SET_RELAY', relay: num('rno'), on: t.dataset.on === '1' });
    else if (act === 'grip') void run(t.dataset.release === '1' ? '투하(그리퍼 놓기)' : '그리퍼 잡기', { type: 'GRIPPER', release: t.dataset.release === '1' }, t.dataset.release === '1' ? '그리퍼를 놓습니다 (투하). 계속할까요?' : undefined);
    else if (act === 'speed') void run('속도 변경', { type: 'CHANGE_SPEED', speedMs: num('spd') });
    else if (act === 'alt') void run('고도 변경', { type: 'CHANGE_ALT', altRelM: num('alt') }, `지금 자리에서 이륙 지점 기준 ${num('alt')} m 로 고도를 바꿉니다. 계속할까요?`);
    else if (act === 'vtol') void run(t.dataset.to === 'fw' ? '고정익 전환' : '멀티콥터 전환', { type: 'VTOL_TRANSITION', to: t.dataset.to as 'fw' | 'mc' }, `${t.dataset.to === 'fw' ? '고정익' : '멀티콥터'} 비행으로 전환합니다. 계속할까요?`);
    else if (act === 'goaround') void run('착륙 중단', { type: 'GO_AROUND' });
    else if (act === 'seq') void run(`임무 ${num('seq')}번부터`, { type: 'SET_CURRENT', index: num('seq') - 1 });
    else if (act === 'coord-show' || act === 'coord-go' || act === 'coord-roi') {
      const p = typedPoint();
      if (!p) return;
      say(`${p.latDeg.toFixed(6)}, ${p.lonDeg.toFixed(6)} · ${formatDms(p)} · ${toMgrs(p)}`, 'ok');
      if (act === 'coord-show') emit<GeoPoint>(ctx.bus, 'map-focus', p);
      else if (act === 'coord-roi') void roi(p);
      else { el.classList.remove('open'); emit<GeoPoint>(ctx.bus, 'goto-picked', p); }
    }
    else if (act === 'estop') {
      const word = window.prompt(`${vehicleName(id)} 비상정지: 공중에서도 모터가 즉시 꺼지고 기체는 추락합니다.\n정말 보내려면 "정지" 를 입력하세요.`);
      if (word === '정지') void run('비상정지', { type: 'EMERGENCY_STOP' });
    }
  });

  function saveFile(sysId: number): void {
    const values = cache.get(sysId);
    if (!values) return;
    // Mission Planner 의 .param 과 같은 꼴 (이름,값) 이라 서로 주고받을 수 있다
    const text = Object.keys(values).sort().filter((k) => values[k] !== null).map((k) => `${k},${values[k]}`).join('\r\n') + '\r\n';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    a.download = `vehicle${sysId}_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.param`;
    a.click();
    URL.revokeObjectURL(a.href);
  }
  function openFile(): void {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.param,.parm,.params,.txt';
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return;
      void file.text().then((text) => {
        const out: Record<string, number> = {};
        for (const line of text.split(/\r?\n/)) {
          const m = /^\s*([A-Z0-9_]{1,16})\s*[,\s=]\s*(-?[0-9.eE+-]+)\s*(?:#.*)?$/.exec(line);
          if (m && Number.isFinite(Number(m[2]))) out[m[1]] = Number(m[2]);
        }
        if (!Object.keys(out).length) return say('파일에서 파라미터를 찾지 못했습니다 (이름,값 형식이어야 합니다).', 'fail');
        fileValues = out;
        fileName = file.name;
        onlyDiff = true;
        paneKey = '';
        say(`${file.name}: ${Object.keys(out).length}개를 읽었습니다. 기체와 다른 값만 보입니다.`, 'ok');
      });
    });
    input.click();
  }
  const differs = (a: number | null | undefined, b: number): boolean => a === null || a === undefined || Math.abs(a - b) > Math.max(1e-6, Math.abs(b) * 1e-5);
  async function applyFile(sysId: number): Promise<void> {
    const values = cache.get(sysId);
    if (!values || !fileValues) return;
    const todo = Object.keys(fileValues).filter((k) => values[k] !== undefined && values[k] !== null && differs(values[k], fileValues![k]));
    if (!todo.length) return say('기체와 다른 값이 없습니다.', 'ok');
    if (!window.confirm(`${vehicleName(sysId)} 에 ${fileName} 의 값 ${todo.length}개를 씁니다. 기체에 없는 이름은 건너뜁니다. 계속할까요?`)) return;
    const failed: string[] = [];
    for (let i = 0; i < todo.length; i += 1) {
      say(`파일 값 쓰는 중… ${i + 1}/${todo.length} (${todo[i]})`, 'wait');
      const r = await ctx.session.setParam(sysId, todo[i], fileValues[todo[i]]);
      if (r.values && r.values[todo[i]] !== undefined) values[todo[i]] = r.values[todo[i]];
      if (!r.ok) failed.push(todo[i]);
    }
    paneKey = '';
    say(failed.length ? `${todo.length}개 중 ${failed.length}개 실패: ${failed.slice(0, 8).join(', ')}${failed.length > 8 ? ' …' : ''}` : `${todo.length}개를 모두 썼습니다 (기체가 확인함).`, failed.length ? 'fail' : 'ok');
  }

  /** 이 기체의 설정을 같은 기종의 나머지 기체에 맞춘다: 전부 읽어 견주고 → 다른 값만 보여 주고 → 확인받고 쓴다 */
  type CopyPlan = { base: number; rows: Array<{ sysId: number; list: ReturnType<typeof paramsToCopy>; note: string }> };
  let copyPlan: CopyPlan | null = null;
  let copying = false;
  const peers = (baseId: number): number[] => {
    const all = ctx.store.state.vehicles;
    const b = all[baseId]?.info;
    return Object.values(all).filter((v) => v.info.sysId !== baseId && v.info.vehicleType === b?.vehicleType && v.info.autopilot === b?.autopilot).map((v) => v.info.sysId);
  };
  async function compareFleet(baseId: number): Promise<void> {
    if (copying) return;
    copying = true;
    const plan: CopyPlan = { base: baseId, rows: [] };
    const base = await ctx.session.listParams(baseId);
    if (!base.ok || !base.values || base.missing) { copying = false; return say('기준 기체의 설정을 다 읽지 못했습니다. 다시 눌러 주세요.', 'fail'); }
    const ids = peers(baseId);
    for (let i = 0; i < ids.length; i += 1) {
      say(`${vehicleName(ids[i])} 설정 읽는 중… ${i + 1}/${ids.length}`, 'wait');
      const v = ctx.store.state.vehicles[ids[i]];
      if (v.link !== 'ok') { plan.rows.push({ sysId: ids[i], list: [], note: '연결 끊김 · 건너뜀' }); continue; }
      if (v.frame?.armed) { plan.rows.push({ sysId: ids[i], list: [], note: '시동 걸림 · 건너뜀' }); continue; }
      const r = await ctx.session.listParams(ids[i]);
      if (!r.ok || !r.values) { plan.rows.push({ sysId: ids[i], list: [], note: '읽지 못함 · 건너뜀' }); continue; }
      const list = paramsToCopy(base.values, r.values);
      plan.rows.push({ sysId: ids[i], list, note: list.length ? '' : '이미 같음' });
    }
    copying = false;
    copyPlan = plan;
    const n = plan.rows.filter((r) => r.list.length).length;
    paneKey = '';
    say(n ? `${n}대가 ${vehicleName(baseId)} 와 다릅니다.` : '모두 같거나 쓸 수 있는 기체가 없습니다.', 'ok');
  }
  async function writeFleet(): Promise<void> {
    if (!copyPlan || copying) return;
    copying = true;
    const jobs = copyPlan.rows.filter((r) => r.list.length);
    for (const row of jobs) {
      const failed: string[] = [];
      for (let i = 0; i < row.list.length; i += 1) {
        if (ctx.store.state.vehicles[row.sysId]?.frame?.armed) { failed.push('시동이 걸려 중단'); break; }
        say(`${vehicleName(row.sysId)} 에 쓰는 중… ${i + 1}/${row.list.length}`, 'wait');
        const r = await ctx.session.setParam(row.sysId, row.list[i].name, row.list[i].to);
        if (!r.ok) failed.push(row.list[i].name);
      }
      row.note = failed.length ? `실패 ${failed.length}개: ${failed.slice(0, 4).join(', ')}` : `${row.list.length}개 맞춤 ✓`;
      row.list = [];
      cache.delete(row.sysId);
    }
    copying = false;
    paneKey = '';
    const bad = copyPlan.rows.filter((r) => r.note.startsWith('실패')).length;
    say(bad ? `${bad}대에서 일부 값을 쓰지 못했습니다.` : `${jobs.length}대를 맞췄습니다 (기체가 확인함).`, bad ? 'fail' : 'ok');
  }
  const copyHtml = (id: number): string => {
    const n = peers(id).length;
    if (!n) return '';
    const p = copyPlan?.base === id ? copyPlan : null;
    const total = p?.rows.reduce((a, r) => a + r.list.length, 0) ?? 0;
    return `<div class="setup-bar"><button class="tool-button" data-act="copy-compare" title="기체 번호 · 센서 보정값 · 조종기 끝값은 옮기지 않습니다">같은 기종 ${n}대를 이 기체에 맞추기</button>${total ? `<button class="tool-button active" data-act="copy-write">다른 값 ${total}개 쓰기</button>` : ''}</div>`
      + (p ? p.rows.map((r) => `<details class="setup-group"><summary>${escapeHtml(vehicleName(r.sysId))}<span class="setup-have">${r.note || `다른 값 ${r.list.length}개`}</span></summary>${r.list.map((x) => `<div class="safety-param"><span>${escapeHtml(x.name)}</span><span>${Number(x.from.toPrecision(6))} → ${Number(x.to.toPrecision(6))}</span></div>`).join('')}</details>`).join('') : '');
  };

  const control = (spec: Spec, raw: number | null | undefined): string => {
    if (raw === null || raw === undefined) return '<span class="safety-missing">기체에 없음</span>';
    if (spec.options) {
      const known = spec.options[raw] !== undefined;
      return `<select data-param="${spec.name}">${Object.entries(spec.options).map(([v, text]) => `<option value="${v}"${Number(v) === raw ? ' selected' : ''}>${escapeHtml(text)}</option>`).join('')}${known ? '' : `<option value="${raw}" selected>값 ${raw}</option>`}</select>`;
    }
    return `<span><input type="number" data-param="${spec.name}" value="${Math.round(raw * 1e6) / 1e6}" step="${spec.step ?? 1}"> ${spec.unit ?? ''}</span>`;
  };

  /** 전체 파라미터 표의 줄만 다시 그린다 (검색어를 치는 동안 입력 칸이 사라지지 않게) */
  function renderRows(): void {
    const box = pane.querySelector('.setup-rows');
    const id = current();
    const values = id === null ? null : cache.get(id);
    if (!box || !values) return;
    const names = Object.keys(values).sort().filter((k) => (!filter || k.includes(filter)) && (!onlyDiff || !fileValues || (fileValues[k] !== undefined && differs(values[k], fileValues[k]))));
    const shown = names.slice(0, 400);
    box.innerHTML = shown.map((k) => {
      const fv = fileValues?.[k];
      const diff = fv !== undefined && differs(values[k], fv);
      return `<div class="setup-row${diff ? ' diff' : ''}"><span class="setup-name">${escapeHtml(k)}</span><input type="number" data-param="${escapeHtml(k)}" value="${values[k] === null ? '' : Number((values[k] as number).toPrecision(7))}" step="any">${fv !== undefined ? `<span class="setup-file">파일 ${fv}</span>` : '<span></span>'}</div>`;
    }).join('') + (names.length > shown.length ? `<div class="airspace-note">${names.length}개 중 400개만 보입니다. 검색어로 좁혀 주세요.</div>` : names.length ? '' : '<div class="airspace-note">해당하는 파라미터가 없습니다.</div>');
    const count = pane.querySelector('.setup-count');
    if (count) setText(count as HTMLElement, `${names.length} / ${Object.keys(values).length}개`);
  }

  function render(): void {
    if (!el.classList.contains('open')) return;
    const id = current();
    const entry = id === null ? null : ctx.store.state.vehicles[id];
    setText(title, id === null ? '기체 설정' : `기체 설정 · ${vehicleName(id)}`);
    for (const [t, b] of tabButtons) b.classList.toggle('active', t === tab);
    status.className = `setup-status ${message?.kind ?? ''}`;
    setText(status, message?.text ?? '');
    if (id === null || !entry) {
      pane.innerHTML = '<div class="airspace-note">선택한 기체가 없습니다.</div>';
      paneKey = '';
      return;
    }
    const values = cache.get(id) ?? null;
    if (!values && !loading.has(id) && entry.link === 'ok' && (tab === 'guide' || tab === 'all') && !message) void load(id);
    const armed = !!entry.frame?.armed;
    calibration.update(id, armed);
    const key = `${peers(id).length}|${tab}|${id}|${values ? Object.keys(values).length : 0}|${armed}|${fileName}|${logList ? logList.files.length + (logList.recording ?? '') : ''}`;
    if (key === paneKey) return;
    paneKey = key;
    if (tab === 'guide') {
      pane.innerHTML = !values ? '<div class="airspace-note">파라미터를 받는 중입니다…</div>' : copyHtml(id) + GROUPS.map((g) => {
        const present = g.params.filter((p) => values[p.name] !== undefined && values[p.name] !== null);
        const done = g.done ? g.done(values) : null;
        const mark = done === null ? '' : done ? '<span class="setup-done ok">맞춰짐</span>' : '<span class="setup-done todo">아직 안 맞춤</span>';
        return `<details class="setup-group"${done === false ? ' open' : ''}><summary>${escapeHtml(g.title)} ${mark}<span class="setup-have">${present.length}/${g.params.length}</span></summary>
          ${g.note ? `<div class="airspace-note">${escapeHtml(g.note)}</div>` : ''}
          ${g.params.map((p) => `<div class="safety-param" title="${escapeHtml(p.help ?? p.name)}"><span>${escapeHtml(p.label)} <i class="setup-id">${p.name}</i></span>${control(p, values[p.name])}</div>`).join('')}</details>`;
      }).join('');
    } else if (tab === 'all') {
      pane.innerHTML = `<div class="setup-bar">
          <input id="setup-filter" type="search" placeholder="이름으로 찾기 (예: BATT, FENCE)" value="${escapeHtml(filter)}">
          <span class="setup-count"></span>
          <button class="tool-button" data-act="reload">다시 받기</button>
          <button class="tool-button" data-act="save">파일로 저장</button>
          <button class="tool-button" data-act="open">파일 불러와 비교</button>
        </div>
        ${fileValues ? `<div class="setup-bar"><label class="check"><input id="setup-diff" type="checkbox"${onlyDiff ? ' checked' : ''}> ${escapeHtml(fileName)} 과 다른 값만</label><button class="tool-button" data-act="apply-file">다른 값을 기체에 쓰기</button></div>` : ''}
        <div class="setup-rows">${values ? '' : '<div class="airspace-note">파라미터를 받는 중입니다…</div>'}</div>`;
      renderRows();
    } else if (tab === 'cal') {
      const off = armed ? ' disabled' : '';
      pane.innerHTML = `${armed ? '<div class="airspace-note">시동이 걸려 있어 보정·시험을 할 수 없습니다.</div>' : ''}
        <div class="setup-group-title">따라 하기</div>
        <div class="cal-slot"></div>
        <div class="setup-group-title">평평한 곳에 두고</div>
        <div class="setup-bar">
          <button class="tool-button" data-act="cal" data-what="gyro"${off}>자이로 보정</button>
          <button class="tool-button" data-act="cal" data-what="baro"${off}>기압계 보정</button>
          <button class="tool-button" data-act="cal" data-what="level"${off} data-confirm="지금 자세를 수평으로 기억합니다. 기체가 평평한 곳에 있습니까?">수평 보정</button>
        </div>
        <div class="setup-group-title">모터 시험</div>
        <div class="airspace-note">프로펠러를 반드시 뗀 뒤에 합니다. 출력은 30 % 까지, 시간은 10초까지만 보냅니다.</div>
        <div class="setup-bar">
          <label>모터 <input type="number" data-in="motor" value="1" min="1" max="12"></label>
          <label>출력 % <input type="number" data-in="thr" value="8" min="0" max="30"></label>
          <label>초 <input type="number" data-in="sec" value="2" min="1" max="10"></label>
          <button class="tool-button warn" data-act="motor"${off}>모터 돌리기</button>
        </div>
        <div class="setup-group-title">기체</div>
        <div class="setup-bar"><button class="tool-button warn" data-act="reboot"${off}>기체 재시작</button></div>`;
      pane.querySelector('.cal-slot')?.append(calibration.el);
    } else if (tab === 'logs') {
      const mb = (n: number): string => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : `${(n / 1e6).toFixed(1)} MB`);
      pane.innerHTML = `<div class="airspace-note">기체와 주고받은 MAVLink 를 서버가 그대로 남긴 파일(.tlog)입니다. Mission Planner · QGroundControl · MAVExplorer 에서도 열립니다. 내장 시뮬레이션만 돌릴 때는 남기지 않습니다 (서버를 GCS_TLOG=1 로 켜면 남깁니다).</div>
        <div class="setup-bar"><button class="tool-button" data-act="logs">목록 새로 고침</button><span class="setup-count">${logList ? (logList.dir ? `폴더 ${escapeHtml(logList.dir)} · ${logList.recording ? `지금 기록 중: ${escapeHtml(logList.recording)}` : '지금은 기록하지 않음'}` : '이 서버는 비행 기록을 남기지 않게 켜져 있습니다') : '받는 중…'}</span></div>
        <div class="setup-rows">${(logList?.files ?? []).map((f) => `<div class="setup-row"><span class="setup-name">${escapeHtml(f.name)}</span><span>${mb(f.bytes)} · ${new Date(f.modifiedMs).toLocaleString('ko-KR')}</span><span class="setup-files"><a class="setup-file" href="/?replay=${encodeURIComponent(f.name)}" target="_blank" rel="noopener">▶ 재생</a><a class="setup-file" href="/link/logs/${encodeURIComponent(f.name)}" download>내려받기</a></span></div>`).join('') || (logList ? '<div class="airspace-note">남은 기록이 없습니다.</div>' : '')}</div>`;
    } else {
      const head = (icon: string, title: string, note = ''): string => `<div class="gear-head"><span class="gear-icon">${svg(icon, 17)}</span><b>${title}</b><span class="gear-sub">${note}</span></div>`;
      pane.innerHTML = `<div class="gear-grid">
        <section class="gear-card">
          ${head('camera', '카메라', '짐벌이 없으면 거부됨')}
          <div class="gear-seg">
            <button data-act="gimbal-preset" data-pitch="0">전방</button>
            <button data-act="gimbal-preset" data-pitch="-45">45° 아래</button>
            <button data-act="gimbal-preset" data-pitch="-90">바로 아래</button>
          </div>
          <div class="gear-seg">
            <button data-act="photo">사진</button>
            <button data-act="rec" data-on="1">녹화 시작</button>
            <button data-act="rec" data-on="0">녹화 정지</button>
          </div>
          <div class="gear-row"><span>줌</span><span class="gear-field"><input type="number" data-in="zoom" value="0" min="0" max="100"><i>%</i></span><button class="gear-go" data-act="zoom">보내기</button></div>
          <details class="gear-more"><summary>각도 직접 넣기</summary>
            <div class="gear-row"><span>위아래</span><span class="gear-field"><input type="number" data-in="gp" value="-30" min="-90" max="45"><i>°</i></span><span></span></div>
            <div class="gear-row"><span>좌우</span><span class="gear-field"><input type="number" data-in="gy" value="0" min="-180" max="180"><i>°</i></span><button class="gear-go" data-act="gimbal">보내기</button></div>
            <div class="gear-row"><span>보던 지점 풀기</span><span></span><button class="gear-go" data-act="roi-none">풀기</button></div>
          </details>
        </section>
        <section class="gear-card">
          ${head('box', '짐 · 투하', '그리퍼가 없으면 거부됨')}
          <div class="gear-seg two">
            <button data-act="grip" data-release="0">잡기</button>
            <button class="warn" data-act="grip" data-release="1">투하 (놓기)</button>
          </div>
          <details class="gear-more"><summary>서보 · 릴레이</summary>
            <div class="gear-row"><span>서보 채널</span><span class="gear-field"><input type="number" data-in="sch" value="9" min="1" max="32"></span><span></span></div>
            <div class="gear-row"><span>PWM</span><span class="gear-field"><input type="number" data-in="spwm" value="1500" min="500" max="2500" step="50"></span><button class="gear-go" data-act="servo">보내기</button></div>
            <div class="gear-row"><span>릴레이</span><span class="gear-field"><input type="number" data-in="rno" value="0" min="0" max="15"></span><span class="gear-pair"><button class="gear-go" data-act="relay" data-on="1">켜기</button><button class="gear-go" data-act="relay" data-on="0">끄기</button></span></div>
          </details>
        </section>
        <section class="gear-card">
          ${head('speed', '비행 중 바꾸기')}
          <div class="gear-row"><span>속도</span><span class="gear-field"><input type="number" data-in="spd" value="5" min="1" max="60"><i>m/s</i></span><button class="gear-go" data-act="speed">바꾸기</button></div>
          <div class="gear-row"><span>고도</span><span class="gear-field"><input type="number" data-in="alt" value="40" min="2" max="500"><i>m</i></span><button class="gear-go" data-act="alt">바꾸기</button></div>
          <div class="gear-row"><span>임무</span><span class="gear-field"><input type="number" data-in="seq" value="1" min="1"><i>번부터</i></span><button class="gear-go" data-act="seq">이어가기</button></div>
          <details class="gear-more"><summary>수직이착륙기 · 착륙 중단</summary>
            <div class="gear-seg">
              <button data-act="vtol" data-to="fw">고정익 전환</button>
              <button data-act="vtol" data-to="mc">멀티콥터 전환</button>
              <button data-act="goaround">착륙 중단</button>
            </div>
          </details>
        </section>
        <section class="gear-card">
          ${head('goto', '좌표로', 'MGRS · UTM 도 됨')}
          <input class="gear-coord" type="search" data-in="coord" placeholder="예: 52S CG 28800 52500">
          <div class="gear-seg">
            <button data-act="coord-show">지도에서 보기</button>
            <button data-act="coord-go">여기로 이동</button>
            <button data-act="coord-roi">카메라로 보기</button>
          </div>
        </section>
        <section class="gear-card danger wide">
          ${head('kill', '비상정지', '공중에서도 모터가 꺼져 그 자리에서 떨어짐')}
          <button class="gear-stop" data-act="estop">모터 즉시 끄기</button>
        </section>
      </div>`;
    }
  }

  toggle.addEventListener('click', () => { el.classList.toggle('open'); paneKey = ''; render(); });
  close.addEventListener('click', () => el.classList.remove('open'));
  let lastSelected: number | null = null;
  ctx.store.subscribe((state) => {
    if (state.selectedSysId !== lastSelected) { lastSelected = state.selectedSysId; message = null; paneKey = ''; }
    render();
  });
}
