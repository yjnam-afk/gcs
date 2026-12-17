/**
 * 한 창의 GCS 세션: 소스 이벤트를 저장소에 반영하고, 연결 상태·경고를 주기적으로 판정한다.
 * 창마다 하나씩 돌고, 창끼리는 화면 상태(선택 기체·경고 확인·음소거·작성 중 임무)만 맞춘다.
 * 기체 데이터는 각 창이 서버에서 직접 받으므로 창 하나가 닫혀도 다른 창은 그대로 동작한다.
 */
import { groundObstacles } from '../core/forest';
import { cancelAuto, parseAutoConfig, stepAuto, type AutoConfig, type AutoPending } from '../core/autoResponse';
import { newSightings } from '../core/detectionClasses';
import { isFlying } from '../core/flight';
import { evaluateConditions, reconcileAlerts, THRESHOLDS, type AlertCondition } from '../core/alerts';
import { DrainEstimator, estimateReturn, stepBattery, voltLevel } from '../core/battery';
import { bearingDeg, distanceM, offsetM } from '../core/geo';
import { groupMembers, Store, vehicleName, type FleetDraftItem, type VehicleEntry } from '../core/store';
import type {
  CommandResult, GeoPoint, LinkEvent, Mission, SimInjection, StatusSeverity, TelemetryFrame, VehicleCommand,
  VehicleFrame, VehicleInfo, ParamResult, SetupLive } from '../core/types';
import type { TerrainService } from '../cesium/terrain';
import { profileOf, returnConfigFor, TUNED_PARAMS } from '../core/profiles';
import { TRAFFIC_EXPIRE_MS } from '../core/traffic';
import { speak } from './sound';
import { routeAhead, type RoutePoint } from '../core/route';
import { AVOID_MARGIN_M, planClimb, type AvoidCause, type AvoidReport } from '../core/avoid';
import { approveZone, nearestRally, parseAirspace, type AirspaceConfig } from '../core/airspace';
import { requiredAltForLeg, type TerrainSampler } from '../mission/plan';

const AIRSPACE_KEY = 'gcs-twin-airspace';
import type { TelemetrySource } from '../telemetry/TelemetrySource';
import { playEmergency, playWarning } from './sound';

const AUTO_KEY = 'gcs-twin-auto';

type SyncMessage =
  | { type: 'select'; sysId: number }
  | { type: 'ack'; id: string }
  | { type: 'mute'; muted: boolean }
  | { type: 'draft'; mission: Mission | null; sysId?: number | null }
  | { type: 'fleet-draft'; items: FleetDraftItem[] | null }
  | { type: 'avoid'; sysId: number; report: AvoidReport | null }
  | { type: 'airspace'; config: AirspaceConfig }
  | { type: 'manual'; sysId: number | null; input: string }
  | { type: 'auto'; config: AutoConfig }
  | { type: 'auto-handled'; id: string }
  /** 다른 창이 움직임 명령을 내렸다: 이 창의 자동 회피·두 단계 이동이 손을 뗀다 */
  | { type: 'order'; sysId: number; to: GeoPoint | null }
  | { type: 'hello' }
  | { type: 'state'; selectedSysId: number | null; muted: boolean; draft: Mission | null; draftSysId?: number | null; fleet?: FleetDraftItem[] | null; airspace: AirspaceConfig; auto?: AutoConfig };

/** 기체를 움직이거나 멈추는 명령. 카메라·속도·서보처럼 가던 길을 바꾸지 않는 것은 뺀다 */
const MOVES = new Set<VehicleCommand['type']>(['ARM', 'DISARM', 'SET_MODE', 'HOLD', 'TAKEOFF', 'START_MISSION', 'RTL', 'LAND', 'GOTO', 'VELOCITY', 'CHANGE_ALT', 'EMERGENCY_STOP', 'GO_AROUND', 'VTOL_TRANSITION', 'SET_CURRENT', 'REBOOT']);
const COMMAND_LABEL: Record<VehicleCommand['type'], string> = {
  VELOCITY: '수동 조종', ARM: '시동', DISARM: '시동 끄기', TAKEOFF: '이륙', SET_MODE: '모드 변경', HOLD: '일시 정지',
  START_MISSION: '임무 시작', RTL: '복귀', LAND: '착륙', GOTO: '지점 이동',
  ACCEL_POS: '보정 자세 알림',
  ROI: '관심 지점(ROI)', ROI_NONE: 'ROI 해제', CHANGE_SPEED: '속도 변경', CHANGE_ALT: '고도 변경', EMERGENCY_STOP: '비상정지', GO_AROUND: '착륙 중단',
  VTOL_TRANSITION: 'VTOL 전환', SET_SERVO: '서보', SET_RELAY: '릴레이', GRIPPER: '그리퍼', GIMBAL: '짐벌', CAMERA_PHOTO: '사진 촬영', CAMERA_VIDEO: '영상 녹화',
  CAMERA_ZOOM: '카메라 줌', SET_CURRENT: '임무 항목 지정', MOTOR_TEST: '모터 시험', CALIBRATE: '센서 보정', REBOOT: '기체 재시작',
};

export class Session {
  readonly store: Store;
  readonly source: TelemetrySource;
  readonly terrain: TerrainService;
  private channel: BroadcastChannel;
  /** 지난 기록을 보는 창: 다른 창과 화면 상태를 맞추지 않고, 자동 대응도 하지 않는다 */
  readonly replay: boolean;
  private drain = new Map<number, DrainEstimator>();
  private clearedAt = new Map<string, number>();
  /** 기체가 보낸 비상 메시지처럼 한 번 일어난 일을 잠깐 조건으로 유지한다 */
  private eventConditions: Array<{ condition: AlertCondition; untilMs: number }> = [];
  private lastEmergencySoundMs = 0;
  /** 창이 여러 개여도 소리는 한 창에서만 낸다 */
  private soundLeader = false;
  /** 창이 여러 개여도 자동 대응 명령은 한 창에서만 보낸다 */
  private autoLeader = false;
  /** 정찰 탐지: 종류별로 마지막으로 본 시각 */
  private sightings = new Map<string, number>();
  /** 다른 창이 이 경고를 처리했다고 알려 온 시각 (대표 창이 멈췄는지 가리는 데 쓴다) */
  private autoHandledAt = new Map<string, number>();
  private datumKey = new Map<number, string>();
  private datumReady = new Set<number>();
  private tickCount = 0;
  private lastTickMs = performance.now();
  private wasStalled = false;
  private linkGraceUntilMs = 0;
  private serverLostTimer: number | undefined;
  /** 1초 전 위치 (진행 방향 계산용) */
  private trackPoint = new Map<number, GeoPoint>();

  /** 보정 중 기체가 알려 오는 것 (조종기 값 · 놓을 자세 · 나침반 진행) 을 듣는 곳 */
  readonly setupListeners = new Set<(sysId: number, live: SetupLive) => void>();

  constructor(store: Store, source: TelemetrySource, terrain: TerrainService, replay = false) {
    this.store = store;
    this.replay = replay;
    this.channel = new BroadcastChannel(replay ? `gcs-twin-replay-${crypto.getRandomValues(new Uint32Array(1))[0]}` : 'gcs-twin-ui');
    if (replay) store.state.muted = true;
    this.source = source;
    this.terrain = terrain;
    try {
      const saved = window.localStorage.getItem(AIRSPACE_KEY);
      if (saved) this.store.state.airspace = parseAirspace(JSON.parse(saved));
    } catch {
      // 저장값이 깨졌으면 기본값으로 시작
    }
  }

