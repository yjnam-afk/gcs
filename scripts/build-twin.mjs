// 트윈 자료 서버(/twin/…)를 단독 실행용으로 묶는다 → dist-twin/server.js (운용 서버가 별도 프로세스로 띄운다)
import { build } from 'vite';

await build({
  configFile: false,
  publicDir: false,
  logLevel: 'warn',
  build: {
    ssr: true, outDir: 'dist-twin', emptyOutDir: true, target: 'node22',
    // compose: 바닥을 합치는 일꾼이 따로 불러 쓴다
    rollupOptions: { input: { server: 'src/twin/server.ts', compose: 'src/twin/compose.ts' }, output: { entryFileNames: '[name].js', chunkFileNames: '[name]-[hash].js' } },
  },
});
console.log('dist-twin/server.js 생성');
