import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let key: string | null = null;
/** 브이월드 키 (환경변수 또는 .env 의 VWORLD_KEY). 서버에서만 쓴다. 없으면 빈 글자 */
export function vworldKey(): string {
  if (key === null) {
    key = (process.env.VWORLD_KEY ?? '').trim();
    if (!key) { try { key = /^VWORLD_KEY=(.+)$/m.exec(readFileSync(join(process.cwd(), '.env'), 'utf8'))?.[1].trim() ?? ''; } catch { key = ''; } }
  }
  return key;
}
