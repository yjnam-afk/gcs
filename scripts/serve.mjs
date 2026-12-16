// 운용 실행: GCS 서버(server/main.ts)를 띄우고, 어떤 이유로든 끝나면 다시 띄운다.
//   npm run build && npm run serve            (실기체·SITL)
//   npm run build && npm run serve -- --sim   (내장 시뮬레이션 기체)
// 다른 PC 에서도 접속하게 하려면 HOST=0.0.0.0 으로 실행한다.
import { spawn } from 'node:child_process';
import { mkdirSync, openSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
let child = null;
let quick = 0;
let stopping = false;

// 창 없이 돌 때(자동 실행)는 GCS_LOG_FILE 에 기록한다. 20 MB 를 넘으면 .1 로 넘기고 새로 쓴다
const logFile = process.env.GCS_LOG_FILE;
function logFd() {
  if (!logFile) return 'inherit';
  mkdirSync(dirname(logFile), { recursive: true });
  try {
    if (statSync(logFile).size > 20 * 1024 * 1024) renameSync(logFile, logFile + '.1');
  } catch { /* 아직 없음 */ }
  return openSync(logFile, 'a');
}

function start() {
  const at = Date.now();
  child = spawn(process.execPath, [join(root, 'server', 'main.ts'), ...args], { cwd: root, stdio: (() => { const fd = logFd(); return ['ignore', fd, fd]; })() });
  child.once('exit', (code) => {
    if (stopping) return;
    quick = Date.now() - at > 60_000 ? 0 : quick + 1;
    const wait = Math.min(30_000, 1000 * 2 ** Math.min(quick, 5));
    console.error(`[serve] GCS 서버가 끝났습니다 (코드 ${code}). ${wait / 1000}초 뒤 다시 띄웁니다`);
    setTimeout(start, wait);
  });
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopping = true; child?.kill(); process.exit(0); });
start();
