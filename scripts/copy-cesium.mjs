// Cesium 정적 자원(Workers, Assets 등)을 public/cesium 으로 복사한다.
// CDN을 쓰지 않고 로컬 패키지에서만 가져온다. 버전이 같으면 건너뛴다.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'node_modules', 'cesium', 'Build', 'Cesium');
const dest = join(root, 'public', 'cesium');
const version = JSON.parse(readFileSync(join(root, 'node_modules', 'cesium', 'package.json'), 'utf8')).version;
const marker = join(dest, '.version');

if (existsSync(marker) && readFileSync(marker, 'utf8') === version) {
  process.exit(0);
}
rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
for (const dir of ['Workers', 'Assets', 'ThirdParty', 'Widgets']) {
  cpSync(join(src, dir), join(dest, dir), { recursive: true });
}
writeFileSync(marker, version);
console.log(`cesium ${version} 정적 자원 복사 완료 → public/cesium`);
