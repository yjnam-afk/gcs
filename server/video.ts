/**
 * 실제 영상과 객체 탐지 결과를 화면에 이어 주는 중계.
 *  - 영상: 저장소의 mediamtx 가 내보내는 WebRTC(WHEP)를 같은 출처로 중계한다 (계정은 서버만 안다)
 *  - 탐지: 저장소의 detector 가 WebSocket 으로 보내는 결과를 받아 화면 이벤트로 넘긴다
 * 주소를 설정하지 않으면 아무것도 하지 않는다 (화면은 합성 시점을 그대로 쓴다).
 */
import { createHmac } from 'node:crypto';
import type { DetectionResult } from '../src/core/types.ts';

export interface VideoConfig {
  /** 예: http://127.0.0.1:8899 (mediamtx WebRTC) */
  whepUrl: string;
  /** 스트림 이름 (예: cam1) */
  stream: string;
  user: string;
  pass: string;
  /** 예: ws://127.0.0.1:8070 */
  detectorWsUrl: string;
  /** detector 가 요구하는 접근 토큰의 서명 키. 비어 있으면 토큰 없이 접속한다 (detector 가 인증을 끈 경우) */
  detectorSecret: string;
}

export function loadVideoConfig(env: NodeJS.ProcessEnv): VideoConfig {
  return {
    whepUrl: (env.GCS_VIDEO_WHEP_URL ?? '').replace(/\/+$/, ''),
    stream: env.GCS_VIDEO_STREAM || 'cam1',
    user: env.GCS_VIDEO_USER ?? '',
    pass: env.GCS_VIDEO_PASS ?? '',
    detectorWsUrl: env.GCS_DETECTOR_WS_URL ?? '',
    detectorSecret: env.GCS_DETECTOR_SECRET ?? '',
  };
}

/** 화면이 보낸 SDP 제안을 mediamtx 로 넘기고 응답 SDP 를 돌려준다 */
export async function relayWhep(config: VideoConfig, offerSdp: string): Promise<{ status: number; body: string }> {
  if (!config.whepUrl) return { status: 503, body: '영상 서버 주소가 설정되지 않음 (GCS_VIDEO_WHEP_URL)' };
  if (!/^[\w-]{1,64}$/.test(config.stream)) return { status: 400, body: '스트림 이름이 잘못됨' };
  const headers: Record<string, string> = { 'Content-Type': 'application/sdp' };
  if (config.user) headers.Authorization = `Basic ${Buffer.from(`${config.user}:${config.pass}`).toString('base64')}`;
  try {
    const r = await fetch(`${config.whepUrl}/${config.stream}/whep`, {
      method: 'POST', headers, body: offerSdp, signal: AbortSignal.timeout(8000),
    });
    return { status: r.status, body: await r.text() };
  } catch {
    return { status: 502, body: '영상 서버에 닿지 않음' };
  }
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

/** detector 의 읽기 전용 접근 토큰 (HS256, 수명 100초) */
function capability(secret: string): string {
  const now = Math.floor(Date.now() / 1000);
  const head = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64url(JSON.stringify({ iss: 'edge-gcs', aud: 'detector', purpose: 'detection-read', sub: 'gcs-twin', iat: now, exp: now + 100 }));
  const sign = createHmac('sha256', secret).update(`${head}.${body}`).digest();
  return `${head}.${body}.${base64url(sign)}`;
}

/** detector 메시지를 화면용으로 추린다. 모양이 다르면 null */
export function parseDetection(raw: unknown): DetectionResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  const w = Number(m.frame_width);
  const h = Number(m.frame_height);
  if (typeof m.stream !== 'string' || !Array.isArray(m.detections) || !(w > 0) || !(h > 0)) return null;
  const detections = [];
  for (const d of m.detections.slice(0, 200)) {
    if (!d || typeof d !== 'object') continue;
    const o = d as Record<string, unknown>;
    const box = o.bbox;
    if (!Array.isArray(box) || box.length < 4 || !box.slice(0, 4).every((v) => Number.isFinite(Number(v)))) continue;
    detections.push({
      label: String(o.label ?? '?').slice(0, 40), confidence: Math.max(0, Math.min(1, Number(o.confidence) || 0)),
      // 화면 크기와 무관하게 쓰도록 0~1 로 바꾼다 (원본은 추론 프레임의 픽셀 좌표 x1,y1,x2,y2)
      box: [Number(box[0]) / w, Number(box[1]) / h, Number(box[2]) / w, Number(box[3]) / h] as [number, number, number, number],
      trackId: Number.isInteger(o.track_id) ? (o.track_id as number) : null,
    });
  }
  return { stream: m.stream, timeMs: Number.isFinite(Number(m.timestamp)) ? Number(m.timestamp) * 1000 : Date.now(), stale: m.stream_stale === true, detections };
}

/** detector 에 붙어서 결과를 넘겨 준다. 끊기면 3초 뒤 다시 붙는다. 돌려주는 함수로 멈춘다 */
export function followDetector(config: VideoConfig, onResult: (result: DetectionResult) => void): () => void {
  if (!config.detectorWsUrl) return () => undefined;
  let socket: WebSocket | null = null;
  let stopped = false;
  let retry: NodeJS.Timeout | null = null;
  const connect = (): void => {
    if (stopped) return;
    const url = config.detectorSecret
      ? `${config.detectorWsUrl}${config.detectorWsUrl.includes('?') ? '&' : '?'}capability=${capability(config.detectorSecret)}`
      : config.detectorWsUrl;
    try {
      socket = new WebSocket(url);
    } catch {
      retry = setTimeout(connect, 3000);
      return;
    }
    socket.onopen = () => console.log('[detector] 연결됨');
    socket.onmessage = (event) => {
      try {
        const result = parseDetection(JSON.parse(String(event.data)));
        if (result && result.stream === config.stream) onResult(result);
      } catch {
        // 모양이 다른 메시지는 버린다
      }
    };
    socket.onerror = () => undefined;
    socket.onclose = () => {
      if (!stopped) retry = setTimeout(connect, 3000);
    };
  };
  connect();
  return () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    socket?.close();
  };
}
