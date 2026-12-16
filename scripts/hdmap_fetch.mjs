// 원격 ZIP 에서 목록만 읽거나(인자: url list) 고른 항목만 받는다 (url get <정규식> <폴더>). Range 요청만 쓴다.
import { inflateRawSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [url, cmd, pattern, outDir] = process.argv.slice(2);
const range = async (a, b) => { const r = await fetch(url, { headers: { Range: `bytes=${a}-${b}` } }); if (r.status !== 206) throw new Error('range ' + r.status); return Buffer.from(await r.arrayBuffer()); };
const head = await fetch(url, { headers: { Range: 'bytes=0-0' } }); const total = Number(head.headers.get('content-range').split('/')[1]); await head.arrayBuffer();
const tail = await range(total - 70000, total - 1);
let e = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
let cdSize = tail.readUInt32LE(e + 12), cdOff = tail.readUInt32LE(e + 16), count = tail.readUInt16LE(e + 10);
const loc = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x07]));
if (loc >= 0) { const z64 = Number(tail.readBigUInt64LE(loc + 8)); const rec = z64 >= total - 70000 ? tail.subarray(z64 - (total - 70000)) : await range(z64, z64 + 60); count = Number(rec.readBigUInt64LE(32)); cdSize = Number(rec.readBigUInt64LE(40)); cdOff = Number(rec.readBigUInt64LE(48)); }
const cd = await range(cdOff, cdOff + cdSize - 1);
const dec = new TextDecoder('euc-kr'); const utf = new TextDecoder('utf-8');
const entries = []; let p = 0;
while (p < cd.length && cd.readUInt32LE(p) === 0x02014b50) {
  const flags = cd.readUInt16LE(p + 8), method = cd.readUInt16LE(p + 10); let csize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24);
  const n = cd.readUInt16LE(p + 28), x = cd.readUInt16LE(p + 30), c = cd.readUInt16LE(p + 32); let off = cd.readUInt32LE(p + 42);
  const name = (flags & 0x800 ? utf : dec).decode(cd.subarray(p + 46, p + 46 + n));
  let q = p + 46 + n; const xe = q + x;
  while (q + 4 <= xe) { const id = cd.readUInt16LE(q), sz = cd.readUInt16LE(q + 2); if (id === 1) { let o = q + 4; if (usize === 0xffffffff) { usize = Number(cd.readBigUInt64LE(o)); o += 8; } if (csize === 0xffffffff) { csize = Number(cd.readBigUInt64LE(o)); o += 8; } if (off === 0xffffffff) { off = Number(cd.readBigUInt64LE(o)); } } q += 4 + sz; }
  entries.push({ name, method, csize, usize, off }); p += 46 + n + x + c;
}
console.log('entries', entries.length, 'of', count);
if (cmd === 'list') {
  const re = pattern ? new RegExp(pattern, 'i') : null; const ext = {};
  for (const en of entries) { const k = en.name.split('/').pop().replace(/\.[^.]+$/, '') ; if (!re || re.test(en.name)) console.log(String(en.usize).padStart(11), en.name); ext[k] = (ext[k] ?? 0) + en.usize; }
  if (!re) console.log(Object.entries(ext).sort((a, b) => b[1] - a[1]).slice(0, 40));
} else {
  const re = new RegExp(pattern, 'i'); mkdirSync(outDir, { recursive: true });
  for (const en of entries.filter((x) => re.test(x.name) && !x.name.endsWith('/'))) {
    const lh = await range(en.off, en.off + 29); const skip = 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    const data = en.csize ? await range(en.off + skip, en.off + skip + en.csize - 1) : Buffer.alloc(0);
    const out = en.method === 0 ? data : inflateRawSync(data);
    const file = join(outDir, en.name.replace(/[\\/:*?"<>|]+/g, '__')); writeFileSync(file, out); console.log('saved', out.length, file);
    await new Promise((r) => setTimeout(r, 150));
  }
}
