import type { CommandResult, LinkEvent, ParamResult, TelemetryFrame } from '../core/types';
import { unpackLine, type ReplayEvent } from './replayFormat';
import type { SpatialStatus, TelemetrySource, Unsubscribe, ViewshedRequest } from './TelemetrySource';

const REFUSED: CommandResult = { ok: false, message: '기록 재생 중 · 기체로 보내지 않음' };
/** 멈춰 둔 동안 마지막 상태를 다시 알리는 간격 (안 그러면 화면이 '연결 끊김' 으로 본다) */
const KEEP_MS = 500;

/** 지난 비행 기록을 시간에 맞춰 흘린다. 명령은 하나도 나가지 않는다 */
export class ReplayTelemetrySource implements TelemetrySource {
  readonly name: string;
  private events: ReplayEvent[] = [];
  /** 기체마다 상태가 있는 자리 (events 의 번호) */
  private frames = new Map<number, number[]>();
  private next = 0;
  private timer: number | undefined;
  private lastTick = 0;
  private keepAt = 0;
  private eventListeners = new Set<(event: LinkEvent) => void>();
  private connectionListeners = new Set<(state: 'ok' | 'lost') => void>();
  /** 읽는 정도 0~1. 다 읽으면 1 */
  progress = 0;
  error = '';
  startMs = 0;
  endMs = 0;
  atMs = 0;
  speed = 1;
  playing = false;
  /** 화면이 값을 다시 그릴 때 */
  onChange: () => void = () => undefined;
  /** 다른 때로 건너뛸 때: 그 뒤의 일(경고·기록)을 지울 기회 */
  onSeek: () => void = () => undefined;

  constructor(name: string) { this.name = name; }

  connect(): void { void this.load(); }

  private async load(): Promise<void> {
    try {
      const res = await fetch(`/link/replay/${encodeURIComponent(this.name)}`);
      if (!res.ok || !res.body) throw new Error(res.status === 404 ? '그런 기록이 없음' : `서버 응답 ${res.status}`);
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let rest = '';
      let shown = 0;
      for (;;) {
        const { value, done } = await reader.read();
        const lines = (rest + (value ?? '')).split('\n');
        rest = done ? '' : lines.pop() ?? '';
        for (const line of lines) {
          if (!line) continue;
          const v = unpackLine(line);
          if (typeof v === 'number') this.progress = Math.min(0.99, v);
          else this.events.push(v);
        }
        if (performance.now() - shown > 100) { shown = performance.now(); this.onChange(); }
        if (done) break;
      }
      // 시각이 뒤로 간 자리(컴퓨터 시계를 맞춤)가 있어도 차례로 흐르게 한다
      this.events.sort((a, b) => a.t - b.t);
      const first = this.events.find((x) => x.e.type === 'frame');
      if (!first) throw new Error('위치가 든 기록이 아님');
      this.events.forEach((x, i) => {
        if (x.e.type !== 'frame') return;
        const id = x.e.frame.sysId;
        const list = this.frames.get(id);
        if (list) list.push(i); else this.frames.set(id, [i]);
      });
      this.startMs = first.t;
      this.endMs = this.events[this.events.length - 1].t;
      this.progress = 1;
      for (const l of this.connectionListeners) l('ok');
      this.emit({ type: 'hello', source: { label: `비행 기록 ${this.name}`, simulated: false, gcsSysId: 0 }, vehicles: [] });
      this.seek(this.startMs);
      this.lastTick = performance.now();
      // 지도가 다 뜬 다음에 움직이기 시작한다
      if (document.body.dataset.mapReady) this.playing = true;
      else window.addEventListener('gcs-map-ready', () => this.play(true), { once: true });
      this.timer = window.setInterval(() => this.tick(), 50);
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    }
    this.onChange();
  }

  private emit(event: LinkEvent): void { for (const l of this.eventListeners) l(event); }

  private tick(): void {
    const now = performance.now();
    const gone = Math.min(500, now - this.lastTick); // 화면이 멈칫해도 한꺼번에 건너뛰지 않는다
    this.lastTick = now;
    if (!this.playing) {
      if (now - this.keepAt > KEEP_MS) { this.keepAt = now; this.repeat(); }
      return;
    }
    this.atMs = Math.min(this.endMs, this.atMs + gone * this.speed);
    while (this.next < this.events.length && this.events[this.next].t <= this.atMs) { this.emit(this.events[this.next].e); this.next += 1; }
    if (this.atMs >= this.endMs) this.playing = false;
    this.onChange();
  }