  start(): void {
    this.source.onEvent((event) => this.onEvent(event));
    this.source.onConnection((state) => {
      // 끊겼다가 곧바로 다시 붙는 일(서버가 잠깐 바쁨)은 비상으로 알리지 않는다: 1.5초 넘게 끊겨 있을 때만 알린다
      window.clearTimeout(this.serverLostTimer);
      if (state === 'lost') {
        this.serverLostTimer = window.setTimeout(() => this.store.update((s) => { s.server = 'lost'; }), 1500);
        return;
      }
      const before = this.store.state.server;
      this.store.update((s) => { s.server = state; });
      if (state === 'ok' && before === 'lost') this.log('info', null, 'GCS 서버 다시 연결됨');
    });
    this.source.connect();

    void this.terrain.ready.then((kind) => {
      this.store.update((s) => { s.terrain = kind; });
      this.log('info', null, kind === 'world'
        ? `지형 자료: ${this.terrain.sourceLabel}`
        : '지형 자료 없음 (Cesium ion 토큰 미설정). 지면 기준 고도는 이륙 지점 높이의 평지로 계산');
    });

    this.channel.onmessage = (e: MessageEvent<SyncMessage>) => this.onSync(e.data);
    this.channel.postMessage({ type: 'hello' } satisfies SyncMessage);

    // 재생 창은 소리·자동 대응의 대표가 되지 않는다 (실제 관제 창이 맡아야 한다)
    if (this.replay) { window.setInterval(() => this.tick(), 250); return; }
    if ('locks' in navigator) {
      void navigator.locks.request('gcs-twin-sound', () => {
        this.soundLeader = true;
        return new Promise(() => {}); // 창이 닫힐 때까지 쥐고 있는다
      });
    } else {
      this.soundLeader = true;
    }
    try {
      this.store.state.auto.config = parseAutoConfig(JSON.parse(window.localStorage.getItem(AUTO_KEY) ?? 'null'));
    } catch {
      // 저장된 값을 못 읽으면 꺼진 기본값
    }
    if ('locks' in navigator) {
      void navigator.locks.request('gcs-twin-auto', () => {
        this.autoLeader = true;
        return new Promise(() => {});
      });
    } else {
      this.autoLeader = true;
    }
    window.setInterval(() => this.tick(), 250);
  }

  /** 재생에서 다른 때로 건너뛸 때: 그때까지의 경고·기록·추정은 버린다 */
  resetHistory(): void {
    this.drain.clear();
    this.clearedAt.clear();
    this.eventConditions = [];
    this.trackPoint.clear();
    this.store.update((s) => {
      s.alerts = [];
      s.log = [];
      s.traffic = {};
      for (const v of Object.values(s.vehicles)) { v.batt = null; v.terrainAhead = null; }
    });
  }

  // ---------- 화면에서 부르는 동작 ----------

  /** 한 대만 고른다. 묶음이 잡혀 있었으면 푼다 (안 그러면 한 대를 누르고 내린 명령이 묶음 전체로 나간다) */
  select(sysId: number): void {
    this.store.update((s) => { s.selectedSysId = sysId; s.groupAll = false; s.groupIds = null; s.pickingGoto = false; });
    this.channel.postMessage({ type: 'select', sysId } satisfies SyncMessage);
  }

  /** 여러 대를 묶는다 (null = 전체). 계기에 보이는 기체도 묶음 안의 것으로 맞춘다 */
  selectGroup(ids: number[] | null): void {
    if (ids && ids.length === 1) return this.select(ids[0]);
    if (ids && !ids.length) return;
    const sorted = ids ? [...ids].sort((a, b) => a - b) : null;
    const before = this.store.state.selectedSysId;
    this.store.update((s) => {
      s.groupAll = true;
      s.groupIds = sorted;
      s.pickingGoto = false;
      if (sorted && (s.selectedSysId === null || !sorted.includes(s.selectedSysId))) s.selectedSysId = sorted[0];
    });
    const now = this.store.state.selectedSysId;
    if (now !== null && now !== before) this.channel.postMessage({ type: 'select', sysId: now } satisfies SyncMessage);
  }

  /** 묶음에 한 대를 넣거나 뺀다. 마지막 한 대는 빼지 않는다 */
  toggleInGroup(sysId: number): void {
    const s = this.store.state;
    const cur = new Set(s.groupAll ? groupMembers(s).map((v) => v.info.sysId) : s.selectedSysId !== null ? [s.selectedSysId] : []);
    if (!cur.has(sysId)) cur.add(sysId);
    else if (cur.size > 1) cur.delete(sysId);
    this.selectGroup([...cur]);
  }

  ack(id: string): void {
    this.applyAck(id);
    this.channel.postMessage({ type: 'ack', id } satisfies SyncMessage);
  }

  /** 자동 대응 설정을 바꾼다. 이 브라우저에 저장하고 다른 창에도 알린다 */
  setAutoConfig(config: AutoConfig): void {
    if (this.replay) return;
    const before = this.store.state.auto.config;
    this.store.update((s) => { s.auto = { ...s.auto, config }; });
    try {
      window.localStorage.setItem(AUTO_KEY, JSON.stringify(config));
    } catch {
      // 저장이 막힌 환경이면 이번 실행 동안만 유지된다
    }
    this.channel.postMessage({ type: 'auto', config } satisfies SyncMessage);
    if (before.enabled !== config.enabled) this.log(config.enabled ? 'warning' : 'info', null, config.enabled ? `자동 대응 켬 (${config.delayS}초 뒤 실행)` : '자동 대응 끔');
  }

  private fireAuto(item: AutoPending): void {
    if (item.collision) {
      this.channel.postMessage({ type: 'auto-handled', id: item.alertId } satisfies SyncMessage);
      const cause: AvoidCause = item.alertId.startsWith('sep:') ? 'vehicle' : item.alertId.startsWith('traffic:') ? 'traffic'
        : item.alertId.endsWith(':terrain-ahead') ? 'obstacle' : 'ground';
      this.ack(item.alertId); // 예고는 거두고, 한 일을 알리는 보고 하나만 남긴다
      void this.avoid(item.sysId, cause, item.alertId);
      return;
    }
    this.log('warning', item.sysId, `자동 대응 실행: ${item.label} — ${item.title}`);
    this.channel.postMessage({ type: 'auto-handled', id: item.alertId } satisfies SyncMessage);
    if (!this.store.state.muted) speak(`자동 대응. ${item.label}`);
    void this.command(item.sysId, item.command);
  }

  private avoiding = new Set<number>();
  /** 앞으로 지나갈 길 (지도가 앞길의 건물을 미리 받는 데 쓴다) */
  routeOf(sysId: number): RoutePoint[] {
    const entry = this.store.state.vehicles[sysId];
    return entry ? routeAhead(entry, this.heading.get(sysId) ?? null, this.trackPoint.get(sysId) ?? null) : [];
  }

  /** 지점 이동으로 가고 있는 곳 */
  private heading = new Map<number, GeoPoint>();
  /** 기체마다 움직임 명령을 내린 횟수: 두 단계로 나가는 이동이 그사이 다른 명령이 있었는지 안다 */
  private orders = new Map<number, number>();

