/**
 * 한 창의 GCS 세션: 소스 이벤트를 저장소에 반영하고, 연결 상태·경고를 주기적으로 판정한다.
 * 창마다 하나씩 돌고, 창끼리는 화면 상태(선택 기체·경고 확인·음소거·작성 중 임무)만 맞춘다.
 * 기체 데이터는 각 창이 서버에서 직접 받으므로 창 하나가 닫혀도 다른 창은 그대로 동작한다.
 */
import { cancelAuto, parseAutoConfig, stepAuto, type AutoConfig, type AutoPending } from '../core/autoResponse';
import { newSightings } from '../core/detectionClasses';
import { evaluateConditions, reconcileAlerts, THRESHOLDS, type AlertCondition } from '../core/alerts';
import { DrainEstimator, estimateReturn } from '../core/battery';
import { bearingDeg, distanceM, offsetM } from '../core/geo';
import { Store, vehicleName, type VehicleEntry } from '../core/store';
import type {
  CommandResult, GeoPoint, LinkEvent, Mission, SimInjection, StatusSeverity, TelemetryFrame, VehicleCommand,
  VehicleFrame, VehicleInfo, ParamResult } from '../core/types';
import type { TerrainService } from '../cesium/terrain';
import { profileFor, returnConfigFor } from '../core/profiles';
import { TRAFFIC_EXPIRE_MS } from '../core/traffic';
import { speak } from './sound';
import { nearestRally, parseAirspace, type AirspaceConfig } from '../core/airspace';
import { requiredAltForLeg } from '../mission/plan';

const AIRSPACE_KEY = 'gcs-twin-airspace';
import type { TelemetrySource } from '../telemetry/TelemetrySource';
import { playEmergency, playWarning } from './sound';

const AUTO_KEY = 'gcs-twin-auto';

type SyncMessage =
  | { type: 'select'; sysId: number }
  | { type: 'ack'; id: string }
  | { type: 'mute'; muted: boolean }
  | { type: 'draft'; mission: Mission | null }
  | { type: 'airspace'; config: AirspaceConfig }
  | { type: 'manual'; sysId: number | null; input: string }
  | { type: 'auto'; config: AutoConfig }
  | { type: 'auto-handled'; id: string }
  | { type: 'hello' }
  | { type: 'state'; selectedSysId: number | null; muted: boolean; draft: Mission | null; airspace: AirspaceConfig; auto?: AutoConfig };

const COMMAND_LABEL: Record<VehicleCommand['type'], string> = {
  VELOCITY: '수동 조종', ARM: '시동', DISARM: '시동 끄기', TAKEOFF: '이륙', SET_MODE: '모드 변경', HOLD: '일시 정지',
  START_MISSION: '임무 시작', RTL: '복귀', LAND: '착륙', GOTO: '지점 이동',
};

export class Session {
  readonly store: Store;
  readonly source: TelemetrySource;
  readonly terrain: TerrainService;
  private channel = new BroadcastChannel('gcs-twin-ui');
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
  /** 1초 전 위치 (진행 방향 계산용) */
  private trackPoint = new Map<number, GeoPoint>();

