/**
 * 단독 실행 서버: 빌드된 화면(dist/)과 링크를 한 포트로 제공한다.
 *   npm run build && npm start          (실기체·SITL 연결)
 *   npm run build && npm run start:sim  (내장 시뮬레이션 기체 포함)
 */
import { createReadStream, existsSync, readFileSync, statSync, readdirSync } from 'node:fs';
import { brotliCompress, brotliCompressSync, constants as zc, createGzip, gzipSync } from 'node:zlib';
import { spawn, type ChildProcess } from 'node:child_process';
import { constants as osConstants, setPriority } from 'node:os';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.ts';
import { createLinkServer } from './http.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm', '.xml': 'application/xml', '.glb': 'model/gltf-binary', '.ktx2': 'image/ktx2',
};

const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg', '.xml', '.wasm', '.txt', '.geojson', '.czml', '.glsl']);
const packed = new Map<string, Buffer>();

const config = loadConfig(process.env, process.argv.includes('--sim') || process.argv.includes('--swarm'), process.argv.includes('--swarm') ? 3 : 1);
const port = Number(process.env.PORT) || 5173;
const host = process.env.HOST || '127.0.0.1';

if (!existsSync(join(root, 'index.html'))) {
  console.error('dist/ 가 없습니다. 먼저 npm run build 를 실행하세요.');
  process.exit(1);
}

const linkServer = await createLinkServer(config);

// ---- 트윈 자료 서버: 별도 프로세스 (타일을 만드는 무거운 계산이 기체 링크를 막지 않게). 죽으면 다시 띄운다
const here = dirname(fileURLToPath(import.meta.url));
const twinPort = Number(process.env.TWIN_PORT) || 5176;
const twinBundle = join(here, '..', 'dist-twin', 'server.js');
// 자료 서버는 둘을 띄운다. 한 프로세스는 한 번에 한 가지 계산만 하므로, 하나만 두면 Unity 가 지형·건물을 받는 동안
// 웹 지도의 바닥 그림·도로 폭이 그 뒤에 줄을 선다 (요청이 15초 제한에 걸려 실패하기도 했다).
//   0번: 웹 지도가 쓰는 것 (바닥 그림 paint · 차로 lanes · 이름 names · 도로 폭 · 음영 · 실사 건물 중계)
//   1번: 그 밖의 것 (Unity 가 받는 지형·바닥·건물 타일)
//   2번: 받아 둔 것을 그대로 건네는 것 (실사 건물 · 항공사진 · 음영). 계산이 없어 빠르다 → 바닥 그림 계산 뒤에 줄 서지 않게 따로 둔다
const TWIN_COUNT = 3;
const BAKE_INDEX = 3;
/** TWIN_BAKE=0 이면 미리 그리는 프로세스를 띄우지 않는다 (시험 서버가 운용 서버와 같은 저장 폴더에 같이 쓰지 않게) */
const BAKE_ON = process.env.TWIN_BAKE !== '0';
const RELAY_PATHS = /^\/twin\/(vworld3d|vworld3d-2|ground|hillshade)(\/|\?|$)/;
const WEB_PATHS = /^\/twin\/(map|paint|lanes|names|search|road-widths|road-path|hillshade|vworld3d|vworld3d-2|hdmap-status|airspace|ground|forest|forest-height|forest-stands)(\/|\?|$)/;
const twins: Array<ChildProcess | null> = Array.from({ length: TWIN_COUNT + 1 }, () => null);
let twinRestarts = 0;
let closing = false;
function startTwin(i = 0): void {
  if (!existsSync(twinBundle)) {
    if (i === 0) console.warn('dist-twin/ 이 없어 디지털 트윈 자료(/twin/)는 제공하지 않습니다. npm run build 를 다시 실행하세요.');
    return;
  }
  const startedAt = Date.now();
  // 실측 차선 자동 받기와 바닥 미리 만들기는 0번만 한다 (둘이 같은 파일을 같이 쓰지 않게)
  // 3번: 바닥을 미리 그리는 프로세스. 화면 요청을 받지 않고, 낮은 우선순위로 그리기만 한다
  const bake = i === BAKE_INDEX;
  const env = { ...process.env, TWIN_PORT: String(twinPort + i), ...(BAKE_ON ? { TWIN_BAKE_PORT: String(twinPort + BAKE_INDEX) } : {}), TWIN_MAIN_PORT: String(twinPort), ...(i === 0 ? {} : { TWIN_HDMAP_AUTO: '0', TWIN_WARM: '0' }), ...(i === 2 ? { TWIN_ROLE: 'relay' } : {}), ...(bake ? { TWIN_ROLE: 'bake' } : {}) };
  const child = spawn(process.execPath, [...(bake ? ['--max-old-space-size=1500'] : []), join(here, 'twin-worker.ts')], { cwd: join(here, '..'), env, stdio: 'inherit' });
  if (bake && child.pid) { try { setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* 우선순위를 못 낮춰도 돈다 */ } }
  twins[i] = child;
  child.once('exit', (code) => {
    twins[i] = null;
    if (closing) return;
    // 금방 다시 죽으면 간격을 늘린다 (최대 30초)
    twinRestarts = Date.now() - startedAt > 60_000 ? 0 : twinRestarts + 1;
    const wait = Math.min(30_000, 1000 * 2 ** Math.min(twinRestarts, 5));
    console.error(`[twin] 자료 서버 ${i}번이 끝났습니다 (코드 ${code}). ${wait / 1000}초 뒤 다시 띄웁니다`);
    setTimeout(() => startTwin(i), wait);
  });
}
for (let i = 0; i < TWIN_COUNT + (BAKE_ON ? 1 : 0); i += 1) startTwin(i);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { closing = true; for (const t of twins) t?.kill(); process.exit(0); });
// 링크는 어떤 오류에도 내려가지 않게 한다 (비행 중 화면이 끊기면 안 된다)
process.on('uncaughtException', (err) => console.error('[gcs] 처리하지 못한 오류 (계속 실행):', err));
process.on('unhandledRejection', (err) => console.error('[gcs] 처리하지 못한 거부 (계속 실행):', err));
const startedAtMs = Date.now();

