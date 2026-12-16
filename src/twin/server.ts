/**
 * 트윈 자료 서버 (HTTP). 개발 서버에 붙어 /twin/ 아래를 맡는다.
 *
 *   /twin/terrain/tileset.json?lon=&lat=&r=     지형 (사내 DEM)
 *   /twin/terrain/{z}/{x}/{y}.glb
 *   /twin/buildings/tileset.json?lon=&lat=&r=   건물 (사내 building_3d → 절차적 생성)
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
 * lon·lat 를 빼면 시뮬레이션 기체 시작 위치(GCS_SIM_LAT/LON), 그것도 없으면 다산동. r 기본 3000 m.
 * Unreal·Unity 의 Cesium 플러그인에는 tileset.json 주소를 그대로 넣는다.
 */
import { searchPlaces } from './search';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { heightAt } from './dem';
import { aerialTile } from './aerial';
import { hillshadeTile, mapNames, roadPath, roadWidths } from './mapExtras';
import { hdMarksIn, hdReady, hdRoadsIn } from './hdmap';
import { tileBounds } from './geo';
import { hdmapAutoStatus, hdmapSettled, wantHdmap } from './hdmapAuto';
import { encodePng, groundTile } from './ground';
import { nationalAirspace } from './airspace';
import { areaSub, areaTileset, bakeArea } from './cityArea';
import { emptyPng, forestHeights, forestLabels, forestTile } from './forest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, normalize } from 'node:path';

const DATA_DIR = process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data';
import { buildingCellGlb, buildingsTileset, terrainTileGlb, terrainTileset, type Area } from './tiles';

const BUILDINGS_URL = (process.env.TWIN_BUILDINGS_URL ?? process.env.VITE_TWIN_BUILDINGS_URL ?? 'http://10.0.120.204/collections/building_3d/items').trim();

const glbCache = new Map<string, Promise<Uint8Array | null>>();
const GLB_CACHE_LIMIT = 400;

/** 만든 타일은 디스크에도 저장 → 서버를 다시 켜도 바로 나간다. 재질·형상 규칙이 바뀌면 CACHE_VERSION 을 올린다 */
const CACHE_VERSION = 'v5';
const CACHE_DIR = join(DATA_DIR, 'cache', CACHE_VERSION);
const OLD_CACHE_VERSIONS = ['v4', 'v3', 'v2'];

async function fromDisk(key: string, make: () => Promise<Uint8Array | null>): Promise<Uint8Array | null> {
  const file = join(CACHE_DIR, `${key.replace(/[^a-z0-9]+/gi, '_')}.glb`);
  try {
    const b = await readFile(file);
    return b.length ? new Uint8Array(b) : null;
  } catch {
    /* 없음 → 만든다 */
  }
  let glb: Uint8Array | null;
  try {
    glb = await make();
  } catch (err) {
    // 원본 서버가 답하지 못할 때: 예전에 만들어 둔 것이 있으면 그것을 보여 준다 (새 캐시에는 남기지 않아, 서버가 돌아오면 다시 만든다)
    for (const old of OLD_CACHE_VERSIONS) {
      try {
        const b = await readFile(join(DATA_DIR, 'cache', old, `${key.replace(/[^a-z0-9]+/gi, '_')}.glb`));
        if (b.length) return new Uint8Array(b);
      } catch {
        /* 없음 */
      }
    }
    throw err;
  }
  await mkdir(CACHE_DIR, { recursive: true });
  await writeFile(file, glb ?? new Uint8Array());
  return glb;
}

function cached(key: string, make: () => Promise<Uint8Array | null>): Promise<Uint8Array | null> {
  let hit = glbCache.get(key);
  if (!hit) {
    hit = fromDisk(key, make).catch((err: unknown) => {
      glbCache.delete(key);
      throw err;
    });
    glbCache.set(key, hit);
    if (glbCache.size > GLB_CACHE_LIMIT) glbCache.delete(glbCache.keys().next().value as string);
  }
  return hit;
}