  private newOrder(sysId: number): number {
    const n = (this.orders.get(sysId) ?? 0) + 1;
    this.orders.set(sysId, n);
    return n;
  }

  private setAvoid(sysId: number, report: AvoidReport | null): void {
    this.store.update((s) => { const e = s.vehicles[sysId]; if (e) e.avoid = report; });
    this.channel.postMessage({ type: 'avoid', sysId, report } satisfies SyncMessage);
  }

  /**
   * 충돌 자동 회피: 바로 멈추고 → 장애물보다 높이 올라가고 → 한 일을 보고한다.
   *  - 높이 상한을 넘어야 하면 올라가지 않고 멈춰 있는다 (어중간하게 올라가면 그대로 부딪힌다)
   *  - 복귀 중이었으면 올라간 높이로 복귀를 이어서 한다. 다른 기체를 비킨 것이면 멀어진 뒤 임무를 이어서 한다
   *  - 장애물 때문에 멈춘 임무는 저절로 이어 가지 않는다: 경로 높이가 그대로라 같은 곳으로 다시 내려간다 → 보고의 단추로 높여서 이어 간다
   *  - 운용자가 그사이 다른 명령을 내리면 즉시 손을 뗀다
   */
  async avoid(sysId: number, cause: AvoidCause, alertId = ''): Promise<void> {
    const entry = this.store.state.vehicles[sysId];
    const f0 = entry?.frame;
    if (!entry || !f0 || this.avoiding.has(sysId)) return;
    this.avoiding.add(sysId);
    const name = vehicleName(sysId);
    const home = entry.info.home;
    const homeMsl = home?.altMslM ?? f0.altMslM - f0.altRelM;
    const before = f0.mode;
    const ahead = entry.terrainAhead;
    const other = alertId.startsWith('sep:') ? alertId.slice(4).split('-').map(Number).find((id) => id !== sysId) : undefined;
    const obstacleM = cause === 'obstacle' && ahead?.topMslM !== undefined ? ahead.topMslM - homeMsl : null;
    const report: AvoidReport = { cause, state: 'holding', fromM: f0.altRelM, toM: null, obstacleM, before, resumed: false, atMs: performance.now() };
    const put = (patch: Partial<AvoidReport>): void => { Object.assign(report, patch, { atMs: performance.now() }); this.setAvoid(sysId, { ...report }); };
    const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
    /** 운용자가 잡았거나 연결이 끊겼으면 그만둔다 */
    const mine = this.newOrder(sysId); // 두 단계로 나가던 이동도 여기서 멈춘다
    const released = (): boolean => this.orders.get(sysId) !== mine || this.store.state.manual?.sysId === sysId || entry.link === 'lost' || !entry.frame?.armed;
    try {
      put({});
      let stop = await this.source.sendCommand(sysId, { type: 'HOLD' });
      if (!stop.ok && !released()) stop = await this.source.sendCommand(sysId, { type: 'HOLD' });
      if (released()) { this.setAvoid(sysId, null); return; }
      if (!stop.ok) {
        put({ state: 'failed', why: stop.message ?? '멈추라는 명령을 기체가 받지 않음' });
        this.log('emergency', sysId, `자동 회피 실패: ${report.why}`);
        return;
      }
      if (cause === 'traffic') {
        put({ state: 'done' });
        this.log('warning', sysId, `비행체가 다가와 멈춤 (높이 ${Math.round(report.fromM)} m)`);
        if (!this.store.state.muted) speak(`${name}, 비행체가 다가와 멈췄습니다`);
        return;
      }
      // 속도가 줄 때까지 잠깐 기다린다 (올라가는 지점이 지금 자리가 되게)
      for (let i = 0; i < 12 && (entry.frame?.groundSpeedMs ?? 0) > 1.5; i += 1) await wait(250);
      if (released()) { this.setAvoid(sysId, null); return; }
      const f = entry.frame ?? f0;
      const otherFrame = other === undefined ? null : this.store.state.vehicles[other]?.frame ?? null;
      const need = cause === 'obstacle' && obstacleM !== null ? obstacleM + AVOID_MARGIN_M
        : cause === 'ground' ? f.altRelM + (THRESHOLDS.aglWarningM + 5 - (f.altAglM ?? THRESHOLDS.aglEmergencyM))
          : otherFrame ? otherFrame.altMslM - homeMsl + THRESHOLDS.separationWarnM.vertical + 5 : f.altRelM + 10;
      const fence = this.store.state.airspace.fence;
      const capM = fence.enabled ? fence.maxAltM : 1000;
      const plan = planClimb(f.altRelM, need, capM);
      if ('blocked' in plan) {
        put({ state: 'blocked', needM: plan.needM, capM });
        this.log('warning', sysId, `충돌이 예상되어 멈춤. 넘으려면 ${plan.needM} m 가 필요한데 높이 상한이 ${capM} m`);
        if (!this.store.state.muted) speak(`${name}, 충돌이 예상되어 멈췄습니다`);
        return;
      }
      put({ state: 'climbing', toM: plan.toM });
      const up = await this.source.sendCommand(sysId, { type: 'CHANGE_ALT', altRelM: plan.toM });
      if (!up.ok) {
        put({ state: 'failed', why: `멈췄지만 고도를 올리지 못함: ${up.message ?? '사유 없음'}` });
        this.log('emergency', sysId, `자동 회피: ${report.why}`);
        return;
      }
      const deadline = Date.now() + 90_000;
      for (let i = 0; (entry.frame?.altRelM ?? 0) < plan.toM - 1.5; i += 1) {
        await wait(250);
        // 모드 값은 1초쯤 늦게 바뀌므로 처음 3초는 보지 않는다
        if (released() || (i > 12 && entry.frame?.mode !== 'GUIDED')) { this.setAvoid(sysId, null); return; }
        if (Date.now() > deadline) { put({ state: 'failed', why: '고도가 오르지 않음 · 제자리에 멈춰 있음' }); return; }
      }
      if (released()) { this.setAvoid(sysId, null); return; }
      put({ state: 'done' });
      const topText = obstacleM === null ? '' : ` (장애물 꼭대기 ${Math.round(obstacleM)} m)`;
      this.log('warning', sysId, `충돌이 예상되어 고도를 ${Math.round(report.fromM)} m → ${plan.toM} m 로 올림${topText}`);
      if (!this.store.state.muted) speak(`${name}, 충돌이 예상되어 고도를 ${plan.toM}미터로 올렸습니다`);

      if (before === 'RTL') {
        const back = await this.source.sendCommand(sysId, { type: 'RTL' });
        if (back.ok) put({ resumed: true });
      } else if (before === 'GUIDED' && this.heading.has(sysId) && entry.frame && distanceM(entry.frame, this.heading.get(sysId)!) > 10) {
        const to = this.heading.get(sysId)!;
        const go = await this.source.sendCommand(sysId, { type: 'GOTO', latDeg: to.latDeg, lonDeg: to.lonDeg, altRelM: plan.toM });
        if (go.ok) put({ resumed: true });
      } else if (before === 'AUTO' && cause === 'vehicle') {
        // 비킨 상대가 멀어지거나 내려앉으면 하던 임무를 이어서 한다
        for (let i = 0; i < 360; i += 1) {
          await wait(500);
          if (released() || entry.frame?.mode !== 'GUIDED') return;
          const o = other === undefined ? null : this.store.state.vehicles[other]?.frame;
          if (isFlying(o) && o && distanceM(entry.frame, o) < 35) continue;
          const go = await this.source.sendCommand(sysId, { type: 'START_MISSION' });
          if (go.ok) put({ resumed: true });
          return;
        }
      }
    } finally {
      this.avoiding.delete(sysId);
    }
  }

