/**
 * 국가 공역 (국토교통부 항공정보, 브이월드 데이터 API): 비행금지·제한구역, 관제권, 비행장교통구역, 초경량비행장치 공역, 군작전구역 등.
 * 운용자가 그린 구역과 달리 법으로 정해진 구역이다. 0.5° 칸 단위로 받아 디스크에 일주일 둔다.
 * 키는 .env 의 VWORLD_KEY (서버에서만 쓴다).
 */
import { vworldKey } from './vworldKey';
import { readFile, stat } from 'node:fs/promises';
import { saveLater } from './cacheFile';
import { join } from 'node:path';

const DATA_DIR = process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data';
const DIR = join(DATA_DIR, 'cache', 'airspace1');
const CELL = 0.5;
const KEEP_MS = 7 * 24 * 3600_000;

export type NationalKind = 'prohibited' | 'restricted' | 'ctr' | 'atz' | 'ua' | 'danger' | 'moa' | 'alert';
export interface NationalZone {
  id: string;
  kind: NationalKind;
  name: string;
  /** 자료에 적힌 상한·하한 글 그대로 (예: "UNL", "1 000 AGL", "SFC") */
  upper: string;
  lower: string;
  /** 바깥 고리들 [경도, 위도] */
  rings: number[][][];
}

const LAYERS: Array<{ data: string; kind: NationalKind; prefix: string }> = [
  { data: 'LT_C_AISPRHC', kind: 'prohibited', prefix: 'prh' },
  { data: 'LT_C_AISRESC', kind: 'restricted', prefix: 'res' },
  { data: 'LT_C_AISCTRC', kind: 'ctr', prefix: 'ctr' },
  { data: 'LT_C_AISATZC', kind: 'atz', prefix: 'atm' },
  { data: 'LT_C_AISUAC', kind: 'ua', prefix: 'uac' },
  { data: 'LT_C_AISDNGC', kind: 'danger', prefix: 'dng' },
  { data: 'LT_C_AISMOAC', kind: 'moa', prefix: 'moa' },
  { data: 'LT_C_AISALTC', kind: 'alert', prefix: 'alt' },
];


interface Feature { properties?: Record<string, unknown>; geometry?: { type: string; coordinates: unknown } }

async function fetchLayer(layer: (typeof LAYERS)[number], box: string, key: string): Promise<NationalZone[]> {
  const out: NationalZone[] = [];
  for (let page = 1; page <= 5; page += 1) {
    const url = `https://api.vworld.kr/req/data?service=data&version=2.0&request=GetFeature&format=json&size=1000&page=${page}&data=${layer.data}&geomFilter=BOX(${box})&crs=EPSG:4326&domain=localhost&key=${key}`;
    const r = await fetch(url, { headers: { Referer: 'http://localhost/' }, signal: AbortSignal.timeout(20_000) });
    const j = (await r.json()) as { response?: { status?: string; page?: { total?: string | number }; result?: { featureCollection?: { features?: Feature[] } } } };
    const status = j.response?.status;
    if (status === 'NOT_FOUND') break;
    if (status !== 'OK') throw new Error(`${layer.data} 응답 ${status ?? r.status}`);
    const features = j.response?.result?.featureCollection?.features ?? [];
    for (const f of features) {
      const p = f.properties ?? {};
      const g = f.geometry;
      const polys = g?.type === 'Polygon' ? [g.coordinates as number[][][]] : g?.type === 'MultiPolygon' ? (g.coordinates as number[][][][]) : [];
      const rings = polys.map((poly) => poly[0]).filter((ring) => ring && ring.length >= 4).map((ring) => ring.map(([lon, lat]) => [Number(lon.toFixed(6)), Number(lat.toFixed(6))]));
      if (!rings.length) continue;
      const name = String(p[`${layer.prefix}_lbl_1`] ?? '').trim();
      out.push({ id: `${layer.kind}:${name}:${rings[0][0].join(',')}`, kind: layer.kind, name, upper: String(p[`${layer.prefix}_lbl_2`] ?? '').trim(), lower: String(p[`${layer.prefix}_lbl_3`] ?? '').trim(), rings });
    }
    if (page >= Number(j.response?.page?.total ?? 1)) break;
  }
  return out;
}

const memory = new Map<string, Promise<{ source: string; zones: NationalZone[] }>>();

/** 이 지점이 든 0.5° 칸과 맞닿은 공역 */
export function nationalAirspace(lonDeg: number, latDeg: number): Promise<{ source: string; zones: NationalZone[] }> {
  const cx = Math.floor(lonDeg / CELL);
  const cy = Math.floor(latDeg / CELL);
  const key = `${cx}_${cy}`;
  let hit = memory.get(key);
  if (!hit) {
    hit = (async () => {
      const file = join(DIR, `${key}.json`);
      const age = await stat(file).then((s) => Date.now() - s.mtimeMs, () => Infinity);
      const saved = async (): Promise<{ source: string; zones: NationalZone[] }> => JSON.parse(await readFile(file, 'utf8')) as { source: string; zones: NationalZone[] };
      if (age < KEEP_MS) { try { return await saved(); } catch { /* 깨진 파일은 다시 받는다 */ } }
      const k = vworldKey();
      if (!k) throw new Error('VWORLD_KEY 가 없어 국가 공역을 받을 수 없음');
      const box = [cx * CELL, cy * CELL, (cx + 1) * CELL, (cy + 1) * CELL].map((v) => v.toFixed(4)).join(',');
      const zones: NationalZone[] = [];
      try {
        for (const layer of LAYERS) {
          zones.push(...await fetchLayer(layer, box, k));
          await new Promise((r) => setTimeout(r, 150));
        }
      } catch (err) {
        if (age === Infinity) throw err;
        // 오래된 공역이라도 없는 것보다 낫다. 받은 날을 함께 알리고, 한 시간 뒤에 다시 받아 본다
        const old = await saved();
        setTimeout(() => memory.delete(key), 3600_000).unref();
        return { ...old, source: `${old.source} · ${Math.round(age / 86_400_000)}일 전 자료` };
      }
      const body = { source: '국토교통부 항공정보 (브이월드 데이터 API)', zones };
      saveLater(file, JSON.stringify(body));
      return body;
    })();
    hit.catch(() => memory.delete(key));
    memory.set(key, hit);
    if (memory.size > 40) memory.delete(memory.keys().next().value as string);
  }
  return hit;
}
