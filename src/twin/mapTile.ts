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
import { forestTile } from './forest';

const DIR = join(process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data', 'cache', 'mapTile1');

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
 */
export async function mapTile(z: number, x: number, y: number, month: number, paintFile: string, paint: () => Promise<{ png: Uint8Array | null; keep: boolean }>): Promise<MapTile> {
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
        z >= 12 ? forestPiece(z, x, y, month) : Promise.resolve(null),
        ...(fine ? [0, 1, 2, 3].map((i) => photoOf(19, x * 2 + (i & 1), y * 2 + (i >> 1), (i & 1) / 2, (i >> 1) / 2, 0.5)) : [photoOf(z, x, y, 0, 0, 1)]),
      ]);
      const body = await run({ size: z >= 16 ? 512 : 256, photos: photos.filter((v): v is Piece => v !== null), paint: p.png, forest: f });
      const keep = p.keep && photos.every(Boolean);
      if (keep) saveLater(file, body);
      return { body, keep };
    })().finally(() => making.delete(key));
    making.set(key, job);
  }
  return job;
}

/** 계절 숲 색은 줌 15 까지 그린다: 그보다 가까우면 줌 15 장의 해당 부분을 편다 */
async function forestPiece(z: number, x: number, y: number, month: number): Promise<Piece | null> {
  const k = 2 ** Math.max(0, z - 15);
  const png = await forestTile(Math.min(z, 15), Math.floor(x / k), Math.floor(y / k), month);
  return png.length < 100 ? null : { body: png, x: (x % k) / k, y: (y % k) / k, w: 1 / k, tx: 0, ty: 0, tw: 1 };
}
