/**
 * 트윈 자료 서버 (별도 프로세스). 지형·바닥 그림·건물 타일을 만드는 일은 계산이 무거워서,
 * 기체 링크(텔레메트리 중계)와 같은 프로세스에 두면 타일을 만드는 동안 기체 수신이 밀린다.
 * 운용 서버(server/main.ts)가 이 파일을 자식 프로세스로 띄우고 /twin/ 요청을 넘겨준다. 죽으면 다시 띄운다.
 */
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const bundle = join(here, '..', 'dist-twin', 'server.js');
const { handleTwin } = (await import(pathToFileURL(bundle).href)) as { handleTwin: (req: unknown, res: unknown) => boolean };
const port = Number(process.env.TWIN_PORT) || 5176;

createServer((req, res) => {
  if (!handleTwin(req, res)) res.writeHead(404).end();
}).listen(port, '127.0.0.1', () => {
  console.log(`[twin] 자료 서버 준비: 127.0.0.1:${port}`);
});
process.on('uncaughtException', (err) => {
  console.error('[twin] 처리하지 못한 오류 (계속 실행):', err);
});
process.on('unhandledRejection', (err) => {
  console.error('[twin] 처리하지 못한 거부 (계속 실행):', err);
});
