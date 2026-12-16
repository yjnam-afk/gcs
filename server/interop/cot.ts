/**
 * Cursor on Target(CoT) 위치 이벤트 출력 — TAK 계열 단말로 기체 위치를 내보낸다.
 * 문자열 생성(buildCotEvent)은 순수 함수이고, CotSender 는 UDP 로 보내기만 한다.
 */
import { createSocket, type Socket } from 'node:dgram';

export interface CotTrack {
  uid: string;
  callsign: string;
  latDeg: number;
  lonDeg: number;
  /** WGS84 타원체고 (m) */
  haeM: number;
  /** 진북 기준 진행 방향 (도) */
  courseDeg: number;
  speedMs: number;
  /** CoT 유형. 기본값은 아군·항공·군용·회전익·무인기 */
  type?: string;
  /** 이벤트 유효 시간 (초). 기본 10 */
  staleS?: number;
  remarks?: string;
}

const DEFAULT_TYPE = 'a-f-A-M-H-Q';
const DEFAULT_STALE_S = 10;

/** XML 속성·본문에 넣을 값의 특수문자를 바꾼다. */
function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 방위를 0 이상 360 미만으로 맞춘다. */
function wrap360(deg: number): number {
  const w = ((deg % 360) + 360) % 360;
  // 359.96 처럼 반올림하면 360.0 이 되는 값은 0 으로 돌린다.
  return w >= 359.95 ? 0 : w;
}

/** 기체 한 대의 CoT 이벤트 XML 한 건을 만든다. */
export function buildCotEvent(track: CotTrack, nowMs = Date.now()): string {
  const time = new Date(nowMs).toISOString();
  const stale = new Date(nowMs + (track.staleS ?? DEFAULT_STALE_S) * 1000).toISOString();
  const remarks = track.remarks ? `<remarks>${esc(track.remarks)}</remarks>` : '';
  return (
    `<event version="2.0" uid="${esc(track.uid)}" type="${esc(track.type ?? DEFAULT_TYPE)}" how="m-g"` +
    ` time="${time}" start="${time}" stale="${stale}">` +
    `<point lat="${track.latDeg.toFixed(7)}" lon="${track.lonDeg.toFixed(7)}" hae="${track.haeM.toFixed(1)}" ce="10" le="10"/>` +
    `<detail>` +
    `<contact callsign="${esc(track.callsign)}"/>` +
    `<track course="${wrap360(track.courseDeg).toFixed(1)}" speed="${track.speedMs.toFixed(2)}"/>` +
    remarks +
    `</detail>` +
    `</event>`
  );
}

/** 224.0.0.0–239.255.255.255 범위인지 확인한다. */
function isMulticast(host: string): boolean {
  const m = /^(\d{1,3})\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (!m) return false;
  const first = Number(m[1]);
  return first >= 224 && first <= 239;
}

/** CoT 이벤트를 UDP 로 보낸다. 전송 실패는 호출자에게 던지지 않는다. */
export class CotSender {
  private readonly host: string;
  private readonly port: number;
  private readonly socket: Socket;
  private warned = false;
  private closed = false;

  constructor(host: string, port: number) {
    this.host = host;
    this.port = port;
    this.socket = createSocket('udp4');
    this.socket.on('error', (err) => this.warn(err));
    if (isMulticast(host)) {
      // TTL 은 소켓이 바인드된 뒤에만 설정할 수 있다. 그 전에 보낸 것은 노드가 대기시킨다.
      this.socket.bind(0, () => {
        try {
          this.socket.setMulticastTTL(1);
        } catch (err) {
          this.warn(err);
        }
      });
    }
  }

  send(track: CotTrack): void {
    if (this.closed) return;
    // 위치가 없는 기체는 보내지 않는다.
    if (!Number.isFinite(track.latDeg) || !Number.isFinite(track.lonDeg)) return;
    try {
      this.socket.send(buildCotEvent(track), this.port, this.host, (err) => {
        if (err) this.warn(err);
      });
    } catch (err) {
      this.warn(err);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.close();
    } catch {
      // 이미 닫힌 소켓은 무시한다.
    }
  }

  /** 같은 경고가 주기마다 쌓이지 않도록 한 번만 남긴다. */
  private warn(err: unknown): void {
    if (this.warned) return;
    this.warned = true;
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`CoT 전송 실패 (${this.host}:${this.port}): ${reason}`);
  }
}