const handle = (req: IncomingMessage, res: ServerResponse): void => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }).end(JSON.stringify({ ok: true, uptimeS: Math.round((Date.now() - startedAtMs) / 1000), twin: twins[0] !== null, twinRestarts }));
    return;
  }
  if (req.url?.startsWith('/twin/')) {
    // 웹 지도용은 0번, 나머지는 1번. 맡은 쪽이 죽어 있으면 살아 있는 쪽이 대신 받는다
    const want = RELAY_PATHS.test(req.url) ? 2 : WEB_PATHS.test(req.url) ? 0 : 1;
    const idx = twins[want] ? want : twins.findIndex((t, k) => t !== null && k < TWIN_COUNT);
    if (idx < 0) {
      res.writeHead(503, { 'Retry-After': '3' }).end();
      return;
    }
    const up = httpRequest({ host: '127.0.0.1', port: twinPort + idx, path: req.url, method: req.method, headers: req.headers }, (r) => {
      // 글자 자료(JSON)는 줄여서 보낸다: 차로 자료 한 번이 수백 KB 라 먼 곳에서 받으면 느리다. 타일(glb·png)은 이미 압축돼 있다
      const json = String(r.headers['content-type'] ?? '').includes('json') && !r.headers['content-encoding'] && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
      if (json) {
        const head = { ...r.headers, 'content-encoding': 'gzip', vary: 'Accept-Encoding' };
        delete head['content-length'];
        res.writeHead(r.statusCode ?? 502, head);
        r.pipe(createGzip({ level: 5 })).pipe(res);
        return;
      }
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    // 답이 없는 자료 서버를 끝없이 기다리지 않고, 화면이 그만 받겠다고 하면(지도를 옮김) 뒤쪽 요청도 거둔다
    up.setTimeout(120_000, () => up.destroy());
    res.on('close', () => up.destroy());
    up.on('error', () => { if (!res.headersSent) res.writeHead(503, { 'Retry-After': '3' }); res.end(); });
    req.pipe(up);
    return;
  }
  if (linkServer.handle(req, res)) return;
  let urlPath: string;
  try {
    urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
  } catch {
    res.writeHead(400).end();
    return;
  }
  let file = normalize(join(root, urlPath));
  if (!file.startsWith(root)) {
    res.writeHead(403).end();
    return;
  }
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(root, 'index.html');
  const st = statSync(file);
  const ext = extname(file);
  const etag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
  // 이름에 내용 해시가 붙은 파일(assets/)은 영원히, 나머지는 하루 (바뀌면 ETag 로 다시 받는다). 첫 화면은 늘 새로 확인한다
  const rel = file.slice(root.length).replace(/\\/g, '/');
  const cache = rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : ext === '.html' ? 'no-cache' : 'public, max-age=86400';
  const head: Record<string, string> = { 'Content-Type': MIME[ext] ?? 'application/octet-stream', 'Cache-Control': cache, ETag: etag };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, head).end();
    return;
  }
  // 글자 파일은 줄여서 보낸다 (화면 코드 4 MB → 약 1 MB). 한 번 줄인 것은 메모리에 둔다
  const accept = String(req.headers['accept-encoding'] ?? '');
  const enc = /\bbr\b/.test(accept) ? 'br' : /\bgzip\b/.test(accept) ? 'gzip' : '';
  if (enc && COMPRESSIBLE.has(ext) && st.size > 1024 && st.size < 32 * 1024 * 1024) {
    const key = `${enc}:${file}:${etag}`;
    let body = packed.get(key);
    if (!body) {
      const src = readFileSync(file);
      body = enc === 'br' ? brotliCompressSync(src, { params: { [zc.BROTLI_PARAM_QUALITY]: 6 } }) : gzipSync(src, { level: 6 });
      packed.set(key, body);
    }
    res.writeHead(200, { ...head, 'Content-Encoding': enc, Vary: 'Accept-Encoding', 'Content-Length': String(body.length) }).end(body);
    return;
  }
  res.writeHead(200, { ...head, 'Content-Length': String(st.size) });
  createReadStream(file).pipe(res);
};
// 건물 전용 통로 (포트 +20): 브라우저와 지도 엔진은 주소(포트)마다 동시 요청 수를 따로 센다.
// 한 주소로만 내보내면 바닥 사진·바닥 그림·숲 색 타일이 자리를 다 차지해, 바닥이 끝날 때까지 건물이 하나도 나가지 못한다
createServer(handle).listen(port + 20, host).on('error', (err) => console.warn(`[gcs] 건물 전용 통로(${port + 20})를 열지 못했습니다 — 한 통로로 동작합니다:`, err.message));
// 바닥 그림 전용 통로 (포트 +21): 처음 가는 곳의 그림은 한 장을 만드는 데 시간이 걸린다. 같은 통로로 내보내면 바로 줄 수 있는 항공사진이 그 뒤에서 10초 넘게 줄을 선다
createServer(handle).listen(port + 21, host).on('error', (err) => console.warn(`[gcs] 바닥 그림 전용 통로(${port + 21})를 열지 못했습니다 — 한 통로로 동작합니다:`, err.message));
createServer(handle).listen(port, host, () => {
  console.log(`GCS 화면: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}/`);
  warmPacked();
}).on('error', (err: NodeJS.ErrnoException) => {
  // 화면 포트를 못 열면 쓸모가 없는 서버다 → 이유를 적고 끝낸다
  console.error(err.code === 'EADDRINUSE' ? `${port} 포트를 다른 프로그램이 쓰고 있습니다. GCS 가 이미 켜져 있는지 보거나 PORT 로 다른 포트를 지정하세요.` : `화면 포트를 열지 못했습니다: ${err.message}`);
  closing = true;
  for (const t of twins) t?.kill();
  process.exit(1);
});

/** 큰 화면 코드는 첫 접속 전에 미리 줄여 둔다 (첫 요청이 줄이느라 2초 넘게 서버를 붙잡지 않게). 서버를 멈추지 않는 방식으로 하나씩 */
function warmPacked(): void {
  const dir = join(root, 'assets');
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const todo = names.filter((n) => COMPRESSIBLE.has(extname(n))).map((n) => join(dir, n));
  const next = (): void => {
    const file = todo.shift();
    if (!file) return;
    const st = statSync(file);
    if (st.size <= 1024 || st.size >= 32 * 1024 * 1024) return next();
    const key = `br:${file}:"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
    if (packed.has(key)) return next();
    brotliCompress(readFileSync(file), { params: { [zc.BROTLI_PARAM_QUALITY]: 6 } }, (err, body) => {
      if (!err) packed.set(key, body);
      next();
    });
  };
  next();
}