function areaOf(url: URL): Area {
  const num = (v: string | null | undefined, fallback: number): number => {
    const n = Number(v);
    return v !== null && v !== undefined && v !== '' && Number.isFinite(n) ? n : fallback;
  };
  return {
    lonDeg: num(url.searchParams.get('lon'), num(process.env.GCS_SIM_LON, 127.156)),
    latDeg: num(url.searchParams.get('lat'), num(process.env.GCS_SIM_LAT, 37.6185)),
    radiusM: Math.min(20_000, Math.max(300, num(url.searchParams.get('r'), 3000))),
  };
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

function sendGlb(res: ServerResponse, glb: Uint8Array | null): void {
  if (!glb) glb = EMPTY_GLB; // 빈 칸: 빈 응답은 Cesium 이 파싱 오류를 낸다 → 내용 없는 glTF
  res.writeHead(200, { ...CORS, 'Content-Type': 'model/gltf-binary', 'Cache-Control': 'max-age=3600' });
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
        const lon = Number(url.searchParams.get('lon'));
        const lat = Number(url.searchParams.get('lat'));
        if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
          res.writeHead(400, CORS).end();
          return;
        }
        return sendJson(res, { lonDeg: lon, latDeg: lat, groundM: await heightAt(lon, lat) });
      }
      const hs = /^hillshade\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(path);
      if (hs) {
        const [z, x, y] = hs.slice(1).map(Number);
        const file = join(DATA_DIR, 'cache', 'hillshade2', `${z}_${x}_${y}.png`);
        let png: Uint8Array | null = await readFile(file).catch(() => null);
        if (!png) {
          png = await hillshadeTile(z, x, y);
          if (png) {
            const made = png;
            void mkdir(join(DATA_DIR, 'cache', 'hillshade2'), { recursive: true }).then(() => writeFile(file, made)).catch(() => undefined);
          }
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
        const lon = Number(url.searchParams.get('lon'));
        const lat = Number(url.searchParams.get('lat'));
        const len = Number(url.searchParams.get('len')) || 600;
        if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
          res.writeHead(400, CORS).end();
          return;
        }
        return sendJson(res, (await roadPath(lon, lat, len)) ?? { name: '', widthM: 0, lengthM: 0, line: [] });
      }
      if (path === 'road-widths') {
        const a = areaOf(url);
        return sendJson(res, { source: '사내 road_line (수치지형도 도로중심선의 도로폭·차로수)', widths: await roadWidths(a.lonDeg, a.latDeg) });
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
        catch (err) { console.warn('[twin] 지역 검색 실패:', err instanceof Error ? err.message : 'unknown'); return sendJson(res, { places: [], error: '지역 검색 서비스에 연결하지 못함' }); }
      }
      if (path === 'hdmap-status') return sendJson(res, hdmapAutoStatus());
      if (path === 'airspace') return sendJson(res, await nationalAirspace(Number(url.searchParams.get('lon')), Number(url.searchParams.get('lat'))));
      // 임상도: 나무 높이(점 여러 개) · 둘레 숲 이름표 · 계절 색 타일
      if (path === 'forest-height') {
        const pts = (url.searchParams.get('pts') ?? '').split(';').map((t) => t.split(',').map(Number) as [number, number]).filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1])).slice(0, 400);
        return sendJson(res, { heights: await forestHeights(pts) });
      }
      if (path === 'forest-stands') return sendJson(res, await forestLabels(Number(url.searchParams.get('lon')), Number(url.searchParams.get('lat')), Number(url.searchParams.get('r'))));
      const ft = /^forest\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(path);
      if (ft) {
        const [z, x, y] = ft.slice(1).map(Number);
        const m = Math.round(Number(url.searchParams.get('m')));
        // 한 번 그린 장은 디스크에 둔다 (자료는 30일에 한 번 바뀐다)
        const file = join(DATA_DIR, 'cache', 'forestTile1', `${m}_${z}_${x}_${y}.png`);
        let png: Uint8Array | null = await readFile(file).catch(() => null);
        if (!png) {
          const made = await forestTile(z, x, y, m).catch(() => null);
          if (made) { const keep = made; void mkdir(join(DATA_DIR, 'cache', 'forestTile1'), { recursive: true }).then(() => writeFile(file, keep)).catch(() => undefined); }
          png = made ?? emptyPng();
        }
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
        if (!settled) { head['Cache-Control'] = 'no-store'; wantHdmap(tb.west, tb.south, tb.east, tb.north); }
        // 넓은 장(줌 13·14)은 만드는 데 오래 걸린다 (줌 15 칸 16~64개의 자료). 화면을 그동안 세워 두지 않는다:
        // 만들어 둔 것이 있으면 그것을, 없으면 빈 장을 바로 주고 뒤에서 한 장씩 만들어 둔다 (다음에 열 때 나온다)
        if (z < 15) {
          const ready: Uint8Array | null = await readFile(join(DATA_DIR, 'cache', 'paint12', `${z}_${x}_${y}.png`)).catch(() => null);
          if (ready) { res.writeHead(200, head).end(Buffer.from(ready)); return; }
          wideQueue = wideQueue.then(() => paintTile(z, x, y, true)).then(() => undefined, () => undefined);
          res.writeHead(200, { ...head, 'Cache-Control': 'no-store' }).end(Buffer.from(encodePng(new Uint8Array(4), 1, 1)));
          return;
        }
        const png = await paintTile(z, x, y);
        if (!png) {
          res.writeHead(404, CORS).end();
          return;
        }
        res.writeHead(200, head).end(Buffer.from(png.buffer, png.byteOffset, png.byteLength));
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
      if (path === 'vworld3d/area.json' || path === 'vworld3d/area-rev') {
        const a = areaOf(url);
        const pack = await areaTileset(a.lonDeg, a.latDeg);
        if (path === 'vworld3d/area-rev') return sendJson(res, { rev: pack?.rev ?? null });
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
        const r = await fetch(`https://cdn.vworld.kr/TDServer/services/map4/${rest}`, { headers: { Referer: 'https://map.vworld.kr/' }, signal: AbortSignal.timeout(30_000) });
        let body = new Uint8Array(await r.arrayBuffer());
        if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) body = body.subarray(3);
        const out = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
        if (r.ok && out.length) void mkdir(join(DATA_DIR, 'cache', 'vworld3d'), { recursive: true }).then(() => writeFile(file, out)).catch(() => undefined);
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
      let m = /^terrain\/(\d+)\/(\d+)\/(\d+)\.glb$/.exec(path);
      if (m) {
        const [z, x, y] = m.slice(1).map(Number);
        const q = url.searchParams.get('style');
        const style = q === 'aerial' || q === 'far' ? q : 'material';
        return sendGlb(res, await cached(`${style === 'aerial' ? 'ta' : style === 'far' ? 'tf' : 't'}/${z}/${x}/${y}`, () => terrainTileGlb(z, x, y, style)));
      }
      m = /^buildings\/(-?\d+)\/(-?\d+)\.glb$/.exec(path);
      if (m) {
        const [cx, cy] = m.slice(1).map(Number);
        return sendGlb(res, await cached(`b2/${cx}/${cy}`, async () => (await buildingCellGlb(cx, cy, BUILDINGS_URL))?.glb ?? null));
      }
      res.writeHead(404, CORS).end();
    } catch (err) {
      console.warn('[twin] 요청 처리 실패:', url.pathname, err instanceof Error ? err.message : err);
      if (!res.headersSent) res.writeHead(500, CORS);
      res.end();
    }
  })();
  return true;
}

