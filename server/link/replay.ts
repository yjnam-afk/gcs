/**
 * 비행 기록(.tlog)을 화면이 쓰는 이벤트로 푼다.
 * 해석은 실제 링크(VehicleLink)가 그대로 한다: 시계만 기록에 적힌 시각으로 바꾼다. 그래서 날 때 보던 값과 같은 값이 나온다.
 * 같은 프로세스가 지금 나는 기체의 링크도 맡으므로, 조금씩 풀고 쉬어 다른 일이 끼어들게 한다.
 */
import { createReadStream, statSync } from 'node:fs';
import type { LinkEvent } from '../../src/core/types.ts';
import { packEvent } from '../../src/telemetry/replayFormat.ts';
import { readFrames } from '../mavlink/codec.ts';
import { VehicleLink } from './VehicleLink.ts';

/** 시동 걸린 기체는 초당 5번, 땅에 선 기체는 2번 (더 뜸하면 화면이 '수신 지연' 으로 본다) */
const STEP_MS = 200;
const IDLE_MS = 400;
/** 이보다 앞뒤로 튀는 시각은 깨진 자리다 */
const MIN_US = 1_262_304_000_000_000n; // 2010-01-01
const MAX_US = 4_102_444_800_000_000n; // 2100-01-01

export async function replayLines(file: string, gcsSysId: number, write: (text: string) => Promise<void> | void): Promise<number> {
  const size = statSync(file).size;
  const link = new VehicleLink({ udpPort: 0, bindAddress: '', gcsSysId, simulated: false });
  let t = 0;
  let count = 0;
  let out: string[] = [];
  const sentAt = new Map<number, number>();
  link.on('event', (e: LinkEvent) => {
    if (e.type === 'setup') return; // 보정 화면용
    if (e.type === 'frame') {
      if (!e.frame.armed && t - (sentAt.get(e.frame.sysId) ?? -Infinity) < IDLE_MS) return;
      sentAt.set(e.frame.sysId, t);
    }
    out.push(packEvent(t, e));
    count += 1;
  });
  let rest: Buffer = Buffer.alloc(0);
  let read = 0;
  let nextAt = 0;
  let sliceAt = performance.now();
  try {
    for await (const chunk of createReadStream(file, { end: Math.max(0, size - 1), highWaterMark: 256 * 1024 })) {
      rest = rest.length ? Buffer.concat([rest, chunk as Buffer]) : (chunk as Buffer);
      read += (chunk as Buffer).length;
      let i = 0;
      // 한 묶음 = 시각 8바이트 + 프레임 하나. 가장 긴 프레임(8 + 280 + 13)이 다 들어와 있을 때만 본다 (마지막은 끝까지)
      while (i + 8 < rest.length && (rest.length - i > 320 || read >= size)) {
        const us = rest.readBigUInt64BE(i);
        const stx = rest[i + 8];
        if (us < MIN_US || us > MAX_US || (stx !== 0xfd && stx !== 0xfe)) { i += 1; continue; }
        const v2 = stx === 0xfd;
        const len = (v2 ? 10 : 6) + rest[i + 9] + 2 + (v2 && (rest[i + 10] & 1) ? 13 : 0);
        const { frames } = readFrames(rest.subarray(i + 8, i + 8 + len));
        if (frames.length !== 1) { i += 1; continue; }
        t = Number(us / 1000n);
        link.replay(t, frames);
        if (t >= nextAt || t < nextAt - 5000) { link.replayFrames(t); nextAt = t + STEP_MS; }
        i += 8 + len;
        if (performance.now() - sliceAt > 10) {
          if (out.length) { const text = `${out.join('\n')}\n`; out = []; await write(text); }
          await new Promise((r) => setImmediate(r));
          sliceAt = performance.now();
        }
      }
      rest = Buffer.from(rest.subarray(i));
      out.push(JSON.stringify({ p: size ? read / size : 1 }));
    }
    if (out.length) await write(`${out.join('\n')}\n`);
  } finally {
    link.stop();
  }
  return count;
}
