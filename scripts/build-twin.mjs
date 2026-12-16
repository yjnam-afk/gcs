// 트윈 자료 서버(/twin/…)를 단독 실행용으로 묶는다 → dist-twin/server.js (운용 서버가 별도 프로세스로 띄운다)
import { build } from 'vite';

await build({
  configFile: false,
  publicDir: false,
  logLevel: 'warn',
  build: { ssr: 'src/twin/server.ts', outDir: 'dist-twin', emptyOutDir: true, target: 'node22' },
});
console.log('dist-twin/server.js 생성');
