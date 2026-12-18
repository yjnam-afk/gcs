/**
 * 지역 찾기: 지명(산·고지·시설)·도로명·지번 주소를 브이월드 검색(국토교통부)에서 찾는다.
 * 키는 .env 의 VWORLD_KEY 로 서버에서만 쓴다. 찾는 말은 브이월드로 나간다 (좌표·확인점 찾기는 화면 안에서 끝난다).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface FoundPlace { name: string; where: string; kind: 'place' | 'road' | 'parcel'; latDeg: number; lonDeg: number }
interface Item { title?: string; address?: { road?: string; parcel?: string }; point?: { x?: string; y?: string } }

function vworldKey(): string {
  if (process.env.VWORLD_KEY) return process.env.VWORLD_KEY.trim();
  try { return /^VWORLD_KEY=(.+)$/m.exec(readFileSync(join(process.cwd(), '.env'), 'utf8'))?.[1].trim() ?? ''; } catch { return ''; }
}

async function ask(query: string, kind: FoundPlace['kind'], key: string): Promise<FoundPlace[]> {
  const u = new URLSearchParams({ service: 'search', request: 'search', version: '2.0', size: kind === 'place' ? '12' : '6', query, type: kind === 'place' ? 'place' : 'address', format: 'json', errorformat: 'json', domain: 'localhost', key });
  if (kind !== 'place') u.set('category', kind);
  const r = await fetch(`https://api.vworld.kr/req/search?${u}`, { headers: { Referer: 'http://localhost/' }, signal: AbortSignal.timeout(6000), redirect: 'manual' });
  // 브이월드가 점검 중이면 모든 요청을 안내 쪽으로 돌려보낸다
  if (r.status >= 300 && r.status < 400) throw new Error(DOWN);
  const body = (await r.json()) as { response?: { status?: string; result?: { items?: Item[] } } };
  if (body.response?.status === 'NOT_FOUND') return [];
  if (body.response?.status !== 'OK') throw new Error('지역 검색 응답이 올바르지 않음');
  return (body.response.result?.items ?? []).flatMap((i) => {
    const lonDeg = Number(i.point?.x), latDeg = Number(i.point?.y);
    if (!i.point || !Number.isFinite(lonDeg) || !Number.isFinite(latDeg)) return [];
    const address = i.address?.road || i.address?.parcel || '';
    return [{ name: i.title || address, where: i.title ? address : '', kind, latDeg, lonDeg }];
  });
}

export const SEARCH_DOWN = '브이월드(국토교통부 지도 서비스)가 점검 중이라 지금은 지역을 찾을 수 없음';
const DOWN = SEARCH_DOWN;
const cache = new Map<string, Promise<FoundPlace[]>>();
export function searchPlaces(text: string): Promise<FoundPlace[]> {
  const q = text.trim().replace(/\s+/g, ' ').slice(0, 60);
  if (q.length < 2) return Promise.resolve([]);
  let hit = cache.get(q);
  if (!hit) {
    const key = vworldKey();
    if (!key) return Promise.reject(new Error('VWORLD_KEY 가 없어 지역을 찾을 수 없음'));
    hit = Promise.allSettled((['place', 'road', 'parcel'] as const).map((k) => ask(q, k, key))).then((all) => {
      if (all.every((r) => r.status === 'rejected')) throw new Error(all.some((r) => r.status === 'rejected' && (r.reason as Error)?.message === DOWN) ? DOWN : '지역 검색 서비스에 연결하지 못함');
      const seen = new Set<string>();
      return all.flatMap((r) => (r.status === 'fulfilled' ? r.value : [])).filter((p) => {
        const id = `${p.name}|${p.latDeg.toFixed(3)}|${p.lonDeg.toFixed(3)}`;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    });
    hit.catch(() => cache.delete(q));
    cache.set(q, hit);
    if (cache.size > 200) cache.delete(cache.keys().next().value as string);
  }
  return hit;
}