  /** 회피로 멈춘 임무를 올라간 높이로 이어서 한다: 남은 경유점을 그만큼 올려 다시 올리고, 하던 항목부터 시작한다 */
  async resumeRaised(sysId: number, altRelM: number): Promise<CommandResult> {
    const entry = this.store.state.vehicles[sysId];
    const mission = entry?.mission;
    const f = entry?.frame;
    if (!entry || !mission || !f) return { ok: false, message: '기체에 올라가 있는 임무를 모름' };
    const raised: Mission = {
      ...mission, createdAtMs: Date.now(),
      items: mission.items.map((it) => (it.kind === 'WAYPOINT' || it.kind === 'TAKEOFF' ? { ...it, altRelM: Math.max(it.altRelM, altRelM) } : it)),
    };
    const seq = Math.max(0, f.missionSeq);
    const put = await this.upload(sysId, raised);
    if (!put.ok) return put;
    const at = await this.command(sysId, { type: 'SET_CURRENT', index: seq });
    if (!at.ok) return at; // 처음부터 다시 돌지 않게: 이어 갈 항목을 못 맞추면 시작하지 않는다
    const go = await this.command(sysId, { type: 'START_MISSION' });
    if (go.ok) this.setAvoid(sysId, null);
    return go;
  }

  /** 이 경고에는 자동으로 보내지 않는다 (운용자가 취소했거나 직접 조치함) */
  cancelAuto(alertId: string, note = true): void {
    const item = this.store.state.auto.state.pending[alertId];
    this.store.update((s) => { s.auto = { ...s.auto, state: cancelAuto(s.auto.state, alertId) }; });
    this.channel.postMessage({ type: 'auto-handled', id: alertId } satisfies SyncMessage);
    if (item && note) this.log('info', item.sysId, `자동 대응 취소: ${item.label} — ${item.title}`);
  }

  setMuted(muted: boolean): void {
    this.store.update((s) => { s.muted = muted; });
    this.channel.postMessage({ type: 'mute', muted } satisfies SyncMessage);
  }

  /** 한 대짜리 작성 중인 임무. 군집 임무와 함께 두지 않는다 (지도에 무엇을 올릴지 헷갈리지 않게) */
  setDraft(mission: Mission | null, sysId = this.store.state.selectedSysId): void {
    const owner = mission ? sysId : null;
    this.store.update((s) => { s.draftMission = mission; s.draftSysId = owner; if (mission) s.fleetDraft = null; });
    this.channel.postMessage({ type: 'draft', mission, sysId: owner } satisfies SyncMessage);
    if (mission) this.channel.postMessage({ type: 'fleet-draft', items: null } satisfies SyncMessage);
  }

  /** 여러 대에 나눠 맡긴 작성 중인 임무 (군집) */
  setFleetDraft(items: FleetDraftItem[] | null): void {
    this.store.update((s) => { s.fleetDraft = items; if (items) s.draftMission = null; });
    this.channel.postMessage({ type: 'fleet-draft', items } satisfies SyncMessage);
    if (items) this.channel.postMessage({ type: 'draft', mission: null } satisfies SyncMessage);
  }

  /** 수동 조종을 잡거나 놓는다 (누가 조종 중인지 모든 창에 보인다) */
  setManual(sysId: number | null, input = ''): void {
    this.store.update((s) => { s.manual = sysId === null ? null : { sysId, here: true, input }; });
    this.channel.postMessage({ type: 'manual', sysId, input } satisfies SyncMessage);
  }

  /** 수동 조종 속도 지령. 초당 여러 번 보내므로 기록하지 않는다 (실패만 돌려준다) */
  sendVelocity(sysId: number, northMs: number, eastMs: number, upMs: number, yawRateDegS: number): Promise<CommandResult> {
    return this.source.sendCommand(sysId, { type: 'VELOCITY', northMs, eastMs, upMs, yawRateDegS });
  }

  /** 공간분석 서버로 선택한 기체의 현재 위치·자세 가시권을 계산한다 */
  spatialStatus(): ReturnType<TelemetrySource['spatialStatus']> {
    return this.source.spatialStatus();
  }

  viewshed(request: Parameters<TelemetrySource['viewshed']>[0]): ReturnType<TelemetrySource['viewshed']> {
    return this.source.viewshed(request);
  }

  getParams(sysId: number, names: string[]): Promise<ParamResult> {
    return this.source.getParams(sysId, names);
  }

  listParams(sysId: number): Promise<ParamResult & { count?: number; missing?: number }> {
    return this.source.listParams(sysId);
  }

  async setParam(sysId: number, name: string, value: number): Promise<ParamResult> {
    const result = await this.source.setParam(sysId, name, value);
    const entry = this.store.state.vehicles[sysId];
    if (entry?.tuned && result.ok && TUNED_PARAMS.includes(name)) entry.tuned = { ...entry.tuned, [name]: result.values?.[name] ?? value };
    this.log(result.ok ? 'info' : 'warning', sysId,
      result.ok ? `기체 설정 변경: ${name} = ${value}` : `기체 설정 변경 실패: ${result.message ?? name}`);
    return result;
  }

  /** 운용자가 이 국가 공역의 비행 승인을 받았다고 확인함 (오늘 하루). 언제 확인했는지 남도록 기록한다 */
  async approveZone(sysId: number, zoneId: string, zoneName: string): Promise<CommandResult> {
    this.setAirspace(approveZone(this.store.state.airspace, zoneId));
    this.log('warning', sysId, `${zoneName}: 비행 승인을 받았다고 운용자가 확인함 (오늘만)`);
    return { ok: true, message: '승인 확인을 기록함' };
  }

  /** 공역 설정을 바꾼다. 이 브라우저에 저장하고 다른 창에도 알린다 */
  setAirspace(config: AirspaceConfig): void {
    this.store.update((s) => { s.airspace = config; });
    if (this.replay) return; // 실제 관제의 설정을 바꾸지 않는다
    try {
      window.localStorage.setItem(AIRSPACE_KEY, JSON.stringify(config));
    } catch {
      // 저장이 막힌 환경이면 이번 실행 동안만 유지된다
    }
    this.channel.postMessage({ type: 'airspace', config } satisfies SyncMessage);
  }

  /**
   * 가장 가까운 랠리 포인트 상공으로 보낸다 (도착하면 제자리 비행. 착륙은 운용자가 누른다).
   * 가는 길의 지형·건물 여유를 지키는 높이로 간다.
   */
  async divertToRally(sysId: number): Promise<CommandResult> {
    const entry = this.store.state.vehicles[sysId];
    const f = entry?.frame;
    const home = entry?.info.home;
    if (!entry || !f || !home) return { ok: false, message: '기체 위치나 이륙 지점을 모름' };
    const rally = this.store.state.airspace.rally;
    if (!rally.length) return { ok: false, message: '등록한 랠리 포인트가 없음' };
    const choice = nearestRally(f, null, rally);
    if (!choice) return { ok: false, message: '랠리 포인트를 고르지 못함' };
    const required = await requiredAltForLeg(f, choice.point, home, this.samplerFor(sysId));
    if (required === null) return { ok: false, message: '가는 길의 지형 높이를 읽지 못해 보내지 않음' };
    const altRelM = Math.max(Math.round(f.altRelM), required, 5);
    this.log('info', sysId, `랠리 포인트 "${choice.name}" 로 이동 (${Math.round(choice.distanceM)} m, 높이 ${altRelM} m)`);
    return this.goto(sysId, choice.point, altRelM);
  }

