/**
 * 단독 실행 서버: 빌드된 화면(dist/)과 링크를 한 포트로 제공한다.
 *   npm run build && npm start          (실기체·SITL 연결)
 *   npm run build && npm run start:sim  (내장 시뮬레이션 기체 포함)
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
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

const config = loadConfig(process.env, process.argv.includes('--sim') || process.argv.includes('--swarm'), process.argv.includes('--swarm') ? 3 : 1);
const port = Number(process.env.PORT) || 5173;
const host = process.env.HOST || '127.0.0.1';

if (!existsSync(join(root, 'index.html'))) {
  console.error('dist/ 가 없습니다. 먼저 npm run build 를 실행하세요.');
  process.exit(1);
}

const linkServer = await createLinkServer(config);

createServer((req, res) => {
  if (linkServer.handle(req, res)) return;
  const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
  let file = normalize(join(root, urlPath));
  if (!file.startsWith(root)) {
    res.writeHead(403).end();
    return;
  }
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(root, 'index.html');
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
}).listen(port, host, () => {
  console.log(`GCS 화면: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}/`);
});
