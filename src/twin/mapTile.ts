/** 웹 지도 바닥 한 장을 모아 합친다 (합치는 일은 compose.ts) */
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { aerialTile } from './aerial';
import { saveLater } from './cacheFile';
import { compose, type ComposeJob, type Piece } from './compose';
import { forestTile, forestTileNow } from './forest';

// mapTile2: 숲 색을 수종마다 다르게 칠하면서 바꿨다. 숲이 없는 장은 mapTile1 의 것이 그대로 맞으므로 옮겨 쓴다
const DIR = join(process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data', 'cache', 'mapTile2');
const OLD_DIR = join(process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data', 'cache', 'mapTile1');

// ---- 일꾼: 사진을 풀고 묶는 계산(한 장 수십 ms)이 다른 요청을 막지 않게 따로 돌린다
interface Waiting { resolve: (b: Uint8Array) => void; reject: (e: Error) => void }
const COUNT = Math.max(1, Math.min(4, Math.floor(cpus().length / 3)));
const SCRIPT = fileURLToPath(new URL('./compose.js', import.meta.url));
let crew: Worker[] | null = null;
let next = 0;
const waiting = new Map<number, Waiting & { worker: Worker }>();
function hire(): Worker {
  const w = new Worker(SCRIPT);
  w.unref();
  w.on('message', ({ id, body, error }: { id: number; body?: Uint8Array; error?: string }) => {
    const job = waiting.get(id);
    waiting.delete(id);
    if (body) job?.resolve(body);
    else job?.reject(new Error(error ?? '바닥 합치기 실패'));
  });
  w.on('error', (err) => {
    for (const [id, job] of waiting) if (job.worker === w) { waiting.delete(id); job.reject(err as Error); }
    const i = crew?.indexOf(w) ?? -1;
    if (crew && i >= 0) crew[i] = hire();
  });
  return w;
}
function run(job: ComposeJob): Promise<Uint8Array> {
  if (!existsSync(SCRIPT)) return Promise.resolve().then(() => compose(job)); // 개발 서버: 묶지 않고 그대로 돈다
  crew ??= Array.from({ length: COUNT }, hire);
  next += 1;
  const id = next;
  const worker = crew[id % crew.length];
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject, worker });
    worker.postMessage({ id, job });
  });
}

/** 이 자리의 사진. 그 단계의 사진이 없으면 윗단계 사진의 해당 부분을 편다 */
async function photoOf(z: number, x: number, y: number, tx: number, ty: number, tw: number): Promise<Piece | null> {
  for (let up = 0; up <= 4 && z - up >= 6; up += 1) {
    const k = 2 ** up;
    const t = await aerialTile(z - up, Math.floor(x / k), Math.floor(y / k));
    if (t) return { body: t.body, x: (x % k) / k, y: (y % k) / k, w: 1 / k, tx, ty, tw };
  }
  return null;
}

export interface MapTile { body: Uint8Array; keep: boolean }
const making = new Map<string, Promise<MapTile>>();

/**
 * paintFile: 바닥 그림이 저장된 자리. 합친 것이 그보다 오래됐으면(실측 차선이 새로 들어와 다시 그렸으면) 다시 합친다.
 * paint: 바닥 그림을 구한다 (아직 없으면 png 가 null)
 * waitForest: 임상도를 받을 때까지 기다린다 (미리 그리기). 화면에 줄 때는 기다리지 않는다: 처음 보는 산에서 임상도 한 칸을 받는 15초 동안 바닥이 서 있었다
 */
export async function mapTile(z: number, x: number, y: number, month: number, paintFile: string, paint: () => Promise<{ png: Uint8Array | null; keep: boolean }>, waitForest = true): Promise<MapTile> {
  const key = `${z}_${x}_${y}_${month}`;
  const file = join(DIR, `${key}.jpg`);
  const [mine, source] = await Promise.all([stat(file).catch(() => null), z >= 13 ? stat(paintFile).catch(() => null) : null]);
  if (mine && (z < 13 || (source && source.mtimeMs <= mine.mtimeMs))) {
    const body = await readFile(file).catch(() => null);
    if (body?.length) return { body, keep: true };
  }
  let job = making.get(key);
  if (!job) {
    job = (async () => {
      // 줌 18 은 512 화소라 한 단계 고운 사진 네 장이 들어간다 (바닥 사진의 가장 고운 단계)
      const fine = z === 18;
      const [p, f, ...photos] = await Promise.all([
        z >= 13 ? paint() : Promise.resolve({ png: null, keep: true }),
        z >= 12 ? forestPiece(z, x, y, month, waitForest) : Promise.resolve(null),
        ...(fine ? [0, 1, 2, 3].map((i) => photoOf(19, x * 2 + (i & 1), y * 2 + (i >> 1), (i & 1) / 2, (i >> 1) / 2, 0.5)) : [photoOf(z, x, y, 0, 0, 1)]),
      ]);
      const keep = p.keep && photos.every(Boolean) && f !== 'later';
      if (keep && f === null) {
        // 숲이 없는 장: 예전에 합쳐 둔 것이 그대로 맞다
        // (숲이 없으면 달이 달라도 같은 그림이다: 지난달에 합친 것도 그대로 쓴다)
        const src = z >= 13 ? await stat(paintFile).catch(() => null) : null;
        for (const same of [join(OLD_DIR, `${key}.jpg`), join(DIR, `${z}_${x}_${y}_${((month + 10) % 12) + 1}.jpg`)]) {
          const was = await stat(same).catch(() => null);
          if (!was || !(z < 13 || (src && src.mtimeMs <= was.mtimeMs))) continue;
          const old = await readFile(same).catch(() => null);
          if (old?.length) { saveLater(file, old); return { body: old, keep: true }; }
        }
      }
      const body = await run({ size: z >= 16 ? 512 : 256, photos: photos.filter((v): v is Piece => v !== null), paint: p.png, forest: f === 'later' ? null : f });
      if (keep) saveLater(file, body);
      return { body, keep };
    })().finally(() => making.delete(key));
    making.set(key, job);
  }
  return job;
}

/** 계절 숲 색은 줌 15 까지 그린다: 그보다 가까우면 줌 15 장의 해당 부분을 편다 */
async function forestPiece(z: number, x: number, y: number, month: number, wait: boolean): Promise<Piece | null | 'later'> {
  const k = 2 ** Math.max(0, z - 15);
  const at = [Math.min(z, 15), Math.floor(x / k), Math.floor(y / k)] as const;
  const png = wait ? await forestTile(at[0], at[1], at[2], month) : await forestTileNow(at[0], at[1], at[2], month);
  if (!png) return 'later';
  return png.length < 100 ? null : { body: png, x: (x % k) / k, y: (y % k) / k, w: 1 / k, tx: 0, ty: 0, tw: 1 };
}
