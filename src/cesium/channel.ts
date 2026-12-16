/**
 * 전용 통로: 브라우저는 주소(포트)마다 동시에 6개까지만 받는다. 성격이 다른 자료를 한 주소로 받으면 느린 것이 빠른 것을 막는다.
 *   +20 건물 · +21 바닥 그림과 숲 색 (서버가 그 자리에서 만드느라 늦을 수 있는 것)
 * 통로가 닫혀 있으면(개발 서버, 포트를 막은 회선) 같은 주소로 받는다.
 */
import { RequestScheduler } from 'cesium';

const opened = new Map<number, Promise<string>>();
/** 통로의 주소 앞부분. 닫혀 있으면 빈 글자 (같은 주소) */
export function channel(offset: 20 | 21, requests = 24): Promise<string> {
  let hit = opened.get(offset);
  if (!hit) {
    const { protocol, hostname, port } = window.location;
    const side = `${hostname}:${Number(port || (protocol === 'https:' ? 443 : 80)) + offset}`;
    hit = fetch(`${protocol}//${side}/healthz`, { signal: AbortSignal.timeout(1500) }).then((r) => {
      if (!r.ok) return '';
      RequestScheduler.requestsByServer[side] = requests;
      return `${protocol}//${side}`;
    }).catch(() => '');
    opened.set(offset, hit);
  }
  return hit;
}
