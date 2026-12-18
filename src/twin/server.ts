/**
 * 트윈 자료 서버 (HTTP). 개발 서버에 붙어 /twin/ 아래를 맡는다.
 *
 *   /twin/terrain/tileset.json?lon=&lat=&r=     지형 (사내 DEM)
 *   /twin/terrain/{z}/{x}/{y}.glb
 *   /twin/buildings/tileset.json?lon=&lat=&r=   건물 (사내 building_3d 외곽선·높이, 무늬 없는 벽)
 *   /twin/buildings/{cx}/{cy}.glb
 *   /twin/ground/{z}/{x}/{y}.png                바닥 = 실제 항공사진 (브이월드 Satellite, 국토지리정보원). 지어낸 재질 없음
 *   /twin/pointcloud/{이름}/tileset.json        실측 점군 3D Tiles (scripts/pointcloud_to_tiles.py 결과, TWIN_DATA_DIR/tiles/{이름})
 *   /twin/vworld3d/{경로}                        브이월드 3차원 입체모형 (국토부, 실사 외벽, 전국) 중계. 앞의 BOM 만 떼어 준다
 *   /twin/hillshade/{z}/{x}/{y}.png              지형 음영 (웹 지도에 덧씌운다)
 *   /twin/lanes?lon=&lat=&r=                     실측 차로(폭)·보도·자전거도로·횡단보도 (정밀도로지도)
 *   /twin/road-path?lon=&lat=&len=               고른 지점에서 가장 가까운 도로의 실제 선형 (도로 정찰 경로)
 *   /twin/names?lon=&lat=&r=                     도로명·지명 (웹 지도 이름표)
 *   /twin/height?lon=&lat=                      그 지점의 지면 높이 (트윈 지형과 같은 DEM). 드론 높이 맞추기용
 *
 * lon·lat 를 빼면 시뮬레이션 기체 시작 위치(GCS_SIM_LAT/LON), 그것도 없으면 김천드론자격센터 활주로. r 기본 3000 m.
 * Unreal·Unity 의 Cesium 플러그인에는 tileset.json 주소를 그대로 넣는다.
 */
import { searchPlaces, SEARCH_DOWN } from './search';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { demBytes, demTileStrict, heightAt } from './dem';
import { aerialDown, aerialHas, aerialTile } from './aerial';
import { dongAt, hillshadeTile, mapNames, roadPath, roadWidths } from './mapExtras';
import { hdMarksIn, hdReady, hdRoadsIn } from './hdmap';
import { tileBounds } from './geo';
import { mapTile } from './mapTile';
import { roofTile } from './roofs';
import { railsIn } from './rails';
import { GLB_DIR, hdmapAutoStatus, hdmapSettled, PAINT_DIR, paintEpoch, wantHdmap } from './hdmapAuto';
import { encodePng, groundTile } from './ground';
import { nationalAirspace } from './airspace';
import { obstaclesNear } from './obstacles';
import { weatherAt } from './weather';
import { areaSub, areaTileset, bakeArea, cdnFetch } from './cityArea';
import { forestHeights, forestLabels, forestTile } from './forest';
import { appendFile, readFile, stat } from 'node:fs/promises';
import { constants, setPriority } from 'node:os';
import { saveFile, saveLater } from './cacheFile';
import { join, normalize } from 'node:path';

const DATA_DIR = process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data';
import { buildingCellGlb, buildingsTileset, terrainTileGlb, terrainTileset, type Area } from './tiles';

const BUILDINGS_URL = (process.env.TWIN_BUILDINGS_URL ?? process.env.VITE_TWIN_BUILDINGS_URL ?? 'http://10.0.120.204/collections/building_3d/items').trim();

/** glb = null 은 "그 칸에 아무것도 없음을 확인했다". keep = false 는 자료가 덜 들어간 것: 보여 주되 저장하지 않는다 */
interface Made { glb: Uint8Array | null; keep: boolean }
const glbCache = new Map<string, Promise<Made>>();
const glbSize = new Map<string, number>();
let glbBytes = 0;
/** 타일 하나가 몇 KB 부터 몇 MB 까지라 장 수가 아니라 크기로 묶는다 */
const GLB_CACHE_BYTES = 256 * 1024 * 1024;
const forget = (key: string): void => { glbBytes -= glbSize.get(key) ?? 0; glbSize.delete(key); glbCache.delete(key); };

/** 만든 타일은 디스크에도 저장 → 서버를 다시 켜도 바로 나간다. 재질·형상 규칙이 바뀌면 저장 자리(GLB_DIR)의 번호를 올린다 */
const OLD_CACHE_VERSIONS = ['v4', 'v3', 'v2'];
/** "건물 없음"은 일주일 뒤 다시 확인한다 (새로 지은 건물이 자료에 들어온다) */
const EMPTY_KEEP_MS = 7 * 24 * 3600_000;

async function fromDisk(key: string, make: () => Promise<Made>): Promise<Made> {
  const file = join(GLB_DIR, `${key.replace(/[^a-z0-9]+/gi, '_')}.glb`);
  const b = await readFile(file).catch(() => null);
  if (b?.length) return { glb: new Uint8Array(b), keep: true };
  if (b && Date.now() - ((await stat(file).catch(() => null))?.mtimeMs ?? 0) < EMPTY_KEEP_MS) return { glb: null, keep: true };
  let made: Made;
  try {
    made = await make();
  } catch (err) {
    // 원본 서버가 답하지 못할 때: 예전에 만들어 둔 것이 있으면 그것을 보여 준다 (새 캐시에는 남기지 않아, 서버가 돌아오면 다시 만든다)
    for (const old of OLD_CACHE_VERSIONS) {
      try {
        const b = await readFile(join(DATA_DIR, 'cache', old, `${key.replace(/[^a-z0-9]+/gi, '_')}.glb`));
        if (b.length) return { glb: new Uint8Array(b), keep: false };
      } catch {
        /* 없음 */
      }
    }
    throw err;
  }
  if (made.keep) await saveFile(file, made.glb ?? new Uint8Array()).catch(() => undefined);
  return made;
}

function cached(key: string, make: () => Promise<Made>): Promise<Made> {
  let hit = glbCache.get(key);
  if (!hit) {
    hit = fromDisk(key, make);
    glbCache.set(key, hit);
    hit.then((m) => {
      if (!m.keep) return forget(key);
      const n = (m.glb?.length ?? 0) + 200;
      glbSize.set(key, n);
      glbBytes += n;
      for (const old of glbSize.keys()) { if (glbBytes <= GLB_CACHE_BYTES || old === key) break; forget(old); }
    }, () => forget(key));
  }
  return hit;
}

/** 잘못된 물음 (400 으로 답한다) */
class BadRequest extends Error {}
/** 자료가 있는 곳은 우리나라뿐이다. 엉뚱한 좌표(극지방 등)로 타일을 세다가 서버가 멈추지 않게 여기서 거른다 */
function pointOf(url: URL): [number, number] {
  const lonText = url.searchParams.get('lon'), latText = url.searchParams.get('lat');
  const lon = Number(lonText), lat = Number(latText);
  if (!lonText || !latText || !(lon >= 123 && lon <= 133 && lat >= 32 && lat <= 40)) throw new BadRequest('좌표가 없거나 우리나라 밖입니다');
  return [lon, lat];
}

function areaOf(url: URL): Area {
  const [lonDeg, latDeg] = url.searchParams.has('lon') || url.searchParams.has('lat') ? pointOf(url) : [Number(process.env.GCS_SIM_LON) || 128.16238, Number(process.env.GCS_SIM_LAT) || 36.17574];
  return { lonDeg, latDeg, radiusM: Math.min(20_000, Math.max(300, Number(url.searchParams.get('r')) || 3000)) };
}