  async command(sysId: number, command: VehicleCommand): Promise<CommandResult> {
    const label = COMMAND_LABEL[command.type];
    // 가던 곳을 기억한다: 충돌을 피해 올라간 뒤 그 높이로 이어서 간다
    if (command.type === 'GOTO') this.heading.set(sysId, { latDeg: command.latDeg, lonDeg: command.lonDeg });
    else if (MOVES.has(command.type)) this.heading.delete(sysId);
    if (MOVES.has(command.type)) {
      this.newOrder(sysId);
      this.channel.postMessage({ type: 'order', sysId, to: this.heading.get(sysId) ?? null } satisfies SyncMessage);
    }
    const result = await this.source.sendCommand(sysId, command);
    this.log(result.ok ? 'info' : 'warning', sysId,
      result.ok ? `명령 수락: ${label}${result.message ? ` — ${result.message}` : ''}` : `명령 거부: ${label} — ${result.message ?? '사유 없음'}`);
    return result;
  }

  /**
   * 지점 이동. 목표 높이가 지금보다 높으면 제자리에서 먼저 올라간 뒤 이동한다
   * (기체는 높이를 바꾸면서 곧게 가므로, 그냥 보내면 올라가는 도중에 지형에 닿을 수 있다)
   */
  async goto(sysId: number, point: GeoPoint, altRelM: number): Promise<CommandResult> {
    const entry = this.store.state.vehicles[sysId];
    const f = entry?.frame;
    if (entry && f && f.altRelM < altRelM - 2) {
      const climbing = this.command(sysId, { type: 'GOTO', latDeg: f.latDeg, lonDeg: f.lonDeg, altRelM });
      const mine = this.orders.get(sysId);
      const up = await climbing;
      if (!up.ok) return up;
      const deadline = Date.now() + 120_000;
      for (;;) {
        await new Promise((r) => setTimeout(r, 500));
        // 그사이 다른 움직임 명령(복귀·멈춤·새 이동)을 내렸으면 이 이동은 버린다. 기체의 모드 표시는 늦게 바뀌므로 모드만 보면 복귀를 덮어쓸 수 있다
        if (this.orders.get(sysId) !== mine) return { ok: false, message: '다른 명령을 내려 이동을 취소함' };
        const now = entry.frame;
        if (!now || entry.link === 'lost') return { ok: false, message: '상승 중 연결이 끊겨 이동을 보내지 않음' };
        if (now.mode !== 'GUIDED') return { ok: false, message: `상승 중 모드가 ${now.mode} 로 바뀌어 이동을 취소함` };
        if (now.altRelM >= altRelM - 2) break;
        if (Date.now() > deadline) return { ok: false, message: '상승이 끝나지 않아 이동을 취소함' };
      }
    }
    return this.command(sysId, { type: 'GOTO', latDeg: point.latDeg, lonDeg: point.lonDeg, altRelM });
  }

  /**
   * 넘을 수 없는 건물을 돌아가는 이동: 꺾이는 점을 차례로 보낸다. 한 점에 닿아야 다음 점을 보내므로,
   * 연결이 끊기거나 다른 명령을 내리면 기체는 마지막으로 받은 점에서 멈춘다 (건물 쪽으로 질러가지 않는다)
   */
  async gotoVia(sysId: number, points: GeoPoint[], altRelM: number): Promise<CommandResult> {
    const entry = this.store.state.vehicles[sysId];
    let first = true;
    for (const p of points) {
      const going = first ? this.goto(sysId, p, altRelM) : this.command(sysId, { type: 'GOTO', latDeg: p.latDeg, lonDeg: p.lonDeg, altRelM });
      first = false;
      const r = await going;
      if (!r.ok) return r;
      const mine = this.orders.get(sysId);
      if (p === points[points.length - 1]) return r;
      let best = Number.POSITIVE_INFINITY;
      let nearerAt = Date.now();
      for (;;) {
        await new Promise((done) => setTimeout(done, 300));
        if (this.orders.get(sysId) !== mine) return { ok: false, message: '다른 명령을 내려 이동을 취소함' };
        const f = entry?.frame;
        if (!f || entry.link === 'lost') return { ok: false, message: '연결이 끊겨 다음 점을 보내지 않음' };
        const d = distanceM(f, p);
        if (d < 4) break;
        if (d < best - 1) { best = d; nearerAt = Date.now(); }
        if (Date.now() - nearerAt > 60_000) return { ok: false, message: '돌아가는 길에서 더 나아가지 않아 멈춤' };
      }
    }
    return { ok: false, message: '갈 곳이 없음' };
  }

  async upload(sysId: number, mission: Mission): Promise<CommandResult> {
    const result = await this.source.uploadMission(sysId, mission);
    this.log(result.ok ? 'info' : 'warning', sysId,
      result.ok ? `임무 올리기 완료: ${mission.name} (${mission.items.length}개 항목)` : `임무 올리기 실패 — ${result.message ?? '사유 없음'}`);
    return result;
  }

  inject(sysId: number, injection: SimInjection): Promise<CommandResult> {
    return this.source.injectSim(sysId, injection);
  }

  /**
   * 비행 장애물 면의 높이(해발) = 지면 + 그 자리의 건물(외곽선 + 여유 4 m, 옥탑 여유 3 m 포함) 또는 숲의 나무 높이(임상도 임분고 + 3 m) 중 높은 쪽.
   * 경로·임무 점검은 모두 이것을 쓴다. 지형 자료가 없으면 이륙 지점 높이의 평지에 건물만 얹는다.
   * 건물 자료를 받지 못하면 그 지점은 null (모름)이다.
   * 높이 기준이 기체마다 다르므로(datumOffsetM) 어느 기체의 길인지를 받는다.
   */
  samplerFor(sysId: number | null): TerrainSampler {
    return (points) => this.sampleGround(points, sysId);
  }

  private async sampleGround(points: GeoPoint[], sysId: number | null): Promise<Array<number | null>> {
    await this.terrain.ready;
    const entry = sysId === null ? null : this.store.state.vehicles[sysId];
    const datum = entry?.datumOffsetM ?? 0;
    const t0 = performance.now();
    let tParts = 0, tObs = 0;
    const [parts, buildings] = await Promise.all([
      (this.store.state.terrain === 'world'
        ? this.terrain.sampleParts(points)
        : Promise.resolve(points.map(() => ({ ground: entry?.info.home?.altMslM ?? null, top: null as number | null })))).then((v) => { tParts = performance.now() - t0; return v; }),
      groundObstacles(points).then((v) => { tObs = performance.now() - t0; return v; }),
    ]);
    if (performance.now() - t0 > 500) console.info(`[점검] 높이 조회 ${points.length}점: 지형·윗면 ${Math.round(tParts)} ms · 건물·숲 ${Math.round(tObs)} ms`);
    const world = this.store.state.terrain === 'world';
    return parts.map(({ ground, top }, i) => {
      if (ground === null) return null;
      // 건물은 한 번만 넣는다: 건물 자료로 계산한 높이(지형 + 건물)와 3D 화면에서 잰 윗면 중 높은 쪽.
      // (전에는 화면에서 잰 윗면에 건물 자료 높이를 또 더해, 같은 건물이 두 번 들어갔다)
      const above = buildings[i];
      if (above === null) return null; // 건물·숲 높이를 모르면 "장애물 없음"으로 보지 않는다
      const byData = ground + above;
      const obstacle = top !== null && top > byData ? top : byData;
      return world ? obstacle - datum : obstacle;
    });
  }