  constructor(store: Store, source: TelemetrySource, terrain: TerrainService) {
    this.store = store;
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
      const before = this.store.state.server;
      this.store.update((s) => { s.server = state; });
      if (state === 'ok' && before === 'lost') this.log('info', null, 'GCS 서버 다시 연결됨');
    });
    this.source.connect();

    void this.terrain.ready.then((kind) => {
      this.store.update((s) => { s.terrain = kind; });
      this.log('info', null, kind === 'world'
        ? '지형 자료: Cesium World Terrain'
        : '지형 자료 없음 (Cesium ion 토큰 미설정). 지면 기준 고도는 이륙 지점 높이의 평지로 계산');
    });

    this.channel.onmessage = (e: MessageEvent<SyncMessage>) => this.onSync(e.data);
    this.channel.postMessage({ type: 'hello' } satisfies SyncMessage);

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

  // ---------- 화면에서 부르는 동작 ----------

  select(sysId: number): void {
    this.store.update((s) => { s.selectedSysId = sysId; s.pickingGoto = false; });
    this.channel.postMessage({ type: 'select', sysId } satisfies SyncMessage);
  }

  ack(id: string): void {
    this.applyAck(id);
    this.channel.postMessage({ type: 'ack', id } satisfies SyncMessage);
  }

  /** 자동 대응 설정을 바꾼다. 이 브라우저에 저장하고 다른 창에도 알린다 */
  setAutoConfig(config: AutoConfig): void {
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
    this.log('warning', item.sysId, `자동 대응 실행: ${item.label} — ${item.title}`);
    this.channel.postMessage({ type: 'auto-handled', id: item.alertId } satisfies SyncMessage);
    if (!this.store.state.muted) speak(`자동 대응. ${item.label}`);
    void this.command(item.sysId, item.command);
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

  setDraft(mission: Mission | null): void {
    this.store.update((s) => { s.draftMission = mission; });
    this.channel.postMessage({ type: 'draft', mission } satisfies SyncMessage);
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

  async setParam(sysId: number, name: string, value: number): Promise<ParamResult> {
    const result = await this.source.setParam(sysId, name, value);
    this.log(result.ok ? 'info' : 'warning', sysId,
      result.ok ? `기체 설정 변경: ${name} = ${value}` : `기체 설정 변경 실패: ${result.message ?? name}`);
    return result;
  }

  /** 공역 설정을 바꾼다. 이 브라우저에 저장하고 다른 창에도 알린다 */
  setAirspace(config: AirspaceConfig): void {
    this.store.update((s) => { s.airspace = config; });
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
    const required = await requiredAltForLeg(f, choice.point, home, this.sampleGround);
    if (required === null) return { ok: false, message: '가는 길의 지형 높이를 읽지 못해 보내지 않음' };
    const altRelM = Math.max(Math.round(f.altRelM), required, 5);
    this.log('info', sysId, `랠리 포인트 "${choice.name}" 로 이동 (${Math.round(choice.distanceM)} m, 높이 ${altRelM} m)`);
    return this.goto(sysId, choice.point, altRelM);
  }

  async command(sysId: number, command: VehicleCommand): Promise<CommandResult> {
    const label = COMMAND_LABEL[command.type];
    const result = await this.source.sendCommand(sysId, command);
    this.log(result.ok ? 'info' : 'warning', sysId,
      result.ok ? `명령 수락: ${label}` : `명령 거부: ${label} — ${result.message ?? '사유 없음'}`);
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
      const up = await this.command(sysId, { type: 'GOTO', latDeg: f.latDeg, lonDeg: f.lonDeg, altRelM });
      if (!up.ok) return up;
      const deadline = Date.now() + 120_000;
      for (;;) {
        await new Promise((r) => setTimeout(r, 500));
        const now = entry.frame;
        if (!now || entry.link === 'lost') return { ok: false, message: '상승 중 연결이 끊겨 이동을 보내지 않음' };
        if (now.mode !== 'GUIDED') return { ok: false, message: `상승 중 모드가 ${now.mode} 로 바뀌어 이동을 취소함` };
        if (now.altRelM >= altRelM - 2) break;
        if (Date.now() > deadline) return { ok: false, message: '상승이 끝나지 않아 이동을 취소함' };
      }
    }
    return this.command(sysId, { type: 'GOTO', latDeg: point.latDeg, lonDeg: point.lonDeg, altRelM });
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

  /** 지면 높이(해발). 지형 자료가 없으면 이륙 지점 높이의 평지로 본다 */
  sampleGround = async (points: GeoPoint[]): Promise<Array<number | null>> => {
    await this.terrain.ready;
    const entry = this.store.selected;
    if (this.store.state.terrain === 'world') {
      const offset = entry?.datumOffsetM ?? 0;
      return (await this.terrain.sample(points)).map((h) => (h === null ? null : h - offset));
    }
    return points.map(() => entry?.info.home?.altMslM ?? null);
  };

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
        this.onFrame(event.frame);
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
      case 'traffic':
        // 20Hz 프레임처럼 제자리에서 바꾸고, 화면 알림은 주기 갱신에 맡긴다
        this.store.state.traffic[event.contact.id] = { ...event.contact, timeMs: Date.now() };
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
  private onFrame(raw: TelemetryFrame): void {
    const s = this.store.state;
    const entry = s.vehicles[raw.sysId] ?? this.ensureVehicle({
      sysId: raw.sysId, autopilot: 'Generic', vehicleType: '기체', home: null,
    });
    const home = entry.info.home;

    // 지면 높이를 기체의 해발 고도 기준으로 맞춘다
    let terrainM: number | null = null;
    if (s.terrain === 'world') {
      const h = this.datumReady.has(raw.sysId) ? this.terrain.heightUnder(raw.sysId, raw) : null;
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
    entry.frameAtMs = performance.now();
    entry.homeDistanceM = home ? distanceM(home, frame) : null;

    if (frame.batteryPct !== null && home) {
      let est = this.drain.get(raw.sysId);
      if (!est) this.drain.set(raw.sysId, (est = new DrainEstimator()));
      const rate = frame.armed ? est.update(frame.batteryPct, frame.timeMs) : null;
      entry.ret = estimateReturn({
        batteryPct: frame.batteryPct, homeDistanceM: entry.homeDistanceM ?? 0, altRelM: frame.altRelM, drainPctPerS: rate,
      }, returnConfigFor(profileFor(entry.info.vehicleType)));
    } else {
      entry.ret = null;
    }

    if (frame.armed && entry.armedSinceMs === null) entry.armedSinceMs = Date.now();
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

    for (const entry of Object.values(s.vehicles)) {
      if (!entry.frame) continue;
      const age = now - entry.frameAtMs;
      const link = age > THRESHOLDS.linkLostMs ? 'lost' : age > THRESHOLDS.linkStaleMs ? 'stale' : 'ok';
      if (link !== entry.link) {
        if (link === 'lost') this.log('emergency', entry.info.sysId, '연결 끊김 (3초 넘게 수신 없음)');
        if (link === 'ok' && entry.link === 'lost') this.log('info', entry.info.sysId, '연결 복구');
        entry.link = link;
      }
    }

    this.alignDatum();
    if (++this.tickCount % 4 === 0) this.lookAhead();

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
        if (!alert?.active || !this.store.state.auto.config.enabled) return;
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
        || !f.armed || f.altRelM < 1 || f.groundSpeedMs < 1.5 || distanceM(before, f) < 1) {
        entry.terrainAhead = null;
        continue;
      }
      const course = bearingDeg(before, f) * (Math.PI / 180);
      const times = [2, 4, 6, 8, 10, 12, 15];
      const points = times.map((t) => offsetM(f, Math.cos(course) * f.groundSpeedMs * t, Math.sin(course) * f.groundSpeedMs * t));
      void this.terrain.sample(points).then((ground) => {
        let worst: { clearanceM: number; inS: number } | null = null;
        ground.forEach((g, i) => {
          if (g === null) return;
          const clearanceM = f.altMslM + f.climbRateMs * times[i] - (g - entry.datumOffsetM);
          if (!worst || clearanceM < worst.clearanceM) worst = { clearanceM, inS: times[i] };
        });
        entry.terrainAhead = worst;
      });
    }
  }

  // ---------- 창 사이 화면 상태 맞추기 ----------

  private applyAck(id: string): void {
    this.store.update((s) => {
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
        this.store.update((s) => { s.draftMission = message.mission; });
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
      case 'auto-handled':
        this.autoHandledAt.set(message.id, performance.now());
        this.store.update((s) => { s.auto = { ...s.auto, state: cancelAuto(s.auto.state, message.id) }; });
        break;
      case 'hello': {
        // 새로 열린 창에 지금의 화면 상태를 알려 준다
        const s = this.store.state;
        this.channel.postMessage({
          type: 'state', selectedSysId: s.selectedSysId, muted: s.muted, draft: s.draftMission, airspace: s.airspace, auto: s.auto.config,
        } satisfies SyncMessage);
        break;
      }
      case 'state':
        this.store.update((s) => {
          if (message.selectedSysId !== null) s.selectedSysId = message.selectedSysId;
          s.muted = message.muted;
          s.draftMission = message.draft;
          s.airspace = message.airspace;
          if (message.auto) s.auto = { ...s.auto, config: message.auto };
        });
        break;
    }
  }
}
