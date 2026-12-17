/**
 * 화면(브라우저)과 링크 사이의 HTTP 계층.
 *   GET  /link/events   서버 → 화면 이벤트 스트림 (SSE)
 *   POST /link/command  { sysId, command }  → CommandResult (기체 ACK까지 기다린 결과)
 *   POST /link/mission  { sysId, mission }  → CommandResult
 *   GET  /link/replay/{이름}  비행 기록을 화면 이벤트로 풀어 준다 (한 줄에 하나, src/telemetry/replayFormat.ts)
 *   GET  /link/ports    시리얼 포트 목록과 RTK 상태 · POST /link/ports/open, /link/ports/close { path }
 *   POST /link/rtk/ntrip { host, port, mount, user, password } 또는 { off: true }
 *   POST /link/sim      { sysId, injection } 내장 시뮬레이터 시험 주입 (시뮬레이터를 띄웠을 때만)
 *
 * Vite 개발 서버의 미들웨어로도, 단독 서버(server/main.ts)로도 쓴다.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { once } from 'node:events';
import { createGzip } from 'node:zlib';
import { offsetM } from '../src/core/geo.ts';
import type { CommandResult, LinkEvent } from '../src/core/types.ts';
import type { ServerConfig } from './config.ts';
import { followDetector, relayWhep } from './video.ts';
import { VehicleLink } from './link/VehicleLink.ts';
import { Connections } from './link/connections.ts';
import { systemSerial, type SerialDriver } from './link/serial.ts';
import { replayLines } from './link/replay.ts';
import { SimVehicle } from './sim/SimVehicle.ts';

export interface LinkServer {
  /** 처리했으면 true. /link/ 가 아닌 요청은 false */
  handle(req: IncomingMessage, res: ServerResponse): boolean;
  close(): void;
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error('요청이 너무 큼'));
        req.removeAllListeners('data').resume(); // 남은 것은 읽어 버린다 (답은 보낼 수 있게 연결은 둔다)
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('JSON 형식이 아님'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

/**
 * 부른 이름이 이 서버의 것인가. 남의 도메인이 이 컴퓨터의 주소를 가리키게 바꿔치기하면(DNS rebinding)
 * 브라우저는 같은 사이트로 여기므로, 이름까지 확인해야 다른 사이트의 명령을 막을 수 있다.
 */
function hostAllowed(req: IncomingMessage, hosts: string[]): boolean {
  const host = req.headers.host;
  if (!host) return true;
  const name = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  return isIP(name) !== 0 || hosts.includes(name);
}

/** 다른 사이트의 페이지가 이 서버로 명령을 보내는 것을 막는다 */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

export async function createLinkServer(config: ServerConfig, serial: SerialDriver = systemSerial): Promise<LinkServer> {
  const link = new VehicleLink({
    udpPort: config.udpPort, bindAddress: config.udpBind, gcsSysId: config.gcsSysId, simulated: config.sim,
    video: !!config.video.whepUrl, detector: !!config.video.detectorWsUrl,
    tcp: config.tcp, tlogDir: config.tlogDir || undefined,
  });
  try {
    await link.start();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EADDRINUSE') {
      throw new Error(`UDP ${config.udpPort} 포트를 다른 프로그램(다른 GCS 등)이 쓰고 있습니다. 그 프로그램을 끄거나 GCS_UDP_PORT 로 다른 포트를 지정하세요.`);
    }
    throw err;
  }
  console.log(`[link] MAVLink 수신 대기: UDP ${config.udpBind}:${config.udpPort} (GCS System ID ${config.gcsSysId})`);

  const connections = new Connections(link, config.linksFile, serial);
  connections.start();

  const sims = new Map<number, SimVehicle>();
  if (config.sim) {
    // 기체마다 System ID 를 다르게 주고, 활주로 방향으로 세 줄(옆 10 m · 앞뒤 12 m)로 늘어놓는다. 첫 기체가 한가운데.
    // (전에는 동쪽으로 한 줄이라 30대면 350 m 밖까지 나가 나무와 도로 위에 놓였다)
    const along = (config.simHeadingDeg * Math.PI) / 180;
    for (let i = 0; i < config.simCount; i++) {
      const sysId = i + 1;
      const row = Math.floor(i / 3);
      const ahead = 12 * Math.ceil(row / 2) * (row % 2 ? 1 : -1);
      const side = [0, 10, -10][i % 3];
      const home = { ...config.simHome, ...offsetM(config.simHome, ahead * Math.cos(along) - side * Math.sin(along), ahead * Math.sin(along) + side * Math.cos(along)) };
      const kind = config.simTypes[i % config.simTypes.length];
      const sim = new SimVehicle({ sysId, home, gcsHost: '127.0.0.1', gcsPort: config.udpPort, kind });
      await sim.start();
      sims.set(sysId, sim);
    }
    console.log(`[sim] 내장 시뮬레이션 기체 ${config.simCount}대 시작 (ArduCopter 흉내, 실제 MAVLink 사용)`);
  }

  const clients = new Set<ServerResponse>();
  const write = (res: ServerResponse, event: LinkEvent): void => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  /** 모든 화면에 보낸다. 글로 바꾸는 일은 한 번만 한다 (30대 × 20 Hz × 화면 수) */
  const broadcast = (event: LinkEvent): void => {
    const text = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of clients) {
      // 받지 못하고 밀린 화면은 끊는다: 쌓아 두면 메모리가 차고, 그 화면은 어차피 한참 지난 값을 본다. 화면이 스스로 다시 붙는다
      if (res.writableLength > 1_000_000) { clients.delete(res); res.destroy(); continue; }
      res.write(text);
    }
  };
  link.on('event', broadcast);
  const stopDetector = followDetector(config.video, (result) => {
    broadcast({ type: 'detections', result });
  });
  const ping = setInterval(() => {
    broadcast({ type: 'ping', timeMs: Date.now() });
  }, 1000);

  const post = async (req: IncomingMessage, res: ServerResponse, run: (body: Record<string, unknown>) => Promise<CommandResult>): Promise<void> => {
    if (!sameOrigin(req) || !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      sendJson(res, 403, { ok: false, message: '허용되지 않은 요청' });
      return;
    }
    try {
      const body = (await readJson(req)) as Record<string, unknown>;
      sendJson(res, 200, await run(body));
    } catch (err) {
      sendJson(res, 400, { ok: false, message: (err as Error).message });
    }
  };

  // ───── 공간분석 서버(terrain_engine) 중계 ─────
  // 주소는 서버 설정에서만 받는다 (화면이 임의의 주소로 요청을 보내게 하지 않는다)
  const spatialStatus = async (): Promise<Record<string, unknown>> => {
    const base = config.terrainEngineUrl;
    const region = config.terrainRegion;
    if (!base) return { ok: false, configured: false, message: '공간분석 서버 주소가 설정되지 않음 (GCS_TERRAIN_ENGINE_URL)' };
    try {
      const r = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(3000) });
      if (!r.ok) return { ok: false, configured: true, region, message: `공간분석 서버 응답 ${r.status}` };
      const body = (await r.json()) as { drone?: unknown; regions_ready?: unknown };
      const ready = Array.isArray(body.regions_ready) ? body.regions_ready.map(String) : [];
      if (!region) return { ok: false, configured: true, regions: ready, message: '분석 지역이 설정되지 않음 (GCS_TERRAIN_REGION)' };
      if (body.drone === false) return { ok: false, configured: true, region, regions: ready, message: '공간분석 서버의 드론 가시권 기능이 꺼져 있음' };
      return { ok: true, configured: true, region, regions: ready };
    } catch {
      return { ok: false, configured: true, region, message: '공간분석 서버에 닿지 않음' };
    }
  };
  const spatialViewshed = async (b: Record<string, unknown>): Promise<CommandResult & { geojson?: unknown }> => {
    const base = config.terrainEngineUrl;
    if (!base || !config.terrainRegion) return { ok: false, message: '공간분석 서버 주소 또는 지역이 설정되지 않음' };
    const num = (k: string): number | undefined => (typeof b[k] === 'number' && Number.isFinite(b[k]) ? (b[k] as number) : undefined);
    const lng = num('lng'); const lat = num('lat'); const altitude = num('altitude_m');
    if (lng === undefined || lat === undefined || altitude === undefined) return { ok: false, message: 'lng, lat, altitude_m 이 필요함' };
    const body: Record<string, unknown> = {
      region: config.terrainRegion, lng, lat, altitude_m: altitude,
      altitude_ref: b.altitude_ref === 'MSL' ? 'MSL' : 'AGL',
      radius_m: Math.min(5000, Math.max(50, num('radius_m') ?? 1000)),
      fov_deg: num('fov_deg') ?? 360, target_height_m: num('target_height_m') ?? 0,
    };
    for (const k of ['heading_deg', 'vertical_fov_deg', 'pitch_deg']) if (num(k) !== undefined) body[k] = num(k);
    try {
      const r = await fetch(`${base}/drone-viewshed`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000),
      });
      const text = await r.text();
      let parsed: unknown = null;
      try { parsed = JSON.parse(text); } catch { /* 본문이 JSON 이 아니면 아래에서 상태 코드로 알린다 */ }
      if (!r.ok) {
        const detail = parsed && typeof parsed === 'object' && 'detail' in parsed ? JSON.stringify((parsed as { detail: unknown }).detail) : text.slice(0, 200);
        return { ok: false, message: `공간분석 서버 응답 ${r.status}: ${detail}` };
      }
      return { ok: true, geojson: parsed };
    } catch (err) {
      return { ok: false, message: `공간분석 서버 요청 실패: ${(err as Error).name === 'TimeoutError' ? '시간 초과' : '연결할 수 없음'}` };
    }
  };

  /** 이름으로 기록 파일을 찾는다. 폴더 밖은 열지 않는다 */
  const logFile = (name: string): string => {
    const dir = link.logs().dir;
    const file = dir && /^[\w.-]+\.tlog$/.test(name) ? join(dir, name) : '';
    return file && existsSync(file) ? file : '';
  };
  const sendReplay = async (file: string, res: ServerResponse): Promise<void> => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store' });
    const zip = createGzip({ level: 4 });
    zip.pipe(res);
    let gone = false;
    const closed = new Promise<void>((r) => res.on('close', () => { gone = true; r(); }));
    try {
      await replayLines(file, config.gcsSysId, async (text) => {
        if (gone) throw new Error('화면이 닫힘');
        if (!zip.write(text)) await Promise.race([once(zip, 'drain'), closed]);
      });
      zip.end();
    } catch (err) {
      if (!gone) console.error('[link] 비행 기록을 풀지 못함:', (err as Error).message);
      zip.destroy();
      res.destroy();
    }
  };

  return {
    handle(req, res) {
      const path = (req.url ?? '').split('?')[0];
      if (!path.startsWith('/link/')) return false;
      if (!hostAllowed(req, config.hosts)) {
        sendJson(res, 403, { ok: false, message: '등록되지 않은 주소 이름으로 접속함. 서버의 GCS_HOSTS 에 이 이름을 적으세요' });
        return true;
      }

      if (req.method === 'GET' && path === '/link/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write('retry: 1000\n\n');
        for (const event of link.snapshot()) write(res, event);
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return true;
      }
      if (req.method === 'GET' && path === '/link/logs') {
        sendJson(res, 200, link.logs());
        return true;
      }
      if (req.method === 'GET' && path.startsWith('/link/logs/')) {
        const name = path.slice('/link/logs/'.length); // 기록 파일 이름에는 바꿔 적을 글자가 없다
        const file = logFile(name);
        if (!file) { sendJson(res, 404, { ok: false, message: '그런 기록이 없음' }); return true; }
        const size = statSync(file).size;
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${name}"`, 'Content-Length': size, 'Cache-Control': 'no-store' });
        // 기록 중인 파일은 받는 동안에도 늘어난다 → 처음 잰 크기까지만 보낸다
        if (size) createReadStream(file, { end: size - 1 }).pipe(res);
        else res.end();
        return true;
      }
      if (req.method === 'GET' && path.startsWith('/link/replay/')) {
        const file = logFile(path.slice('/link/replay/'.length));
        if (!file) sendJson(res, 404, { ok: false, message: '그런 기록이 없음' });
        else void sendReplay(file, res);
        return true;
      }
      if (req.method === 'GET' && path === '/link/ports') {
        void connections.status().then((body) => sendJson(res, 200, body));
        return true;
      }
      if (req.method === 'POST' && path === '/link/ports/open') {
        void post(req, res, (b) => connections.open(String(b.path)));
        return true;
      }
      if (req.method === 'POST' && path === '/link/ports/close') {
        void post(req, res, async (b) => connections.close(String(b.path)));
        return true;
      }
      if (req.method === 'POST' && path === '/link/rtk/ntrip') {
        void post(req, res, async (b) => connections.setNtrip(b.off ? null : { host: String(b.host ?? '').trim(), port: Number(b.port) || 2101, mount: String(b.mount ?? '').trim().replace(/^\//, ''), user: String(b.user ?? '').trim(), password: String(b.password ?? '') }));
        return true;
      }
      if (req.method === 'POST' && path === '/link/command') {
        void post(req, res, (b) => link.command(Number(b.sysId), b.command as never));
        return true;
      }
      if (req.method === 'POST' && path === '/link/mission') {
        void post(req, res, (b) => link.uploadMission(Number(b.sysId), b.mission as never));
        return true;
      }
      if (req.method === 'POST' && path === '/link/video/whep') {
        if (!sameOrigin(req)) {
          sendJson(res, 403, { ok: false, message: '허용되지 않은 요청' });
          return true;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (c: Buffer) => { size += c.length; if (size <= 64_000) chunks.push(c); });
        req.on('end', () => {
          void relayWhep(config.video, Buffer.concat(chunks).toString('utf8')).then((r) => {
            res.writeHead(r.status, { 'Content-Type': r.status < 300 ? 'application/sdp' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(r.body);
          });
        });
        return true;
      }
      if (req.method === 'GET' && path === '/link/spatial/status') {
        void spatialStatus().then((body) => sendJson(res, 200, body));
        return true;
      }
      if (req.method === 'POST' && path === '/link/spatial/viewshed') {
        void post(req, res, (b) => spatialViewshed(b));
        return true;
      }
      if (req.method === 'POST' && path === '/link/params') {
        void post(req, res, (b) => link.getParams(Number(b.sysId), Array.isArray(b.names) ? b.names.map(String) : []));
        return true;
      }
      if (req.method === 'POST' && path === '/link/params/many') {
        void post(req, res, async (b) => {
          const ids = Array.isArray(b.sysIds) ? b.sysIds.map(Number).filter(Number.isFinite).slice(0, 30) : [];
          const names = Array.isArray(b.names) ? b.names.map(String) : [];
          const got = await Promise.all(ids.map(async (id) => [id, await link.getParams(id, names)] as const));
          return { ok: true, vehicles: Object.fromEntries(got) } as CommandResult;
        });
        return true;
      }
      if (req.method === 'POST' && path === '/link/params/all') {
        void post(req, res, (b) => link.listParams(Number(b.sysId)));
        return true;
      }
      if (req.method === 'POST' && path === '/link/param') {
        void post(req, res, (b) => link.setParam(Number(b.sysId), String(b.name), Number(b.value)));
        return true;
      }
      if (req.method === 'POST' && path === '/link/traffic') {
        // 레이더·RF 탐지기 같은 외부 장비가 주변 비행체를 알려 주는 입구
        void post(req, res, async (b) => {
          const c = b.contact as Record<string, unknown> | undefined;
          const n = (k: string): number => Number(c?.[k]);
          if (!c || typeof c.id !== 'string' || !c.id || ![n('latDeg'), n('lonDeg'), n('altMslM')].every(Number.isFinite)) {
            return { ok: false, message: 'contact.id, latDeg, lonDeg, altMslM 이 필요함' };
          }
          link.reportTraffic({
            id: c.id.slice(0, 24), callsign: typeof c.callsign === 'string' ? c.callsign.slice(0, 12) : '',
            latDeg: n('latDeg'), lonDeg: n('lonDeg'), altMslM: n('altMslM'),
            headingDeg: Number.isFinite(n('headingDeg')) ? n('headingDeg') : 0, speedMs: Number.isFinite(n('speedMs')) ? n('speedMs') : 0,
            climbMs: Number.isFinite(n('climbMs')) ? n('climbMs') : 0, squawk: null,
            emitter: typeof c.emitter === 'string' ? c.emitter.slice(0, 20) : '종류 미상', source: 'sensor', timeMs: Date.now(),
          });
          return { ok: true };
        });
        return true;
      }
      if (req.method === 'POST' && path === '/link/sim') {
        void post(req, res, async (b) => {
          const sim = sims.get(Number(b.sysId));
          if (!sim) return { ok: false, message: '시뮬레이션 기체가 아님' };
          sim.inject(b.injection as never);
          return { ok: true };
        });
        return true;
      }
      sendJson(res, 404, { ok: false, message: '없는 경로' });
      return true;
    },
    close() {
      clearInterval(ping);
      stopDetector();
      for (const res of clients) res.end();
      for (const sim of sims.values()) sim.stop();
      connections.stop();
      link.stop();
    },
  };
}