  log(level: StatusSeverity, sysId: number | null, text: string): void {
    this.store.update((s) => {
      s.log.push({ timeMs: Date.now(), level, sysId, text });
      if (s.log.length > 300) s.log.splice(0, s.log.length - 300);
    });
  }

  // ---------- 소스 이벤트 ----------

  private onEvent(event: LinkEvent): void {
    switch (event.type) {
      case 'hello':
        this.store.update((s) => {
          s.source = event.source;
          for (const info of event.vehicles) this.ensureVehicle(info);
        });
        break;
      case 'vehicle':
        this.store.update(() => { this.ensureVehicle(event.vehicle); });
        break;
      case 'frame':
        this.onFrame(event.frame, event.ageMs ?? 0);
        break;
      case 'mission':
        this.store.update((s) => {
          const entry = s.vehicles[event.sysId];
          if (entry) entry.mission = event.mission;
        });
        break;
      case 'statustext': {
        const { status, sysId } = event;
        this.log(status.severity, sysId, status.text);
        if (status.severity === 'emergency') {
          this.eventConditions.push({
            untilMs: performance.now() + 5000,
            condition: {
              id: `${sysId}:msg:${status.text}`, level: 'emergency', sysId,
              title: `${vehicleName(sysId)} 비상 메시지`, detail: status.text,
              action: '기체 상태와 비행 모드 확인',
            },
          });
        }
        break;
      }
      case 'detections': {
        this.store.state.detections = event.result;
        // 정찰: 군용 표적·항공기가 새로 보이면 기록하고 읽어 준다 (계속 보이는 동안에는 되풀이하지 않는다)
        if (event.result.stale) break;
        for (const s of newSightings(this.sightings, event.result, performance.now())) {
          this.log(s.category === 'military' ? 'warning' : 'info', null,
            `정찰 탐지: ${s.name}${s.count > 1 ? ` ${s.count}` : ''} (신뢰도 ${Math.round(s.confidence * 100)}%, 영상 ${event.result.stream})`);
          if (this.soundLeader && !this.store.state.muted) speak(`${s.name} 탐지`);
        }
        break;
      }
      case 'setup':
        for (const cb of this.setupListeners) cb(event.sysId, event.live);
        break;
      case 'traffic':
        // 20Hz 프레임처럼 제자리에서 바꾸고, 화면 알림은 주기 갱신에 맡긴다
        this.store.state.traffic[event.contact.id] = { ...event.contact, timeMs: performance.now() }; // 나이를 재는 시계는 하나로 (tick 도 performance.now 를 쓴다)
        break;
      case 'ping':
        break;
    }
  }

  private ensureVehicle(info: VehicleInfo): VehicleEntry {
    const s = this.store.state;
    let entry = s.vehicles[info.sysId];
    if (!entry) {
      entry = {
        info, frame: null, prevFrame: null, frameAtMs: 0, prevFrameAtMs: 0, link: 'ok',
        mission: null, ret: null, homeDistanceM: null, armedSinceMs: null, datumOffsetM: 0, terrainAhead: null,
      };
      s.vehicles[info.sysId] = entry;
      s.log.push({
        timeMs: Date.now(), level: 'info', sysId: info.sysId,
        text: `기체 발견: ${info.autopilot} ${info.vehicleType} (System ID ${info.sysId})`,
      });
      s.selectedSysId ??= info.sysId;
    } else {
      entry.info = info;
    }
    return entry;
  }

  /** 프레임은 초당 20번 오므로 구독자에게 알리지 않고 값만 바꾼다. 화면은 주기 갱신(tick)과 그리기 루프가 읽는다 */
  private onFrame(raw: TelemetryFrame, ageMs: number): void {
    const s = this.store.state;
    const atMs = performance.now() - ageMs;
    if (ageMs && (s.vehicles[raw.sysId]?.frameAtMs ?? 0) >= atMs - 50) return; // 다시 붙을 때 받은 마지막 값: 이미 가진 것이다
    const entry = s.vehicles[raw.sysId] ?? this.ensureVehicle({
      sysId: raw.sysId, autopilot: 'Generic', vehicleType: '기체', home: null,
    });
    const home = entry.info.home;

    // 지면 높이를 기체의 해발 고도 기준으로 맞춘다
    let terrainM: number | null = null;
    if (s.terrain === 'world') {
      const h = this.datumReady.has(raw.sysId) ? this.terrain.heightUnder(raw.sysId, raw, raw.altMslM + entry.datumOffsetM) : null;
      terrainM = h === null ? null : h - entry.datumOffsetM;
    } else if (s.terrain === 'none') {
      terrainM = home ? home.altMslM : null;
    }
    const frame: VehicleFrame = {
      ...raw, terrainM, altAglM: terrainM === null ? null : raw.altMslM - terrainM,
    };

    const prev = entry.frame;
    entry.prevFrame = prev;
    entry.prevFrameAtMs = entry.frameAtMs;
    entry.frame = frame;
    entry.frameAtMs = atMs;
    entry.homeDistanceM = home ? distanceM(home, frame) : null;

    entry.batt = stepBattery(entry.batt, voltLevel(frame.batteryV, entry.tuned), entry.frameAtMs);
    if (frame.batteryPct !== null && home) {
      let est = this.drain.get(raw.sysId);
      if (!est) this.drain.set(raw.sysId, (est = new DrainEstimator()));
      const rate = frame.armed ? est.update(frame.batteryPct, frame.timeMs) : null;
      entry.ret = estimateReturn({
        batteryPct: frame.batteryPct, homeDistanceM: entry.homeDistanceM ?? 0, altRelM: frame.altRelM, drainPctPerS: rate,
      }, returnConfigFor(profileOf(entry)));
    } else {
      entry.ret = null;
    }

    if (frame.armed && entry.armedSinceMs === null) entry.armedSinceMs = frame.timeMs;
    if (!frame.armed) entry.armedSinceMs = null;

    if (prev) {
      if (prev.mode !== frame.mode) this.log('info', raw.sysId, `비행 모드 ${prev.mode} → ${frame.mode}`);
      if (prev.armed !== frame.armed) this.log('info', raw.sysId, frame.armed ? '시동 걸림' : '시동 꺼짐');
      if (prev.missionSeq !== frame.missionSeq && frame.mode === 'AUTO' && frame.missionSeq >= 0)
        this.log('info', raw.sysId, `임무 항목 ${frame.missionSeq + 1} 진행`);
    }
  }

  // ---------- 주기 판정 ----------