const CORS = { 'Access-Control-Allow-Origin': '*' };

function sendJson(res: ServerResponse, body: object): void {
  res.writeHead(200, { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify(body));
}

const EMPTY_GLB = (() => {
  const json = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [] }] }).padEnd(48, ' '));
  const len = (json.length + 3) & ~3;
  const out = new Uint8Array(20 + len).fill(0x20);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x46546c67, true);
  v.setUint32(4, 2, true);
  v.setUint32(8, out.length, true);
  v.setUint32(12, len, true);
  v.setUint32(16, 0x4e4f534a, true);
  out.set(json, 20);
  return out;
})();

function sendGlb(res: ServerResponse, made: Made): void {
  const glb = made.glb ?? EMPTY_GLB; // 빈 칸: 빈 응답은 Cesium 이 파싱 오류를 낸다 → 내용 없는 glTF
  res.writeHead(200, { ...CORS, 'Content-Type': 'model/gltf-binary', 'Cache-Control': made.keep ? 'max-age=86400' : 'no-store' });
  res.end(Buffer.from(glb.buffer, glb.byteOffset, glb.byteLength));
}

/** /twin/ 요청이면 처리하고 true */
export function handleTwin(req: IncomingMessage, res: ServerResponse): boolean {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (!url.pathname.startsWith('/twin/')) return false;
  const path = url.pathname.slice('/twin/'.length);
  void (async () => {
    try {
      if (path === 'height') {
        const [lon, lat] = pointOf(url);
        return sendJson(res, { lonDeg: lon, latDeg: lat, groundM: await heightAt(lon, lat) });
      }
      const hs = /^hillshade\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(path);
      if (hs) {
        const [z, x, y] = hs.slice(1).map(Number);
        const file = join(DATA_DIR, 'cache', 'hillshade2', `${z}_${x}_${y}.png`);
        let png: Uint8Array | null = await readFile(file).catch(() => null);
        if (!png) {
          png = await hillshadeTile(z, x, y);
          if (png) saveLater(file, png);
        }
        if (!png || !png.length) {
          res.writeHead(404, CORS).end();
          return;
        }
        res.writeHead(200, { ...CORS, 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=2592000, immutable' });
        res.end(Buffer.from(png.buffer, png.byteOffset, png.byteLength));
        return;
      }
      if (path === 'lanes') {
        // 실측 차로(폭·차로 번호)·보도·자전거도로·횡단보도: 어디에 무엇이 다니는지의 바탕 자료
        const a = areaOf(url);
        const r = Math.min(a.radiusM, 1500);
        const dLat = r / 111_320;
        const dLon = dLat / Math.cos((a.latDeg * Math.PI) / 180);
        const box = [a.lonDeg - dLon, a.latDeg - dLat, a.lonDeg + dLon, a.latDeg + dLat] as const;
        wantHdmap(...box);
        await hdReady(...box);
        const hd = hdRoadsIn(...box);
        const flat = (pts: number[][]): number[] => pts.flatMap((q) => [Number(q[0].toFixed(7)), Number(q[1].toFixed(7))]);
        return sendJson(res, {
          source: '국토지리정보원 정밀도로지도 (사내 지형 서버 hd-road-vector)',
          lanes: hd.lanes.map((l) => ({ id: l.id, laneNo: l.laneNo, junction: l.linkType === 1, roadType: l.roadType, lengthM: l.lengthM, widthM: l.widthM, widthCheck: l.widthCheck, carriagewayM: l.carriagewayM, lanes: l.lanes, left: l.leftId, right: l.rightId, use: l.bus ? 'bus' : 'vehicle', line: flat(l.path) })),
          curbs: hd.barriers.map((c) => ({ type: c.type, central: c.central, line: flat(c.path) })),
          walks: hd.walks.map((w) => ({ use: w.subType === 4 ? 'bicycle' : 'pedestrian', ring: flat(w.rings[0] ?? []) })),
          crossings: hdMarksIn(...box).areas.filter((m) => m.kind === 5321 || m.kind === 534).map((m) => ({ use: m.kind === 534 ? 'bicycle' : 'pedestrian', ring: flat(m.rings[0] ?? []) })),
        });
      }
      if (path === 'road-path') {
        const [lon, lat] = pointOf(url);
        const len = Math.min(20_000, Math.max(50, Number(url.searchParams.get('len')) || 600));
        return sendJson(res, (await roadPath(lon, lat, len)) ?? { name: '', widthM: 0, lengthM: 0, line: [] });
      }
      if (path === 'road-widths') {
        const a = areaOf(url);
        return sendJson(res, { source: '사내 road_line (수치지형도 도로중심선의 도로폭·차로수)', widths: await roadWidths(a.lonDeg, a.latDeg) });
      }
      if (path === 'where') {
        return sendJson(res, { at: await dongAt(...pointOf(url)) });
      }
      if (path === 'names') {
        const a = areaOf(url);
        // 지도가 처음 열리면 이름을 물어 온다: 그 자리가 운용 구역이다 → 바닥 그림을 뒤에서 미리 만들어 둔다
        warmPaint(a.lonDeg, a.latDeg);
        return sendJson(res, await mapNames(a.lonDeg, a.latDeg, a.radiusM));
      }
      // 웹 지도 바닥: 항공사진 대신 재질 + 실측 도로 표시 (트윈 바닥과 같은 그림). 줌 15 미만은 투명 (아래 항공사진이 보인다)
      if (path === 'search') {
        try { return sendJson(res, { places: await searchPlaces(url.searchParams.get('q') ?? '') }); }
        catch (err) { console.warn('[twin] 지역 검색 실패:', err instanceof Error ? err.message : 'unknown'); return sendJson(res, { places: [], error: err instanceof Error && err.message === SEARCH_DOWN ? SEARCH_DOWN : '지역 검색 서비스에 연결하지 못함' }); }
      }
      if (path === 'hdmap-status') return sendJson(res, hdmapAutoStatus());
      // 미리 그리는 프로세스가 묻는다: 이 자리의 실측 차선을 다 받았는가 (안 받았으면 받기 시작한다)
      const hw = /^hdmap-want\/([\d.]+)\/([\d.]+)\/([\d.]+)\/([\d.]+)$/.exec(path);
      if (hw) {
        const [w, s, e, n] = hw.slice(1).map(Number);
        const settled = hdmapSettled(w, s, e, n);
        if (!settled) wantHdmap(w, s, e, n);
        return sendJson(res, { settled });
      }
      if (path === 'bake-status') { void readFile(BAKE_STATUS, 'utf8').then((t) => sendJson(res, JSON.parse(t)), () => sendJson(res, { running: false })); return true; }
      if (IS_BAKE) {
        const now = /^bake\/now\/(\d+)\/(\d+)\/(\d+)$/.exec(path);
        if (now) { bakeUrgent(Number(now[1]), Number(now[2]), Number(now[3])); return sendJson(res, { ok: true }); }
        const ar = /^bake\/area\/([\d.]+)\/([\d.]+)$/.exec(path);
        if (ar) { bakeAround(Number(ar[1]), Number(ar[2])); return sendJson(res, { ok: true }); }
      }
      // 화면이 잰 그리기 수치 (운용자 브라우저에서 실제로 얼마나 빠른지). 이 PC 의 파일에만 남긴다
      if (path === 'perf') {
        const d = (url.searchParams.get('d') ?? '').slice(0, 1200);
        try { JSON.parse(d); await appendFile(join(DATA_DIR, 'perf.log'), d + '\n'); } catch { /* 깨진 줄은 버린다 */ }
        return sendJson(res, { ok: true });
      }
      if (path === 'airspace') return sendJson(res, await nationalAirspace(...pointOf(url)));
      if (path === 'weather') return sendJson(res, { weather: await weatherAt(...pointOf(url)) });
      if (path === 'obstacles') return sendJson(res, await obstaclesNear(...pointOf(url), Math.min(20_000, Math.max(200, Number(url.searchParams.get('r')) || 6000))));
      // 임상도: 나무 높이(점 여러 개) · 둘레 숲 이름표 · 계절 색 타일
      if (path === 'forest-height') {
        const pts = (url.searchParams.get('pts') ?? '').split(';').map((t) => t.split(',').map(Number) as [number, number]).filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1])).slice(0, 400);
        return sendJson(res, { heights: await forestHeights(pts) });
      }
      // 지형 높이 원본 (Terrarium PNG): 디스크에 받아 둔 사본에서 바로 준다. 화면이 사내 서버에 한 장씩 묻느라 기다리지 않게
      const dm = /^dem\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(path);
      if (dm) {
        const png = await demBytes(Number(dm[1]), Number(dm[2]), Number(dm[3])); // 못 받으면 던진다 (없는 것과 섞지 않는다)
        // 자료가 없는 자리는 204. (404 는 "이 서버에 이 길이 없다"로 남겨 둔다: 화면이 그때는 사내 서버에 직접 묻는다)
        if (!png) { res.writeHead(204, { ...CORS, 'Cache-Control': 'public, max-age=86400' }).end(); return; }
        res.writeHead(200, { ...CORS, 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=2592000, immutable' }).end(Buffer.from(png.buffer, png.byteOffset, png.byteLength));
        return;
      }
      if (path === 'forest-stands') return sendJson(res, await forestLabels(...pointOf(url), Number(url.searchParams.get('r'))));
      const ft = /^forest\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(path);
      if (ft) {
        const [z, x, y] = ft.slice(1).map(Number);
        const m = Math.round(Number(url.searchParams.get('m')));
        // 한 번 그린 장은 디스크에 둔다 (자료는 30일에 한 번 바뀐다)
        const png = await forestTile(z, x, y, m); // 못 받으면 던진다: 빈 장을 주면 화면이 한 달 동안 '숲 없음'으로 기억한다
        res.writeHead(200, { ...CORS, 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=2592000, immutable' }).end(Buffer.from(png.buffer, png.byteOffset, png.byteLength));
        return;
      }
      const pt = /^paint\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(path);
      if (pt) {
        const [z, x, y] = pt.slice(1).map(Number);
        const head = { ...CORS, 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=2592000, immutable' };
        if (z < 13 || z > 19) {
          res.writeHead(200, head).end(Buffer.from(encodePng(new Uint8Array(4), 1, 1)));
          return;
        }
        // 이 자리의 실측 차선을 아직 받는 중이면: 그림을 오래 두지 않는다 (받고 나면 차선이 들어간 그림으로 바뀌어야 한다)
        const tb = tileBounds(z, x, y);
        const settled = hdmapSettled(tb.west, tb.south, tb.east, tb.north);
        const noStore = { ...head, 'Cache-Control': 'no-store' };
        if (!settled) { head['Cache-Control'] = 'no-store'; wantHdmap(tb.west, tb.south, tb.east, tb.north); }
        const paint = await paintFor(z, x, y);
        if (!paint) {
          res.writeHead(404, CORS).end();
          return;
        }
        res.writeHead(200, paint.keep ? head : noStore).end(paint.png ?? Buffer.from(encodePng(new Uint8Array(4), 1, 1)));
        return;
      }
      // 실사 건물의 윗면 높이표 (임무·이동 점검이 쓴다)
      const rf = /^roofs\/(\d+)\/(\d+)\.bin$/.exec(path);
      if (rf) {
        const body = await roofTile(Number(rf[1]), Number(rf[2]));
        if (!body) { res.writeHead(503, { ...CORS, 'Cache-Control': 'no-store' }).end(); return; }
        res.writeHead(200, { ...CORS, 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'gzip', 'Cache-Control': 'public, max-age=604800' }).end(body);
        return;
      }
      // 웹 지도 바닥: 사진·바닥 그림·계절 숲 색을 한 장으로 합친 것
      const mt = /^map\/(\d+)\/(\d+)\/(\d+)\.jpg$/.exec(path);
      if (mt) {
        const [z, x, y] = mt.slice(1).map(Number);
        const month = Math.round(Number(url.searchParams.get('m')));
        if (z < 6 || z > 18 || !(month >= 1 && month <= 12)) { res.writeHead(404, CORS).end(); return; }
        let settled = true;
        if (z >= 13) {
          const tb = tileBounds(z, x, y);
          settled = hdmapSettled(tb.west, tb.south, tb.east, tb.north);
          if (!settled) wantHdmap(tb.west, tb.south, tb.east, tb.north);
        }
        // 보는 자리를 따라가며 그 둘레(가는 쪽 앞)를 미리 만들어 둔다: 지도는 이어서 움직이므로 다음에 볼 곳은 지금 보는 곳 옆이다
        if (z >= 13) followView(z, x, y);
        // 아직 다 갖추지 못한 장(사진을 못 받았거나 바닥 그림이 덜 됨)은 저장하지 않는데, 그러면 볼 때마다 0.15~0.2초씩 새로 합쳤다.
        // 화면 한 번에 300장이면 10초 넘게 흐렸다 → 잠깐(40초) 기억해 두고 그대로 준다. 그사이 미리 그리기가 제대로 된 것을 만든다
        const loose = looseTiles.get(`${z}/${x}/${y}/${month}`);
        if (loose && Date.now() - loose.at < 40_000) {
          res.writeHead(200, { ...CORS, 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=20' });
          res.end(loose.body);
          return;
        }
        const made = await mapTile(z, x, y, month, join(PAINT_DIR, `${z}_${x}_${y}.png`), async () => (await paintFor(z, x, y)) ?? { png: null, keep: false }, !BAKE_PORT || IS_BAKE);
        if (!(made.keep && settled)) {
          looseTiles.set(`${z}/${x}/${y}/${month}`, { body: made.body, at: Date.now() });
          if (looseTiles.size > 1500) looseTiles.delete(looseTiles.keys().next().value as string);
        } else looseTiles.delete(`${z}/${x}/${y}/${month}`);
        // 다 갖추지 못한 장(바닥 그림이나 숲 색이 아직 없음)은 미리 그리기 프로세스에 먼저 만들어 달라고 한다
        if (!made.keep && BAKE_PORT && !IS_BAKE && z >= 12) askBake(`now/${z}/${x}/${y}`);
        res.writeHead(200, { ...CORS, 'Content-Type': 'image/jpeg', 'Cache-Control': made.keep && settled ? 'public, max-age=2592000, immutable' : 'public, max-age=20' });
        res.end(made.body);
        return;
      }
      const g = /^ground\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(path);
      if (g) {
        const [z, x, y] = g.slice(1).map(Number);
        const tile = await aerialTile(z, x, y);
        if (!tile) {
          res.writeHead(404, CORS).end();
          return;
        }
        res.writeHead(200, { ...CORS, 'Content-Type': tile.type, 'Cache-Control': 'public, max-age=2592000, immutable' });
        res.end(Buffer.from(tile.body.buffer, tile.body.byteOffset, tile.body.byteLength));
        return;
      }
      // vworld3d-2/ 는 같은 자료의 다른 이름: 예전에 빈 응답을 하루 동안 기억해 둔 화면(Unity 의 요청 캐시)이 새로 받게 한다
      // 운용 구역 건물 목록을 미리 합친 것 (없으면 404 → 화면은 원본 목록으로 뜨고, 그사이 뒤에서 만든다)
      // 자리는 주소의 길에 적는다 (?lon= 으로 적으면 화면이 그 꼬리를 건물 조각 주소마다 붙여, 저장해 둔 조각을 두고 새로 받는다)
      const area = /^vworld3d\/area\/([\d.]+)_([\d.]+)\/(area(?:-[a-z0-9]+)?\.json|area-rev)$/.exec(path);
      if (area) {
        const [lon, lat] = pointOf(new URL(`http://localhost/?lon=${area[1]}&lat=${area[2]}`));
        const pack = await areaTileset(lon, lat);
        if (area[3] === 'area-rev') return sendJson(res, { rev: pack?.rev ?? null });
        if (!pack) { res.writeHead(404, { ...CORS, 'Cache-Control': 'no-store' }).end(); return; }
        const tag = `"${pack.rev}"`;
        const h = { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', ETag: tag };
        if (req.headers['if-none-match'] === tag) res.writeHead(304, h).end();
        else res.writeHead(200, h).end(pack.main);
        return;
      }
      const sub = /^vworld3d\/area-sub\/([\d._-]+)\/([A-Za-z0-9_]+)\.json$/.exec(path);
      if (sub) {
        const text = await areaSub(sub[1], sub[2]);
        if (!text) { res.writeHead(404, CORS).end(); return; }
        res.writeHead(200, { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=2592000, immutable' }).end(text);
        return;
      }
      const vw = /^vworld3d(?:-2)?\//.exec(path);
      if (vw) {
        const rest = path.slice(vw[0].length);
        if (!/^[A-Za-z0-9_\-./$]+$/.test(rest) || rest.includes('..')) {
          res.writeHead(400, CORS).end();
          return;
        }
        // 한 번 받은 건물 타일은 디스크에 둔다: 다시 켤 때마다 수천 개를 새로 내려받지 않게 (가장 큰 로딩 시간)
        const head = { ...CORS, 'Content-Type': rest.endsWith('.json') ? 'application/json' : 'application/octet-stream', 'Cache-Control': 'public, max-age=2592000, immutable' };
        const file = join(DATA_DIR, 'cache', 'vworld3d', rest.replace(/[^A-Za-z0-9.]+/g, '_'));
        // 파일을 다 읽은 뒤에 응답을 시작한다 (머리줄을 먼저 보내면, 파일이 없을 때 빈 200 응답이 나가 건물이 통째로 빠진다)
        const cached = await readFile(file).catch(() => null);
        if (cached && cached.length) {
          res.writeHead(200, head).end(cached);
          return;
        }
        const r = await cdnFetch(`https://cdn.vworld.kr/TDServer/services/map4/${rest}`);
        let body = new Uint8Array(await r.arrayBuffer());
        if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) body = body.subarray(3);
        const out = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
        if (r.ok && out.length) saveLater(file, out);
        // 실패했거나 빈 응답은 기억하지 않게 한다
        res.writeHead(r.status, r.ok && out.length ? head : { ...head, 'Cache-Control': 'no-store' });
        res.end(out);
        return;
      }
      const pc = /^pointcloud\/([a-z0-9_-]+)\/(tileset\.json|tiles\/[A-Za-z0-9_-]+\.glb)$/.exec(path);
      if (pc) {
        const file = normalize(join(DATA_DIR, 'tiles', pc[1], pc[2]));
        try {
          const body = await readFile(file);
          res.writeHead(200, { ...CORS, 'Content-Type': pc[2].endsWith('.json') ? 'application/json' : 'model/gltf-binary', 'Cache-Control': 'no-cache' });
          res.end(body);
        } catch {
          res.writeHead(404, CORS).end();
        }
        return;
      }
      if (path === 'terrain/tileset.json') return sendJson(res, terrainTileset(areaOf(url), undefined, url.searchParams.get('style') === 'aerial' ? 'aerial' : 'material'));
      if (path === 'buildings/tileset.json') return sendJson(res, buildingsTileset(areaOf(url)));
      const fill = /^buildings\/at\/([\d.]+)_([\d.]+)\/tileset\.json$/.exec(path); // 웹 지도용 (위와 같은 까닭으로 자리를 길에 적는다)
      if (fill) return sendJson(res, buildingsTileset(areaOf(new URL(`http://localhost/?lon=${fill[1]}&lat=${fill[2]}`))));
      let m = /^terrain\/(\d+)\/(\d+)\/(\d+)\.glb$/.exec(path);
      if (m) {
        const [z, x, y] = m.slice(1).map(Number);
        const q = url.searchParams.get('style');
        const style = q === 'aerial' || q === 'far' ? q : 'material';
        return sendGlb(res, await cached(`${style === 'aerial' ? 'ta' : style === 'far' ? 'tf' : 't'}/${z}/${x}/${y}`, async () => {
          const tb = tileBounds(z, x, y);
          const epoch = paintEpoch();
          const settled = style !== 'material' || hdmapSettled(tb.west, tb.south, tb.east, tb.north);
          const t = await terrainTileGlb(z, x, y, style);
          return { glb: t.glb, keep: t.complete && settled && epoch === paintEpoch() };
        }));
      }
      m = /^buildings\/(-?\d+)\/(-?\d+)\.glb$/.exec(path);
      if (m) {
        const [cx, cy] = m.slice(1).map(Number);
        return sendGlb(res, await cached(`b4/${cx}/${cy}`, async () => ({ glb: (await buildingCellGlb(cx, cy, BUILDINGS_URL))?.glb ?? null, keep: true })));
      }
      res.writeHead(404, CORS).end();
    } catch (err) {
      if (err instanceof BadRequest) { res.writeHead(400, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' }).end(err.message); return; }
      console.warn('[twin] 요청 처리 실패:', url.pathname, err instanceof Error ? err.message : err);
      if (!res.headersSent) res.writeHead(503, { ...CORS, 'Cache-Control': 'no-store', 'Retry-After': '10' });
      res.end();
    }
  })();
  return true;
}

// ---------------------------------------------------------------- 바닥 그림 (웹 지도)

interface Paint { png: Uint8Array; keep: boolean }
const painting = new Map<string, Promise<Paint | null>>();
/** 화면에 줄 바닥 그림. 만드는 데 오래 걸리는 것은 기다리지 않는다: png 가 null 이면 아직 없음 (뒤에서 만든다) */
async function paintFor(z: number, x: number, y: number): Promise<{ png: Uint8Array | null; keep: boolean } | null> {
  const key = `${z}_${x}_${y}`;
  const file = join(PAINT_DIR, `${key}.png`);
  // 미리 그리는 프로세스가 있으면 여기서는 절대 그리지 않는다: 있는 것만 바로 주고, 없는 장은 그쪽에 먼저 그려 달라고 한다
  if (BAKE_PORT && !IS_BAKE) {
    const ready = await readFile(file).catch(() => null);
    if (ready) return { png: ready, keep: true };
    askBake(`now/${z}/${x}/${y}`);
    return { png: await oldPaint(z, x, y), keep: false };
  }
  // 넓은 장(줌 13·14)은 만드는 데 오래 걸린다 (줌 15 칸 16~64개의 자료). 화면을 그동안 세워 두지 않는다:
  // 만들어 둔 것이 있으면 그것을, 없으면 없다고 바로 답하고 뒤에서 한 장씩 만들어 둔다 (다음에 열 때 나온다)
  if (z < 15) {
    const ready = await readFile(file).catch(() => null);
    if (ready) return { png: ready, keep: true };
    const old = await oldPaint(z, x, y);
    wideQueue = wideQueue.then(() => paintTile(z, x, y, true)).then(() => undefined, () => undefined);
    return { png: old, keep: false };
  }
  // 지난 규칙으로 그려 둔 것이 있으면 그것을 먼저 보여 주고, 새 그림은 뒤에서 만든다 (규칙이 조금 바뀌었다고 화면을 기다리게 하지 않는다)
  if (!painting.has(key) && !(await stat(file).catch(() => null))) {
    const old = await oldPaint(z, x, y);
    if (old) { repaint(z, x, y); return { png: old, keep: false }; }
  }
  return paintTile(z, x, y);
}
/** 지난 규칙(paint13)으로 그려 둔 그림. 새 그림이 만들어질 때까지 대신 보여 준다 */
async function oldPaint(z: number, x: number, y: number): Promise<Buffer | null> {
  // 철도가 지나는 장은 지난 그림을 쓰지 않는다: 선로 대신 부지 경계선(보라색)이 그려져 있다
  const n = 2 ** z;
  const lat = (ty: number): number => (Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))) * 180) / Math.PI;
  if ((await railsIn((x / n) * 360 - 180, lat(y + 1), ((x + 1) / n) * 360 - 180, lat(y)).catch(() => [])).length) return null;
  return readFile(join(DATA_DIR, 'cache', 'paint13', `${z}_${x}_${y}.png`)).catch(() => null);
}
/** 새 규칙으로 다시 그릴 것들: 뒤에서 한 장씩 */
const repainting = new Set<string>();
function repaint(z: number, x: number, y: number): void {
  const key = `${z}_${x}_${y}`;
  if (repainting.has(key)) return;
  repainting.add(key);
  wideQueue = wideQueue.then(() => paintTile(z, x, y, true)).then(() => undefined, () => undefined).finally(() => repainting.delete(key));
}
/** 넓은 장(줌 13·14)을 뒤에서 한 장씩 만드는 줄 */
let wideQueue: Promise<void> = Promise.resolve();

// ---------------------------------------------------------------- 미리 그리기 (따로 도는 프로세스)
// 지도를 볼 때 그리면 처음 보는 자리마다 몇 초씩 늦는다. 그리는 일은 이 프로세스가 미리 해 두고, 화면에는 만들어 둔 것만 준다.
const BAKE_PORT = Number(process.env.TWIN_BAKE_PORT) || 0;
const IS_BAKE = process.env.TWIN_ROLE === 'bake';
/** 미리 그리기: 메모리를 이만큼 쓰고 있으면 한 장씩만 그린다 (한도는 server/main.ts 의 --max-old-space-size) */
const BAKE_HEAP_SOFT = 850 * 1024 * 1024;
const BAKE_STATUS = join(DATA_DIR, 'cache', 'bake-status.json');
const BAKE_LIST = join(DATA_DIR, 'bake.json');
function askBake(what: string): void {
  void fetch(`http://127.0.0.1:${BAKE_PORT}/twin/bake/${what}`, { signal: AbortSignal.timeout(3000) }).catch(() => undefined);
}
type BakeTile = [number, number, number];
interface BakeRegion { name: string; lon: number; lat: number; radiusKm: number; maxZoom?: number }
const bakeNow: BakeTile[] = [];
const bakeNowSet = new Set<string>();
const bakeAreas: BakeTile[][] = [];
const bakeAreaSeen = new Set<string>();
function bakeUrgent(z: number, x: number, y: number): void {
  const k = `${z}_${x}_${y}`;
  if (!(z >= 12 && z <= 18) || bakeNowSet.has(k) || bakeNow.length > 4000) return;
  bakeNowSet.add(k);
  bakeNow.push([z, x, y]);
}
/** 한 자리 둘레의 장들: 고운 단계는 가까이만, 가운데에서 가까운 것부터 */
function tilesAround(lon: number, lat: number, rings: ReadonlyArray<readonly [number, number]>): BakeTile[] {
  const todo: Array<[number, number, number, number]> = [];
  rings.forEach(([z, radiusM], order) => {
    const n = 2 ** z;
    const tx = (lo: number): number => ((lo + 180) / 360) * n;
    const ty = (la: number): number => ((1 - Math.log(Math.tan((la * Math.PI) / 180) + 1 / Math.cos((la * Math.PI) / 180)) / Math.PI) / 2) * n;
    const dLat = radiusM / 110_540, dLon = radiusM / (111_320 * Math.cos((lat * Math.PI) / 180));
    const cx = tx(lon), cy = ty(lat);
    for (let x = Math.floor(tx(lon - dLon)); x <= Math.floor(tx(lon + dLon)); x += 1) for (let y = Math.floor(ty(lat + dLat)); y <= Math.floor(ty(lat - dLat)); y += 1) todo.push([z, x, y, order * 1e7 + Math.hypot(x + 0.5 - cx, y + 0.5 - cy)]);
  });
  todo.sort((a, b) => a[3] - b[3]);
  return todo.map(([z, x, y]) => [z, x, y]);
}
function bakeAround(lon: number, lat: number): void {
  const cell = `${Math.round(lon * 50)}_${Math.round(lat * 50)}`;
  if (!(lon > 124 && lon < 132 && lat > 33 && lat < 39) || bakeAreaSeen.has(cell)) return;
  bakeAreaSeen.add(cell);
  // 방금 본 자리가 먼저다 (운용자는 이미 다른 데로 가 있다). 밀린 자리는 버린다: 다시 보면 다시 청한다
  bakeAreas.unshift(Object.assign(tilesAround(lon, lat, [[15, 4000], [16, 3000], [17, 2200], [18, 1200], [14, 5000], [13, 6000], [12, 20_000], [11, 40_000], [10, 80_000]]), { cell }));
  while (bakeAreas.length > 24) { const gone = bakeAreas.pop() as BakeTile[] & { cell?: string }; if (gone.cell) bakeAreaSeen.delete(gone.cell); }
}
const bakeSettled = new Set<string>();
/** 실측 차선을 아직 받는 중이라 미뤄 둔 장: 처음 미룬 때 */
const bakeHeld = new Map<string, number>();
/**
 * 이 장 자리의 실측 차선을 0번 프로세스가 다 받았는가 (받기 전에 그리면 차선 없는 그림이 남는다).
 * 기다리지 않는다: 예전에는 줄 여섯이 저마다 90초씩 서 있어 처음 가는 곳에서 1분에 몇 장밖에 못 만들었다.
 * 아직이면 미뤄 두고 다른 장을 만든다. 90초가 지나도 아직이면 그냥 그린다
 */
async function bakeHdmapReady(z: number, x: number, y: number): Promise<boolean> {
  const port = Number(process.env.TWIN_MAIN_PORT) || 0;
  if (!port) return true;
  const k = 2 ** Math.max(0, z - 15);
  const cz = Math.min(z, 15), cx = Math.floor(x / k), cy = Math.floor(y / k);
  const key = `${cz}_${cx}_${cy}`;
  if (bakeSettled.has(key)) return true;
  const b = tileBounds(cz, cx, cy);
  let ok = b.east - b.west > 0.09 || b.north - b.south > 0.09;
  if (!ok) {
    const r = await fetch(`http://127.0.0.1:${port}/twin/hdmap-want/${b.west}/${b.south}/${b.east}/${b.north}`, { signal: AbortSignal.timeout(5000) }).then((v) => v.json() as Promise<{ settled: boolean }>, () => null);
    ok = !r || r.settled;
  }
  const tile = `${z}_${x}_${y}`;
  if (!ok) {
    const since = bakeHeld.get(tile) ?? Date.now();
    bakeHeld.set(tile, since);
    if (Date.now() - since < 90_000 && bakeHeld.size < 20_000) return false;
  }
  bakeHeld.delete(tile);
  if (ok) { bakeSettled.add(key); if (bakeSettled.size > 50_000) bakeSettled.clear(); }
  return true;
}
if (IS_BAKE) {
  // 미리 그리기는 남는 힘으로만 한다: 운용자가 지도를 보는 동안 CPU 를 빼앗지 않게 우선순위를 가장 낮춘다
  try { setPriority(constants.priority.PRIORITY_LOW); } catch { /* 못 낮춰도 일은 한다 */ }
  setTimeout(() => { void bakeLoop(); }, 1500);
  if (process.env.TWIN_NATION !== '0') setTimeout(() => { void nationPhotos().catch((err: unknown) => console.warn('[nation] 멈춤:', err instanceof Error ? err.message : err)); }, 20_000);
}
/**
 * 전국 항공사진을 미리 받아 둔다 (브이월드 → 디스크). 볼 때 받으면 처음 가는 곳마다 느리고, 바깥과 끊긴 망에서는 아예 못 쓴다.
 * 땅이 있는 곳만: 사내 지형 자료에 줌 10 장이 있는 자리를 땅으로 본다. 넓은 단계부터 차례로 (기본 줌 17 까지. 가장 자세한 18 은 운용 구역만 따로 굽는다).
 * 끝낸 묶음(줌 10 한 장의 아래 전체)은 적어 두어, 다시 켜면 이어서 한다. 브이월드가 답하지 않으면 기다린다.
 */
async function nationPhotos(): Promise<void> {
  const maxZ = Math.min(18, Math.max(10, Number(process.env.TWIN_NATION_MAXZ) || 17));
  const doneFile = join(DATA_DIR, 'cache', 'nation_done.json');
  const statusFile = join(DATA_DIR, 'cache', 'nation_status.json');
  const done = new Set<string>(await readFile(doneFile, 'utf8').then((t) => JSON.parse(t) as string[], () => []));
  const lon2x = (lon: number, z: number): number => Math.floor(((lon + 180) / 360) * 2 ** z);
  const lat2y = (lat: number, z: number): number => { const r = (lat * Math.PI) / 180; return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z); };
  // 땅: 사내 지형 자료의 높이가 0.5 m 를 넘는 곳 (지형 자료는 바다에도 있어서 '있는지'만으로는 가를 수 없다: 그대로면 바다까지 3.6배를 받는다)
  const land: Array<[number, number]> = [];
  const dems = new Map<string, { size: number; heights: Float32Array }>();
  /** 줌 z 의 장 (x, y) 에 땅이 걸쳐 있는가 (z > 10). 줌 10 지형 장에서 그 자리의 가장 높은 값을 본다 (둘레 1칸 여유) */
  const isLand = (bx: number, by: number, z: number, x: number, y: number): boolean => {
    const d = dems.get(`${bx}/${by}`);
    if (!d) return true;
    const k = 2 ** (z - 10);
    const px = d.size / k;
    const x0 = Math.max(0, Math.floor((x - bx * k) * px) - 1), x1 = Math.min(d.size - 1, Math.ceil((x - bx * k + 1) * px));
    const y0 = Math.max(0, Math.floor((y - by * k) * px) - 1), y1 = Math.min(d.size - 1, Math.ceil((y - by * k + 1) * px));
    for (let j = y0; j <= y1; j += 1) for (let i = x0; i <= x1; i += 1) if (d.heights[j * d.size + i] > 0.5) return true;
    return false;
  };
  for (let x = lon2x(124.5, 10); x <= lon2x(131.95, 10); x += 1) {
    for (let y = lat2y(38.7, 10); y <= lat2y(33.0, 10); y += 1) {
      const d = await demTileStrict(10, x, y).catch(() => null);
      if (!d) continue;
      let top = 0;
      for (let i = 0; i < d.heights.length; i += 1) if (d.heights[i] > top) top = d.heights[i];
      if (top <= 0.5) continue; // 온통 바다
      dems.set(`${x}/${y}`, { size: d.size, heights: d.heights });
      land.push([x, y]);
    }
  }
  console.info(`[nation] 전국 사진 미리 받기: 땅이 있는 줌 10 장 ${land.length}개, 줌 ${maxZ} 까지`);
  const st = { running: true, zoom: 0, block: 0, blocks: land.length, got: 0, had: 0, failed: 0, startedAt: new Date().toISOString(), updatedAt: '' };
  const report = (): void => { st.updatedAt = new Date().toISOString(); saveLater(statusFile, JSON.stringify(st)); };
  const LANES = 6;
  for (let z = 7; z <= maxZ; z += 1) {
    st.zoom = z; st.block = 0;
    const seen = new Set<string>();
    for (const [bx, by] of land) {
      st.block += 1;
      const key = `${z}:${bx}:${by}`;
      if (done.has(key)) continue;
      const list: Array<[number, number]> = [];
      if (z <= 10) {
        const k = 2 ** (10 - z);
        const id = `${Math.floor(bx / k)}/${Math.floor(by / k)}`;
        if (!seen.has(id)) { seen.add(id); list.push([Math.floor(bx / k), Math.floor(by / k)]); }
      } else {
        const k = 2 ** (z - 10);
        for (let x = bx * k; x < (bx + 1) * k; x += 1) for (let y = by * k; y < (by + 1) * k; y += 1) if (isLand(bx, by, z, x, y)) list.push([x, y]);
      }
      let next = 0;
      let missed = 0;
      await Promise.all(Array.from({ length: LANES }, async () => {
        while (next < list.length) {
          const [x, y] = list[next];
          next += 1;
          if (await aerialHas(z, x, y)) { st.had += 1; continue; }
          while (aerialDown()) await new Promise((res) => setTimeout(res, 30_000)); // 브이월드가 답하지 않는 동안은 기다린다
          const got = await aerialTile(z, x, y).catch(() => null);
          if (got) st.got += 1; else { st.failed += 1; missed += 1; }
          if ((st.got + st.failed) % 2000 === 0) { report(); console.info(`[nation] 줌 ${z} · 묶음 ${st.block}/${st.blocks} · 새로 ${st.got}장 · 있던 것 ${st.had}장 · 못 받음 ${st.failed}장`); }
        }
      }));
      // 못 받은 것이 조금이면(바다 쪽 빈 장) 끝난 것으로 적는다. 많으면 다음에 다시 한다
      if (missed <= list.length * 0.5) { done.add(key); saveLater(doneFile, JSON.stringify([...done])); }
    }
    report();
    console.info(`[nation] 줌 ${z} 끝 · 새로 ${st.got}장 · 못 받음 ${st.failed}장`);
  }
  st.running = false;
  report();
}

async function bakeLoop(): Promise<void> {
  const month = (): number => new Date().getMonth() + 1;
  const has = async (z: number, x: number, y: number, m = month()): Promise<boolean> => {
    const [a, b] = await Promise.all([stat(join(PAINT_DIR, `${z}_${x}_${y}.png`)).catch(() => null), stat(join(DATA_DIR, 'cache', 'mapTile2', `${z}_${x}_${y}_${m}.jpg`)).catch(() => null)]);
    if (z < 13) return !!b; // 넓은 장에는 바닥 그림이 없다 (사진 + 숲 색)
    return !!a && !!b && a.mtimeMs <= b.mtimeMs;
  };
  const status = { running: true, region: '', done: 0, total: 0, made: 0, perTileMs: 0, startedAt: new Date().toISOString(), updatedAt: '' };
  let spentMs = 0;
  const bakeStart = Date.now();
  /** 한 장은 거의 기다리는 시간(항공사진 받기·실측 차선 받기)이라 여러 장을 함께 만든다 */
  const BAKE_LANES = 6;
  /** 지금 그리고 있는 장 수 */
  let drawing = 0;
  const one = async (z: number, x: number, y: number, m = month()): Promise<boolean> => {
    if (await has(z, x, y, m)) return false;
    // 메모리가 차면 줄을 줄인다: 도심(실측 차선이 많은 곳)에서 여섯 장을 함께 그리다 메모리가 넘쳐 30초마다 죽고 다시 뜨기를 되풀이했다.
    // 한 장은 늘 그리게 둔다 (모두 기다리면 아무도 메모리를 비우지 못한다)
    while (drawing > 0 && process.memoryUsage().heapUsed > BAKE_HEAP_SOFT) await new Promise((res) => setTimeout(res, 300));
    drawing += 1;
    try { return await draw(z, x, y, m); } finally { drawing -= 1; }
  };
  const draw = async (z: number, x: number, y: number, m: number): Promise<boolean> => {
    const t0 = Date.now();
    if (z < 13) {
      await mapTile(z, x, y, m, '', async () => ({ png: null, keep: true })).catch(() => null);
      status.made += 1;
      return true;
    }
    // 바닥 그림이 이미 있으면 합치기만 한다 (숲 색이 바뀌어 다시 합칠 때: 실측 차선을 기다리거나 다시 그릴 일이 없다)
    const ready = await readFile(join(PAINT_DIR, `${z}_${x}_${y}.png`)).catch(() => null);
    if (ready) {
      await mapTile(z, x, y, m, join(PAINT_DIR, `${z}_${x}_${y}.png`), async () => ({ png: ready, keep: true })).catch(() => null);
      status.made += 1;
      status.perTileMs = Math.round((Date.now() - bakeStart) / status.made);
      if (status.made % 25 === 0) report();
      return true;
    }
    // 다음 달 것은 이미 그린 자리만 합쳐 둔다 (그리는 일은 이번 달 차례에 한다)
    if (m !== month()) return false;
    if (!(await bakeHdmapReady(z, x, y))) return false;
    const t1 = Date.now();
    const paint = await paintTile(z, x, y, true).catch(() => null);
    if (paint) await mapTile(z, x, y, m, join(PAINT_DIR, `${z}_${x}_${y}.png`), async () => paint).catch(() => null);
    status.made += 1;
    if (status.made % 25 === 0) report();
    void t0; void t1; void spentMs;
    status.perTileMs = Math.round((Date.now() - bakeStart) / status.made);
    return true;
  };
  const report = (): void => { status.updatedAt = new Date().toISOString(); saveLater(BAKE_STATUS, JSON.stringify(status)); };
  /** 급한 것(화면이 방금 찾은 장, 화면이 가 있는 자리)을 먼저 */
  const urgent = async (): Promise<void> => {
    const pull = (): BakeTile | null => {
      for (;;) {
        const t = bakeNow.pop();
        if (t) { bakeNowSet.delete(`${t[0]}_${t[1]}_${t[2]}`); return t; }
        const list = bakeAreas[0];
        if (!list) return null;
        const a = list.shift();
        if (a) return a;
        const at = bakeAreas.indexOf(list);
        if (at >= 0) bakeAreas.splice(at, 1);
      }
    };
    await Promise.all(Array.from({ length: BAKE_LANES }, async () => {
      for (let t = pull(); t; t = pull()) await one(t[0], t[1], t[2]);
    }));
  };
  // 미뤄 둔 장(실측 차선을 받는 중이던 자리)을 5초마다 다시 본다
  setInterval(() => {
    if (!bakeHeld.size) return;
    for (const key of [...bakeHeld.keys()].slice(0, 600)) { const [z, x, y] = key.split('_').map(Number); bakeUrgent(z, x, y); }
    void urgent();
  }, 5000).unref();
  // 지금 띄운 자리와 최근에 본 자리부터
  const simLon = Number(process.env.GCS_SIM_LON), simLat = Number(process.env.GCS_SIM_LAT);
  if (simLon && simLat) bakeAround(simLon, simLat);
  const recent = await readFile(AREAS_FILE, 'utf8').then((t) => JSON.parse(t) as Array<[number, number]>, () => [] as Array<[number, number]>);
  for (const [lon, lat] of recent.slice(0, 8)) if (Number.isFinite(lon) && Number.isFinite(lat)) bakeAround(lon, lat);
  await urgent();
  // 그다음 정해 둔 구역을 통째로 (bake.json). 없으면 지금 띄운 자리 둘레 12 km
  const regions = await readFile(BAKE_LIST, 'utf8').then((t) => JSON.parse(t) as BakeRegion[], () => (simLon && simLat ? [{ name: '운용 구역', lon: simLon, lat: simLat, radiusKm: 12 }] : []) as BakeRegion[]);
  /** 구역 하나를 통째로. forMonth 를 주면 그 달의 숲 색으로 합쳐 둔다 */
  const region = async (r: BakeRegion, forMonth?: number): Promise<void> => {
    if (!(Number.isFinite(r.lon) && Number.isFinite(r.lat) && r.radiusKm > 0)) return;
    const m = r.radiusKm * 1000;
    const list = tilesAround(r.lon, r.lat, ([[15, m], [16, m], [17, m], [18, m], [14, m], [13, m]] as Array<[number, number]>).filter(([z]) => z <= (r.maxZoom ?? 18)));
    const name = forMonth ? `${r.name} (${forMonth}월 치)` : r.name;
    status.running = true; status.region = name; status.total = list.length; status.done = 0;
    console.info(`[bake] ${name}: ${list.length}장을 미리 그린다`);
    report();
    let next = 0;
    await Promise.all(Array.from({ length: BAKE_LANES }, async () => {
      while (next < list.length) {
        const [z, x, y] = list[next];
        next += 1;
        if (bakeNow.length || bakeAreas.length) await urgent();
        const fresh = await one(z, x, y, forMonth ?? month());
        status.done += 1;
        if (fresh && status.made % 500 === 0) console.info(`[bake] ${name} ${status.done}/${status.total} · 새로 ${status.made}장 · 한 장 ${status.perTileMs} ms`);
      }
    }));
    report();
    console.info(`[bake] ${name} 끝: ${status.total}장`);
  };
  for (const r of regions) await region(r);
  status.running = false; status.region = '';
  report();
  // 남은 일이 없으면 화면이 찾는 것만 기다린다.
  // 달이 바뀌면 숲 색이 바뀐다: 그날 가서 다시 합치면 그동안 지도가 늦게 뜬다 → 15일이 지나면 다음 달 치를 미리 합쳐 두고, 달이 바뀌면 빠진 것을 채운다
  let doneFor = `${new Date().getFullYear()}-${month()}`;
  for (;;) {
    await urgent();
    await new Promise((res) => setTimeout(res, 500));
    const now = new Date();
    const target = now.getDate() >= 15 ? (month() % 12) + 1 : month();
    const key = `${now.getFullYear()}-${target}`;
    if (key === doneFor) continue;
    for (const r of regions) await region(r, target);
    doneFor = key;
    status.running = false; status.region = '';
    report();
  }
}

/** 화면이 지금 기다리는 바닥 그림 수. 미리 만들기(뒤에서 하는 일)는 이것이 0 이 될 때까지 비켜 선다 */
let screenWaiting = 0;
let screenLastAt = 0;
/** 뒤에서 만들던 장을 화면이 요청하면 그 장은 바로 이어서 만든다 */
const urgent = new Set<string>();
/** 바닥 그림 한 장: 디스크에 있으면 그것을, 없으면 만들어 디스크에 둔다. 같은 장을 동시에 두 번 만들지 않는다 */
function paintTile(z: number, x: number, y: number, background = false): Promise<Paint | null> {
  const key = `${z}_${x}_${y}`;
  let job = painting.get(key);
  if (!background) {
    if (job) urgent.add(key);
    screenWaiting += 1;
    const done = (): void => { screenWaiting -= 1; screenLastAt = Date.now(); };
    if (job) { void job.then(done, done); return job; }
    const mine = paintJob(z, x, y, key, undefined);
    void mine.then(done, done);
    return mine;
  }
  if (!job) {
    const gate = async (): Promise<void> => {
      while ((screenWaiting > 0 || Date.now() - screenLastAt < 600) && !urgent.has(key)) await new Promise((r) => setTimeout(r, 120));
    };
    job = paintJob(z, x, y, key, gate);
  }
  return job;
}
function paintJob(z: number, x: number, y: number, key: string, gate: (() => Promise<void>) | undefined): Promise<Paint | null> {
  let job = painting.get(key);
  if (!job) {
    const file = join(PAINT_DIR, `${key}.png`);
    job = (async () => {
      const hit = await readFile(file).catch(() => null);
      if (hit) return { png: hit, keep: true };
      if (gate) await gate();
      const epoch = paintEpoch();
      const made = await groundTile(z, x, y, 'map', gate);
      if (!('png' in made)) return null;
      // 자료가 빠졌거나, 그리는 사이에 새 실측 차선이 들어왔으면 남기지 않는다 (다음 요청 때 다시 그린다)
      const keep = !made.incomplete && epoch === paintEpoch();
      if (keep) saveLater(file, made.png);
      return { png: made.png, keep };
    })().finally(() => { painting.delete(key); urgent.delete(key); });
    painting.set(key, job);
  }
  return job;
}

/**
 * 운용 구역의 바닥 그림을 미리 만든다 (처음 가는 곳은 그 자리에서 만드느라 맨바닥이 한참 보인다).
 * 넓은 단계부터, 가운데에서 가까운 장부터, 한 번에 한 장씩. 이미 있는 장은 건너뛴다.
 */
const warmed = new Map<string, number>();
/** 같은 칸은 이만큼 지나야 다시 청한다 */
const WARM_AGAIN_MS = 10 * 60_000;
let followed = '';
/** 화면이 방금 받아 간 장의 둘레 칸들(약 2 km 칸 3×3)을 미리 만들게 한다. 가운데 칸을 가장 먼저 */
/** 덜 갖춘 채로 내준 바닥 장 (잠깐만 기억한다) */
const looseTiles = new Map<string, { body: Uint8Array; at: number }>();

function followView(z: number, x: number, y: number): void {
  const b = tileBounds(z, x, y);
  const lon = (b.west + b.east) / 2, lat = (b.south + b.north) / 2;
  const cx = Math.round(lon * 50), cy = Math.round(lat * 50);
  if (followed === `${cx}_${cy}`) return;
  followed = `${cx}_${cy}`;
  for (let dx = -1; dx <= 1; dx += 1) for (let dy = -1; dy <= 1; dy += 1) if (dx || dy) warmPaint((cx + dx) / 50, (cy + dy) / 50, false);
  warmPaint(cx / 50, cy / 50, false);
}
/** 최근에 본 운용 구역 (디스크에 기억). 서버를 켜면 화면이 열리기 전에 이 자리들의 바닥 그림부터 만들어 둔다 */
const AREAS_FILE = join(DATA_DIR, 'cache', 'areas.json');
let areas: Array<[number, number]> = [];
function rememberArea(lon: number, lat: number): void {
  const p: [number, number] = [Math.round(lon * 50) / 50, Math.round(lat * 50) / 50];
  areas = [p, ...areas.filter((a) => a[0] !== p[0] || a[1] !== p[1])].slice(0, 8);
  saveLater(AREAS_FILE, JSON.stringify(areas));
}
// 건물을 건네는 프로세스: 켜자마자 지금 띄운 자리와 최근에 본 자리의 건물 목록을 합쳐 둔다 (화면이 열리기 전에)
if (process.env.TWIN_ROLE === 'relay') {
  setTimeout(() => {
    void readFile(AREAS_FILE, 'utf8').then((t) => JSON.parse(t) as Array<[number, number]>, () => [] as Array<[number, number]>).then(async (saved) => {
      const simLon = Number(process.env.GCS_SIM_LON), simLat = Number(process.env.GCS_SIM_LAT);
      const list: Array<[number, number]> = [...(simLon && simLat ? [[simLon, simLat] as [number, number]] : []), ...saved.slice(0, 4)];
      for (const [lon, lat] of list) if (Number.isFinite(lon) && Number.isFinite(lat)) await bakeArea(lon, lat);
    });
  }, 500);
}
if (process.env.TWIN_WARM !== '0') {
  setTimeout(() => {
    void readFile(AREAS_FILE, 'utf8').then((t) => JSON.parse(t) as Array<[number, number]>, () => [] as Array<[number, number]>).then((saved) => {
      areas = saved.filter((a) => Array.isArray(a) && Number.isFinite(a[0]) && Number.isFinite(a[1])).slice(0, 8);
      const simLon = Number(process.env.GCS_SIM_LON), simLat = Number(process.env.GCS_SIM_LAT);
      const first: Array<[number, number]> = simLon && simLat ? [[simLon, simLat]] : [];
      // 지금 띄운 자리(모의 기체 위치)부터, 그다음 최근에 본 자리 순으로
      for (const [lon, lat] of [...first, ...[...areas].slice(0, 4)]) warmPaint(lon, lat);
    });
  }, 3000);
}
let warming: Promise<void> = Promise.resolve();
function warmPaint(lon: number, lat: number, remember = true): void {
  const cell = `${Math.round(lon * 50)}_${Math.round(lat * 50)}`; // 약 2 km 칸에 한 번
  if (BAKE_PORT && !IS_BAKE) {
    if (Date.now() - (warmed.get(cell) ?? 0) < WARM_AGAIN_MS) return;
    warmed.set(cell, Date.now());
    if (warmed.size > 5000) warmed.clear();
    if (remember) rememberArea(lon, lat);
    askBake(`area/${lon.toFixed(4)}/${lat.toFixed(4)}`);
    return;
  }
  if (warmed.has(cell) || process.env.TWIN_WARM === '0') return;
  warmed.set(cell, Date.now());
  if (!IS_BAKE) rememberArea(lon, lat);
  const todo: Array<[number, number, number, number]> = [];
  for (const [z, radiusM] of [[15, 4000], [16, 3000], [17, 2200], [18, 1200], [14, 5000], [13, 6000]] as const) {
    const n = 2 ** z;
    const tx = (lo: number): number => ((lo + 180) / 360) * n;
    const ty = (la: number): number => ((1 - Math.log(Math.tan((la * Math.PI) / 180) + 1 / Math.cos((la * Math.PI) / 180)) / Math.PI) / 2) * n;
    const dLat = radiusM / 110_540, dLon = radiusM / (111_320 * Math.cos((lat * Math.PI) / 180));
    const cx = tx(lon), cy = ty(lat);
    for (let x = Math.floor(tx(lon - dLon)); x <= Math.floor(tx(lon + dLon)); x += 1) for (let y = Math.floor(ty(lat + dLat)); y <= Math.floor(ty(lat - dLat)); y += 1) todo.push([z, x, y, (z < 15 ? 30 - z : z) * 1e6 + Math.hypot(x + 0.5 - cx, y + 0.5 - cy)]);
  }
  todo.sort((a, b) => a[3] - b[3]);
  const started = Date.now();
  warming = warming.then(async () => {
    let made = 0;
    const month = new Date().getMonth() + 1;
    for (const [z, x, y] of todo) {
      const t0 = Date.now();
      const paint = await paintTile(z, x, y, true).catch(() => null);
      if (paint?.keep) await mapTile(z, x, y, month, join(PAINT_DIR, `${z}_${x}_${y}.png`), async () => paint).catch(() => null);
      const spent = Date.now() - t0;
      // 새로 만든 장이면 일한 만큼 쉰다: 쉬지 않고 만들면 CPU 하나를 몇 분씩 다 써서, 같은 PC 에서 보는 지도가 느려진다
      if (spent > 20) { made += 1; await new Promise((r) => setTimeout(r, Math.min(1000, spent))); }
    }
    console.info(`[twin] 바닥 그림 미리 만들기 끝: ${todo.length}장 중 새로 ${made}장 (${Math.round((Date.now() - started) / 1000)}초)`);
  });
}
