import type { CommandResult, LinkEvent, Mission, SimInjection, VehicleCommand, ParamResult } from '../core/types';
import type { SpatialStatus, ViewshedRequest, TelemetrySource, Unsubscribe } from './TelemetrySource';

/** 링크 서버(/link/*)에 붙는 구현체. 수신은 SSE, 송신은 POST */
export class BridgeTelemetrySource implements TelemetrySource {
  private readonly baseUrl: string;
  private stream: EventSource | null = null;
  private eventListeners = new Set<(event: LinkEvent) => void>();
  private connectionListeners = new Set<(state: 'ok' | 'lost') => void>();
  private watchdog: number | null = null;
  private lastMessageAt = 0;
  private state: 'ok' | 'lost' | null = null;

  constructor(baseUrl = '') {
    this.baseUrl = baseUrl;
  }

  connect(): void {
    if (this.stream) return;
    const stream = new EventSource(`${this.baseUrl}/link/events`);
    this.stream = stream;
    stream.onmessage = (message) => {
      this.lastMessageAt = performance.now();
      this.setState('ok');
      const event = JSON.parse(message.data as string) as LinkEvent;
      for (const listener of this.eventListeners) listener(event);
    };
    stream.onerror = () => this.setState('lost'); // EventSource 가 알아서 다시 붙는다
    // 서버는 1초마다 ping 을 보낸다. 3초 넘게 조용하면 끊긴 것으로 본다
    this.watchdog = window.setInterval(() => {
      if (this.state === 'ok' && performance.now() - this.lastMessageAt > 3000) this.setState('lost');
    }, 500);
  }

  disconnect(): void {
    this.stream?.close();
    this.stream = null;
    if (this.watchdog !== null) window.clearInterval(this.watchdog);
  }

  onEvent(listener: (event: LinkEvent) => void): Unsubscribe {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onConnection(listener: (state: 'ok' | 'lost') => void): Unsubscribe {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }

  sendCommand(sysId: number, command: VehicleCommand): Promise<CommandResult> {
    return this.post('/link/command', { sysId, command });
  }

  uploadMission(sysId: number, mission: Mission): Promise<CommandResult> {
    return this.post('/link/mission', { sysId, mission });
  }

  injectSim(sysId: number, injection: SimInjection): Promise<CommandResult> {
    return this.post('/link/sim', { sysId, injection });
  }

  getParams(sysId: number, names: string[]): Promise<ParamResult> {
    return this.post('/link/params', { sysId, names });
  }

  getParamsMany(sysIds: number[], names: string[]): Promise<CommandResult & { vehicles?: Record<number, ParamResult> }> {
    return this.post('/link/params/many', { sysIds, names });
  }

  listParams(sysId: number): Promise<ParamResult & { count?: number; missing?: number }> {
    return this.post('/link/params/all', { sysId });
  }

  setParam(sysId: number, name: string, value: number): Promise<ParamResult> {
    return this.post('/link/param', { sysId, name, value });
  }

  async spatialStatus(): Promise<SpatialStatus> {
    try {
      const r = await fetch(`${this.baseUrl}/link/spatial/status`, { signal: AbortSignal.timeout(6000) });
      return (await r.json()) as SpatialStatus;
    } catch {
      return { ok: false, configured: false, message: 'GCS 서버에 닿지 않음' };
    }
  }

  viewshed(request: ViewshedRequest): Promise<CommandResult & { geojson?: unknown }> {
    return this.post('/link/spatial/viewshed', request) as Promise<CommandResult & { geojson?: unknown }>;
  }

  private setState(state: 'ok' | 'lost'): void {
    if (this.state === state) return;
    this.state = state;
    for (const listener of this.connectionListeners) listener(state);
  }

  private async post(path: string, body: unknown): Promise<ParamResult> {
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      return (await response.json()) as ParamResult;
    } catch {
      return { ok: false, message: 'GCS 서버에 닿지 않음 (명령이 전달되지 않았을 수 있음)' };
    }
  }
}