  private tick(): void {
    const s = this.store.state;
    const now = performance.now();
    // 화면이 멈칫했다가(무거운 계산, 창이 뒤로 감) 돌아온 직후에는 밀린 수신을 아직 처리하지 못했을 수 있다.
    // 그때 연결을 판정하면 멀쩡한 연결을 끊겼다고 알리므로, 한 박자 뒤에 본다.
    const gapMs = now - this.lastTickMs;
    const stalled = gapMs > 500;
    this.lastTickMs = now;
    // 가려진 창은 1초에 한 번만 돌아 늘 '멈칫한' 것처럼 보인다 → 봐주는 것은 멈칫이 시작될 때와 아주 오래 멈췄을 때뿐이다
    if (stalled && (!this.wasStalled || gapMs > 90_000)) this.linkGraceUntilMs = now + 600;
    this.wasStalled = stalled;

    for (const entry of Object.values(s.vehicles)) {
      if (!entry.frame || now < this.linkGraceUntilMs) continue;
      const age = now - entry.frameAtMs;
      const link = age > THRESHOLDS.linkLostMs ? 'lost' : age > THRESHOLDS.linkStaleMs ? 'stale' : 'ok';
      if (link !== entry.link) {
        if (link === 'lost') this.log('emergency', entry.info.sysId, '연결 끊김 (3초 넘게 수신 없음)');
        if (link === 'ok' && entry.link === 'lost') this.log('info', entry.info.sysId, '연결 복구');
        entry.link = link;
      }
    }

    this.alignDatum();
    this.readTuned();
    if (++this.tickCount % 4 === 0) this.lookAhead();

    // 회피 보고는 하던 일을 이어 간 지 20초가 지나거나, 운용자가 다른 일을 시키면 거둔다
    for (const entry of Object.values(s.vehicles)) {
      const r = entry.avoid;
      if (!r || r.state === 'holding' || r.state === 'climbing' || now - r.atMs < 4000) continue;
      const mode = entry.frame?.mode;
      if (!entry.frame?.armed || (r.resumed ? now - r.atMs > 20_000 : mode === 'AUTO' || mode === 'RTL' || mode === 'LAND')) entry.avoid = null;
    }

    this.eventConditions = this.eventConditions.filter((e) => e.untilMs > now);
    const conditions = [...evaluateConditions(s, now), ...this.eventConditions.map((e) => e.condition)];
    const { alerts, raised } = reconcileAlerts(s.alerts, conditions, now, this.clearedAt);
    for (const alert of raised) {
      if (alert.id.includes(':msg:')) continue; // 기체 메시지는 이미 기록됨
      s.log.push({ timeMs: Date.now(), level: alert.level, sysId: alert.sysId, text: `${alert.title} — ${alert.detail}` });
    }

    // 자동 대응: 비상 경고의 대응 명령을, 정한 시간 안에 운용자가 손쓰지 않으면 대신 보낸다
    const blocked = new Set<number>();
    if (s.manual) blocked.add(s.manual.sysId);
    for (const entry of Object.values(s.vehicles)) if (entry.link === 'lost') blocked.add(entry.info.sysId);
    const returning = new Set<number>();
    for (const entry of Object.values(s.vehicles)) if (entry.frame?.mode === 'RTL' || entry.frame?.mode === 'LAND') returning.add(entry.info.sysId);
    const auto = stepAuto(s.auto.state, s.server === 'ok' ? alerts : [], s.auto.config, now, blocked, returning);
    s.auto = { config: s.auto.config, state: auto.state };
    for (const item of auto.armed) {
      if (item.collision) continue; // 1초 뒤에 이미 한 일로 보고된다
      s.log.push({ timeMs: Date.now(), level: 'warning', sysId: item.sysId, text: `자동 대응 예고: ${s.auto.config.delayS}초 뒤 ${item.label} — ${item.title}` });
    }
    for (const item of auto.fire) {
      if (this.autoLeader) {
        this.fireAuto(item);
        continue;
      }
      // 대표 창이 아니다. 다만 대표 창이 가려져 브라우저가 멈춰 세웠을 수 있으므로,
      // 2초 안에 대표 창이 처리했다는 소식이 없으면 이 창이 대신 보낸다 (복귀·정지·착륙은 두 번 가도 해가 없다)
      const dueAt = now;
      window.setTimeout(() => {
        const heard = this.autoHandledAt.get(item.alertId);
        if (heard !== undefined && heard >= dueAt - 1000) return;
        const alert = this.store.state.alerts.find((a) => a.id === item.alertId);
        if (!alert?.active) return;
        this.fireAuto(item);
      }, 2000);
    }

    // 오래된 주변 비행체 보고는 지운다
    for (const [id, c] of Object.entries(s.traffic)) if (now - c.timeMs > TRAFFIC_EXPIRE_MS) delete s.traffic[id];

    // 음성: 새로 뜬 경고를 한 번 읽어 준다 (화면을 보고 있지 않아도 알 수 있게)
    if (this.soundLeader && !s.muted) {
      const first = raised.find((a) => a.level === 'emergency' && !a.id.includes(':msg:')) ?? raised.find((a) => !a.id.includes(':msg:'));
      if (first) speak(`${first.level === 'emergency' ? '비상' : '경고'}. ${first.title}`);
    }

    // 소리: 경고는 한 번, 비상은 확인할 때까지 2초마다
    if (this.soundLeader && !s.muted) {
      const emergencyOpen = alerts.some((a) => a.level === 'emergency' && !a.acked);
      if (emergencyOpen) {
        if (now - this.lastEmergencySoundMs > 2000) {
          this.lastEmergencySoundMs = now;
          playEmergency();
        }
      } else if (raised.some((a) => a.level === 'warning')) {
        playWarning();
      }
    }
    this.store.update((state) => { state.alerts = alerts; });
  }

  private tunedTries = new Map<number, number>();
  private tunedBusy = false;
  /**
   * 기체에 들어 있는 속도와 배터리 기준 전압을 읽는다 (한 대에 세 번까지). 못 읽은 속도는 기종 대푯값으로 계산한다.
   * 여러 대를 요청 하나로 묶는다: 따로 물으면 한 건이 몇 초씩 걸려 브라우저의 연결 자리(주소마다 6개)를 다 차지하고, 그동안 지도가 하나도 못 받는다
   */
  private readTuned(): void {
    if (this.tunedBusy) return;
    const want = Object.values(this.store.state.vehicles).filter((entry) => {
      const done = !!entry.tuned && typeof entry.tuned.BATT_LOW_VOLT === 'number';
      return !done && entry.frame && entry.link === 'ok' && (this.tunedTries.get(entry.info.sysId) ?? 0) < 3;
    }).slice(0, 10);
    if (!want.length) return;
    this.tunedBusy = true;
    for (const { info } of want) this.tunedTries.set(info.sysId, (this.tunedTries.get(info.sysId) ?? 0) + 1);
    void this.source.getParamsMany(want.map((e) => e.info.sysId), TUNED_PARAMS)
      .then((r) => { for (const entry of want) { const one = r.vehicles?.[entry.info.sysId]; if (one?.ok && one.values) entry.tuned = one.values; } }, () => undefined)
      .finally(() => { this.tunedBusy = false; });
  }

