/**
 * 건물·지형 자료에 없는 비행 장애물 (송전선·철탑·굴뚝·통신탑·삭도). 오픈스트리트맵, © OpenStreetMap contributors · ODbL.
 * scripts/obstacles-from-osm.mjs 가 전국 원본에서 뽑아 둔 것을 읽는다. 자료가 없으면 빈 목록이다 (지어내지 않는다).
 * 높이는 원본에 적힌 것만 있다: 대부분 없다.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface ObstacleLine { k: 'power' | 'minor' | 'cable'; v?: number; p: number[] }
export interface ObstaclePoint { k: string; h?: number; x: number; y: number }
interface Data { lines: Array<ObstacleLine & { box: [number, number, number, number] }>; points: ObstaclePoint[]; have: boolean }

const FILE = join(process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data', 'osm', 'obstacles.json');
let loading: Promise<Data> | null = null;

async function load(): Promise<Data> {
  const text = await readFile(FILE, 'utf8').catch(() => null);
  if (!text) { console.warn('[twin] 장애물 자료 없음 (scripts/obstacles-from-osm.mjs 로 만든다)'); return { lines: [], points: [], have: false }; }
  const raw = JSON.parse(text) as { lines: ObstacleLine[]; points: ObstaclePoint[] };
  const lines = raw.lines.map((l) => {
    const box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i + 1 < l.p.length; i += 2) {
      box[0] = Math.min(box[0], l.p[i]); box[1] = Math.min(box[1], l.p[i + 1]);
      box[2] = Math.max(box[2], l.p[i]); box[3] = Math.max(box[3], l.p[i + 1]);
    }
    return { ...l, box };
  });
  return { lines, points: raw.points, have: true };
}

/** 이 점 둘레(반경 m)에 걸치는 선과 솟은 것. have = 자료가 있는가 ("없음"과 "모름"은 다르다) */
export async function obstaclesNear(lon: number, lat: number, radiusM: number): Promise<{ source: string; have: boolean; lines: ObstacleLine[]; points: ObstaclePoint[] }> {
  const d = await (loading ??= load());
  const dLat = radiusM / 110_540, dLon = radiusM / (111_320 * Math.cos((lat * Math.PI) / 180));
  const w = lon - dLon, e = lon + dLon, s = lat - dLat, n = lat + dLat;
  return {
    source: '© OpenStreetMap contributors (ODbL)', have: d.have,
    lines: d.lines.filter((l) => l.box[0] <= e && l.box[2] >= w && l.box[1] <= n && l.box[3] >= s).map(({ k, v, p }) => ({ k, ...(v ? { v } : {}), p })),
    points: d.points.filter((p) => p.x >= w && p.x <= e && p.y >= s && p.y <= n),
  };
}
