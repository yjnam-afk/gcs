/** 디스크 캐시에 쓰기: 옆에 다 쓴 뒤 이름을 바꾼다 (쓰다가 꺼지거나, 쓰는 중에 다른 프로세스가 읽어도 반쪽 파일이 남지 않게) */
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

let n = 0;
export async function saveFile(file: string, data: Uint8Array | string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${n += 1}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, file);
}
/** 기다리지 않고 저장한다. 못 써도 동작은 같다 (다음에 다시 만든다) */
export const saveLater = (file: string, data: Uint8Array | string): void => { void saveFile(file, data).catch(() => undefined); };