  /**
   * 기체의 해발 고도(지오이드 기준)와 지형 자료의 높이(타원체 기준)는 수십 m 어긋난다.
   * 이륙 지점이 지면에 있다고 보고, 그 자리의 지형 높이와 홈 고도의 차이를 보정값으로 쓴다.
   */
  private alignDatum(): void {
    const s = this.store.state;
    if (s.terrain !== 'world') return;
    for (const entry of Object.values(s.vehicles)) {
      const home = entry.info.home;
      if (!home) continue;
      const { sysId } = entry.info;
      const key = `${home.latDeg.toFixed(6)},${home.lonDeg.toFixed(6)},${home.altMslM.toFixed(1)}`;
      if (this.datumKey.get(sysId) === key) continue;
      this.datumKey.set(sysId, key);
      void this.terrain.sample([home]).then(([h]) => {
        if (h === null) {
          this.datumKey.delete(sysId); // 다음 주기에 다시 시도
          return;
        }
        entry.datumOffsetM = h - home.altMslM;
        this.datumReady.add(sysId);
      });
    }
  }

  /**
   * 진행 방향 앞쪽 15초 구간의 지면 높이를 미리 읽어, 이대로 가면 지면 여유가 모자라는지 본다.
   * (지점 이동·수동 비행처럼 미리 점검한 경로가 없는 비행을 위한 것)
   */
  private lookAhead(): void {
    const s = this.store.state;
    for (const entry of Object.values(s.vehicles)) {
      const f = entry.frame;
      const sysId = entry.info.sysId;
      const before = this.trackPoint.get(sysId);
      if (f) this.trackPoint.set(sysId, { latDeg: f.latDeg, lonDeg: f.lonDeg });
      if (!f || !before || s.terrain !== 'world' || !this.datumReady.has(sysId) || entry.link !== 'ok'
        || !isFlying(f) || f.groundSpeedMs < 1.5 || distanceM(before, f) < 1) {
        entry.terrainAhead = null;
        continue;
      }
      const track = bearingDeg(before, f) * (Math.PI / 180);
      // 임무·복귀 중에는 다음 지점에서 방향을 바꾸므로 그 지점까지만 본다 (그 너머는 올리기 전에 점검한 경로다).
      // 곧게 15초를 다 보면 모서리 너머의 건물을 보고 잘못 알린다.
      const item = f.mode === 'AUTO' ? entry.mission?.items[f.missionSeq] : undefined;
      const turnAt: GeoPoint | null = item && (item.kind === 'WAYPOINT' || item.kind === 'TAKEOFF') ? item
        : f.mode === 'RTL' || item?.kind === 'RTL' ? entry.info.home : null; // 복귀(임무의 마지막 복귀 항목 포함)는 이륙 지점까지만
      const reachM = turnAt ? distanceM(f, turnAt) + 5 : Infinity;
      // 가는 곳을 알면 그쪽을 본다. 지나온 자취의 방향은 모서리를 돈 직후 1~2초 동안 앞 구간을 가리켜 잘못 알린다
      const course = turnAt && reachM > 10 ? bearingDeg(f, turnAt) * (Math.PI / 180) : track;
      const times = [2, 4, 6, 8, 10, 12, 15].filter((t) => f.groundSpeedMs * t <= reachM);
      if (!times.length) {
        entry.terrainAhead = null;
        continue;
      }
      const points = times.map((t) => offsetM(f, Math.cos(course) * f.groundSpeedMs * t, Math.sin(course) * f.groundSpeedMs * t));
      // 비행 중에는 화면에서 윗면을 재지 않는다 (장면을 따로 그려 화면이 끊긴다): 지형 + 건물·숲 자료로 본다
      void Promise.all([this.terrain.sampleParts(points, false), groundObstacles(points)]).then(([parts, buildings]) => {
        // 지형 + 건물: 앞에 고층 건물이 있어도 경고한다. 건물은 한 번만 넣는다 (자료로 계산한 높이와 화면에서 잰 윗면 중 높은 쪽)
        const ground = parts.map(({ ground: g, top }, i) => (g === null ? null : Math.max(g + (buildings[i] ?? 0), top ?? -Infinity)));
        let worst: { clearanceM: number; inS: number; topMslM?: number } | null = null;
        let topMslM = -Infinity;
        ground.forEach((g, i) => {
          if (g === null) return;
          topMslM = Math.max(topMslM, g - entry.datumOffsetM);
          const clearanceM = f.altMslM + f.climbRateMs * times[i] - (g - entry.datumOffsetM);
          if (!worst || clearanceM < worst.clearanceM) worst = { clearanceM, inS: times[i] };
        });
        if (worst) (worst as { topMslM?: number }).topMslM = topMslM;
        entry.terrainAhead = worst;
      });
    }
  }

  // ---------- 창 사이 화면 상태 맞추기 ----------

  private applyAck(id: string): void {
    this.store.update((s) => {
      const avoided = /^(\d+):avoid$/.exec(id);
      const entry = avoided ? s.vehicles[Number(avoided[1])] : undefined;
      if (entry?.avoid && entry.avoid.state !== 'holding' && entry.avoid.state !== 'climbing') entry.avoid = null;
      s.alerts = s.alerts
        .map((a) => (a.id === id ? { ...a, acked: true } : a))
        .filter((a) => a.active || !a.acked);
    });
  }

  private onSync(message: SyncMessage): void {
    switch (message.type) {
      case 'select':
        this.store.update((s) => { s.selectedSysId = message.sysId; s.pickingGoto = false; });
        break;
      case 'ack':
        this.applyAck(message.id);
        break;
      case 'mute':
        this.store.update((s) => { s.muted = message.muted; });
        break;
      case 'draft':
        this.store.update((s) => { s.draftMission = message.mission; s.draftSysId = message.sysId ?? null; });
        break;
      case 'fleet-draft':
        this.store.update((s) => { s.fleetDraft = message.items; });
        break;
      case 'manual':
        this.store.update((s) => { s.manual = message.sysId === null ? null : { sysId: message.sysId, here: false, input: message.input }; });
        break;
      case 'airspace':
        this.store.update((s) => { s.airspace = message.config; });
        break;
      case 'auto':
        this.store.update((s) => { s.auto = { ...s.auto, config: message.config }; });
        break;
      case 'avoid':
        this.store.update((s) => { const e = s.vehicles[message.sysId]; if (e) e.avoid = message.report ? { ...message.report, atMs: performance.now() } : null; });
        break;
      case 'order':
        this.newOrder(message.sysId);
        if (message.to) this.heading.set(message.sysId, message.to);
        else this.heading.delete(message.sysId);
        break;
      case 'auto-handled':
        this.autoHandledAt.set(message.id, performance.now());
        this.store.update((s) => { s.auto = { ...s.auto, state: cancelAuto(s.auto.state, message.id) }; });
        break;
      case 'hello': {
        // 새로 열린 창에 지금의 화면 상태를 알려 준다
        const s = this.store.state;
        this.channel.postMessage({
          type: 'state', selectedSysId: s.selectedSysId, muted: s.muted, draft: s.draftMission, draftSysId: s.draftSysId, fleet: s.fleetDraft, airspace: s.airspace, auto: s.auto.config,
        } satisfies SyncMessage);
        break;
      }
      case 'state':
        this.store.update((s) => {
          if (message.selectedSysId !== null) s.selectedSysId = message.selectedSysId;
          s.muted = message.muted;
          s.draftMission = message.draft;
          s.draftSysId = message.draftSysId ?? null;
          s.fleetDraft = message.fleet ?? null;
          s.airspace = message.airspace;
          if (message.auto) s.auto = { ...s.auto, config: message.auto };
        });
        break;
    }
  }
}
