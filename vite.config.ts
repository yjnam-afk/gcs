import { type Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import { loadConfig } from './server/config.ts';
import { createLinkServer, type LinkServer } from './server/http.ts';

/** 개발 서버에 MAVLink 링크를 함께 띄운다. `vite --mode sim` 이면 내장 시뮬레이션 기체도 띄운다 */
function gcsLink(): Plugin {
  let server: LinkServer | null = null;
  return {
    name: 'gcs-link',
    apply: 'serve',
    async configureServer(vite) {
      // 설정 파일이 바뀌어 개발 서버가 스스로 다시 뜰 때, 이전 링크가 UDP 포트를 쥐고 있으면 새 링크가 뜨지 못한다
      const shared = globalThis as { __gcsLink?: LinkServer | null };
      if (shared.__gcsLink) {
        shared.__gcsLink.close();
        shared.__gcsLink = null;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      server = await createLinkServer(loadConfig(process.env, vite.config.mode === 'sim' || vite.config.mode === 'swarm', vite.config.mode === 'swarm' ? 3 : 1));
      shared.__gcsLink = server;
      vite.middlewares.use((req, res, next) => {
        if (!server || !server.handle(req, res)) next();
      });
      // 디지털 트윈 자료 (3D Tiles): 건물 생성기 등 화면 소스를 그대로 쓰므로 Vite 로 불러온다. 고치면 다음 요청부터 반영된다
      vite.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/twin/')) return next();
        vite.ssrLoadModule('/src/twin/server.ts').then(
          (mod) => { if (!(mod as { handleTwin: (q: typeof req, s: typeof res) => boolean }).handleTwin(req, res)) next(); },
          (err: unknown) => next(err as Error),
        );
      });
      vite.httpServer?.once('close', () => {
        server?.close();
        if (shared.__gcsLink === server) shared.__gcsLink = null;
      });
    },
  };
}

export default defineConfig({
  // 테스트 실행 중에는 UDP 링크를 띄우지 않는다
  plugins: process.env.VITEST ? [] : [gcsLink()],
  server: { port: 5173, strictPort: true },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 6000,
    // 본 화면과 건물 생성 시험 페이지
    rollupOptions: { input: { main: 'index.html', procgen: 'procgen-test.html' } },
  },
  // 테스트는 개발 서버와 캐시 폴더를 따로 쓴다 (같이 쓰면 개발 서버가 켜져 있을 때 테스트가 시작도 못 하고 실패하는 일이 있었다)
  cacheDir: process.env.VITEST ? 'node_modules/.vite-test' : 'node_modules/.vite',
  test: { include: ['src/**/*.test.ts', 'server/**/*.test.ts'] },
});