  /** 지금 시각의 그 기체 상태가 있는 자리 (frames 목록의 순번). 아직 없으면 -1 */
  private indexOf(list: number[]): number {
    let lo = 0, hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] < this.next) lo = mid + 1; else hi = mid; }
    return lo - 1;
  }
  private frameAt(i: number): TelemetryFrame { return (this.events[i].e as Extract<LinkEvent, { type: 'frame' }>).frame; }
  /** 그 기체의 모든 상태 (그래프) */
  history(sysId: number): TelemetryFrame[] { return (this.frames.get(sysId) ?? []).map((i) => this.frameAt(i)); }
  /** 멈춰 있는 동안: 그때 받고 있던 기체만 다시 알린다 (그때 이미 끊겨 있던 기체는 끊긴 채로 둔다) */
  private repeat(): void {
    for (const list of this.frames.values()) {
      const k = this.indexOf(list);
      if (k >= 0 && this.atMs - this.events[list[k]].t < 2500) this.emit({ type: 'frame', frame: this.frameAt(list[k]) });
    }
  }

  play(on: boolean): void {
    if (this.progress < 1) return;
    if (on && this.atMs >= this.endMs) this.seek(this.startMs);
    this.playing = on;
    this.onChange();
  }

  seek(toMs: number): void {
    if (!this.events.length) return;
    this.atMs = Math.max(this.startMs, Math.min(this.endMs, toMs));
    let lo = 0, hi = this.events.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.events[mid].t <= this.atMs) lo = mid + 1; else hi = mid; }
    this.next = lo;
    this.onSeek();
    // 그때의 기체 정보와 임무: 마지막으로 알려진 것
    const last = new Map<string, LinkEvent>();
    for (let i = 0; i < lo; i += 1) {
      const e = this.events[i].e;
      if (e.type === 'vehicle') last.set(`v${e.vehicle.sysId}`, e);
      else if (e.type === 'mission') last.set(`m${e.sysId}`, e);
    }
    for (const e of last.values()) this.emit(e);
    for (const [sysId, list] of this.frames) {
      const k = this.indexOf(list);
      if (k < 0) continue;
      if (!last.has(`m${sysId}`)) this.emit({ type: 'mission', sysId, mission: { name: '', createdAtMs: 0, items: [] } });
      const now = this.frameAt(list[k]);
      if (now.armed) {
        // 비행 시간이 맞게 나오도록 시동이 걸린 순간부터 알린다
        let a = k;
        while (a > 0 && this.frameAt(list[a - 1]).armed) a -= 1;
        this.emit({ type: 'frame', frame: { ...this.frameAt(list[a]), armed: false } });
        this.emit({ type: 'frame', frame: this.frameAt(list[a]) });
      }
      this.emit({ type: 'frame', frame: now });
    }
    this.onChange();
  }

  disconnect(): void { window.clearInterval(this.timer); }
  onEvent(listener: (event: LinkEvent) => void): Unsubscribe { this.eventListeners.add(listener); return () => this.eventListeners.delete(listener); }
  onConnection(listener: (state: 'ok' | 'lost') => void): Unsubscribe { this.connectionListeners.add(listener); return () => this.connectionListeners.delete(listener); }

  sendCommand(): Promise<CommandResult> { return Promise.resolve(REFUSED); }
  uploadMission(): Promise<CommandResult> { return Promise.resolve(REFUSED); }
  injectSim(): Promise<CommandResult> { return Promise.resolve(REFUSED); }
  getParams(): Promise<ParamResult> { return Promise.resolve(REFUSED); }
  getParamsMany(): Promise<CommandResult> { return Promise.resolve(REFUSED); }
  listParams(): Promise<ParamResult> { return Promise.resolve(REFUSED); }
  setParam(): Promise<ParamResult> { return Promise.resolve(REFUSED); }
  spatialStatus(): Promise<SpatialStatus> { return Promise.resolve({ ok: false, configured: false, message: '기록 재생 중' }); }
  viewshed(_request: ViewshedRequest): Promise<CommandResult> { return Promise.resolve(REFUSED); }
}