// ---------------------------------------------------------------- 바닥 그림 (웹 지도)

const painting = new Map<string, Promise<Uint8Array | null>>();
/** 넓은 장(줌 13·14)을 뒤에서 한 장씩 만드는 줄 */
let wideQueue: Promise<void> = Promise.resolve();

/** 바닥 그림 한 장: 디스크에 있으면 그것을, 없으면 만들어 디스크에 둔다. 같은 장을 동시에 두 번 만들지 않는다 */
/** 화면이 지금 기다리는 바닥 그림 수. 미리 만들기(뒤에서 하는 일)는 이것이 0 이 될 때까지 비켜 선다 */
let screenWaiting = 0;
let screenLastAt = 0;
/** 뒤에서 만들던 장을 화면이 요청하면 그 장은 바로 이어서 만든다 */
const urgent = new Set<string>();
function paintTile(z: number, x: number, y: number, background = false): Promise<Uint8Array | null> {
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
function paintJob(z: number, x: number, y: number, key: string, gate: (() => Promise<void>) | undefined): Promise<Uint8Array | null> {
  let job = painting.get(key);
  if (!job) {
    const file = join(DATA_DIR, 'cache', 'paint12', `${key}.png`);
    job = (async () => {
      const hit: Uint8Array | null = await readFile(file).catch(() => null);
      if (hit) return hit;
      if (gate) await gate();
      const made = await groundTile(z, x, y, 'map', gate);
      if (!('png' in made)) return null;
      const keep = made.png;
      void mkdir(join(DATA_DIR, 'cache', 'paint12'), { recursive: true }).then(() => writeFile(file, keep)).catch(() => undefined);
      return keep;
    })().finally(() => { painting.delete(key); urgent.delete(key); });
    painting.set(key, job);
  }
  return job;
}

/**
 * 운용 구역의 바닥 그림을 미리 만든다 (처음 가는 곳은 그 자리에서 만드느라 맨바닥이 한참 보인다).
 * 넓은 단계부터, 가운데에서 가까운 장부터, 한 번에 한 장씩. 이미 있는 장은 건너뛴다.
 */
const warmed = new Set<string>();
/** 최근에 본 운용 구역 (디스크에 기억). 서버를 켜면 화면이 열리기 전에 이 자리들의 바닥 그림부터 만들어 둔다 */
const AREAS_FILE = join(DATA_DIR, 'cache', 'areas.json');
let areas: Array<[number, number]> = [];
function rememberArea(lon: number, lat: number): void {
  const p: [number, number] = [Math.round(lon * 50) / 50, Math.round(lat * 50) / 50];
  areas = [p, ...areas.filter((a) => a[0] !== p[0] || a[1] !== p[1])].slice(0, 8);
  void mkdir(join(DATA_DIR, 'cache'), { recursive: true }).then(() => writeFile(AREAS_FILE, JSON.stringify(areas))).catch(() => undefined);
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
function warmPaint(lon: number, lat: number): void {
  const cell = `${Math.round(lon * 50)}_${Math.round(lat * 50)}`; // 약 2 km 칸에 한 번
  if (warmed.has(cell) || process.env.TWIN_WARM === '0') return;
  warmed.add(cell);
  rememberArea(lon, lat);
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
    for (const [z, x, y] of todo) {
      const t0 = Date.now();
      await paintTile(z, x, y, true).catch(() => null);
      if (Date.now() - t0 > 20) { made += 1; await new Promise((r) => setTimeout(r, 15)); } // 새로 만든 장이면 숨을 돌린다 (화면이 요청한 장이 먼저 나가게)
    }
    console.info(`[twin] 바닥 그림 미리 만들기 끝: ${todo.length}장 중 새로 ${made}장 (${Math.round((Date.now() - started) / 1000)}초)`);
  });
}
