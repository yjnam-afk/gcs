/**
 * 실제 항공사진 타일 (브이월드 Satellite = 국토지리정보원 정사영상, 줌 19 까지).
 * 키는 환경변수 또는 .env 의 VWORLD_KEY. 키가 사용 도메인(localhost)에 묶여 있어 Referer 를 붙인다.
 * 받은 조각은 디스크에 둔다 (다시 받지 않는다). 키가 있으면 해외 영상으로 대신하지 않는다:
 * 한 번 실패했다고 다른 회사 영상을 끼우면 색이 다른 조각이 지도에 불쑥불쑥 튀어나온다. 못 받으면 없다고 답해 윗단계 사진이 그대로 보이게 한다.
 * 키가 아예 없을 때만 Esri World Imagery.
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { saveLater } from './cacheFile';
import { vworldKey } from './vworldKey';

export const AERIAL_MAX_ZOOM = 19;

export interface AerialImage {
  type: string;
  body: Uint8Array;
}

const cache = new Map<string, Promise<AerialImage | null>>();
const DISK = join(process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data', 'cache', 'aerial1');
/** 브이월드로 한 번에 나가는 요청 수를 묶는다 (한꺼번에 수백 개를 보내면 일부가 거절된다) */
let active = 0;
const waiting: Array<() => void> = [];
async function slot<T>(job: () => Promise<T>): Promise<T> {
  if (active >= 8) await new Promise<void>((r) => waiting.push(r));
  active += 1;
  try { return await job(); } finally { active -= 1; waiting.shift()?.(); }
}

/**
 * 브이월드가 점검 중이면 모든 요청이 안내 쪽으로 돌려보내진다. 그때 장마다 세 번씩 다시 청하면 줄이 밀려 한 장에 8~30초가 걸렸다.
 * 연달아 실패하면 30초 동안은 청하지 않고 바로 없다고 답한다 (윗단계 사진이 그대로 보인다). 30초마다 한 번씩 다시 살핀다.
 */
let fails = 0;
let downUntil = 0;
/** 브이월드 사진을 지금 받을 수 없는지 */
export const aerialDown = (): boolean => Date.now() < downUntil;

async function fetchImage(url: string): Promise<AerialImage | null> {
  const r = await fetch(url, { headers: { Referer: 'http://localhost/' }, signal: AbortSignal.timeout(20_000), redirect: 'manual' }); // 답이 없는 요청이 자리 8개를 차지한 채 남지 않게
  const type = (r.headers.get('content-type') ?? '').split(';')[0];
  if (!r.ok || !type.startsWith('image/')) return null; // 키 오류는 XML 로 온다
  return { type, body: new Uint8Array(await r.arrayBuffer()) };
}

/** 이 사진을 이미 받아 두었는가 (디스크) */
export const aerialHas = (z: number, x: number, y: number): Promise<boolean> => stat(join(DISK, String(z), String(x), `${y}.jpg`)).then((s) => s.size > 0, () => false);

/** 웹 메르카토르 타일 z/x/y 의 항공사진 (jpeg) */
export function aerialTile(z: number, x: number, y: number): Promise<AerialImage | null> {
  const key = `${z}/${x}/${y}`;
  let hit = cache.get(key);
  if (!hit) {
    hit = (async () => {
      const k = vworldKey();
      if (k) {
        if (z < 6 || z > AERIAL_MAX_ZOOM) return null;
        const file = join(DISK, String(z), String(x), `${y}.jpg`);
        const saved = await readFile(file).catch(() => null);
        if (saved) return { type: 'image/jpeg', body: new Uint8Array(saved) };
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (aerialDown()) return null;
          const v = await slot(() => fetchImage(`https://api.vworld.kr/req/wmts/1.0.0/${k}/Satellite/${z}/${y}/${x}.jpeg`).catch(() => null));
          if (!v && (fails += 1) >= 6) { fails = 5; downUntil = Date.now() + 30_000; } // 다음 30초 뒤에는 한 번만 실패해도 다시 닫는다
          if (v) {
            fails = 0;
            saveLater(file, v.body);
            return v;
          }
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        }
        return null;
      }
      return fetchImage(`https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`).catch(() => null);
    })();
    void hit.then((v) => {
      if (!v) cache.delete(key);
    });
    cache.set(key, hit);
    if (cache.size > 800) // 사진은 디스크에 있다: 메모리에는 방금 쓴 것만 둔다 (6000장을 두면 수백 MB 를 쥐고 있었다)
       cache.delete(cache.keys().next().value as string);
  }
  return hit;
}
