/**
 * 오픈스트리트맵 전국 원본(.osm.pbf)에서 철도 선로만 뽑는다.
 *   node scripts/rail-from-osm.mjs [원본.pbf] [결과.json]
 * 원본: https://download.geofabrik.de/asia/south-korea-latest.osm.pbf (© OpenStreetMap contributors, ODbL)
 * 결과: 선로마다 { k 종류, g 궤간 mm, b 다리, t 터널, y 층, s 측선, e 전철화, p [경도,위도,…] }. 적혀 있지 않은 것은 넣지 않는다.
 */
import { openSync, readSync, fstatSync, writeFileSync, renameSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

const DATA = process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data';
const from = process.argv[2] ?? `${DATA}/osm/korea.osm.pbf`;
const to = process.argv[3] ?? `${DATA}/osm/rail.json`;
/** 지금 쓰이는 선로만. 폐선(abandoned·disused·razed)·계획(proposed·construction)은 뺀다 */
const KINDS = new Set(['rail', 'light_rail', 'subway', 'narrow_gauge', 'monorail', 'tram', 'turntable']);

class Reader {
  constructor(buf, at = 0, end = buf.length) { this.b = buf; this.i = at; this.end = end; }
  more() { return this.i < this.end; }
  varint() {
    let lo = 0, shift = 0, x;
    do { x = this.b[this.i++]; lo += (x & 127) * 2 ** shift; shift += 7; } while (x & 128);
    return lo;
  }
  /** 부호를 접은 수 (zigzag). 53비트까지 정확하다 */
  signed() { const n = this.varint(); return n % 2 ? -(n + 1) / 2 : n / 2; }
  tag() { const t = this.varint(); return [Math.floor(t / 8), t & 7]; }
  bytes() { const n = this.varint(); const r = new Reader(this.b, this.i, this.i + n); this.i += n; return r; }
  raw() { const n = this.varint(); const r = this.b.subarray(this.i, this.i + n); this.i += n; return r; }
  skip(type) { if (type === 0) this.varint(); else if (type === 2) { const n = this.varint(); this.i += n; } else if (type === 5) this.i += 4; else if (type === 1) this.i += 8; }
}

/** 원본의 덩어리를 하나씩 푼다 */
function* blocks(path) {
  const fd = openSync(path, 'r');
  const size = fstatSync(fd).size;
  const read = (at, n) => { const b = Buffer.allocUnsafe(n); let got = 0; while (got < n) { const r = readSync(fd, b, got, n - got, at + got); if (!r) throw new Error('원본이 중간에 끊겨 있음'); got += r; } return b; };
  let at = 0;
  while (at < size) {
    const n = read(at, 4).readUInt32BE(0);
    const h = new Reader(read(at + 4, n));
    let type = '', len = 0;
    while (h.more()) { const [f, w] = h.tag(); if (f === 1) type = h.raw().toString(); else if (f === 3) len = h.varint(); else h.skip(w); }
    if (type === 'OSMData') {
      const b = new Reader(read(at + 4 + n, len));
      while (b.more()) {
        const [f, w] = b.tag();
        if (f === 1) yield b.raw(); else if (f === 3) yield inflateSync(b.raw()); else b.skip(w);
      }
    }
    at += 4 + n + len;
  }
}
/** 덩어리의 머리(글자 표·좌표 단위)와 묶음들 */
function open(buf) {
  const r = new Reader(buf);
  const out = { strings: [], groups: [], grain: 100, lat0: 0, lon0: 0 };
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 1) { const s = r.bytes(); while (s.more()) { s.tag(); out.strings.push(s.raw()); } }
    else if (f === 2) out.groups.push(r.bytes());
    else if (f === 17) out.grain = r.varint();
    else if (f === 19) out.lat0 = r.varint();
    else if (f === 20) out.lon0 = r.varint();
    else r.skip(w);
  }
  return out;
}

const started = Date.now();
const ways = [];
const need = new Map();
for (const buf of blocks(from)) {
  const b = open(buf);
  const railKey = b.strings.findIndex((s) => s.toString('latin1') === 'railway');
  if (railKey < 0) continue;
  const text = (i) => b.strings[i].toString();
  for (const g of b.groups) {
    while (g.more()) {
      const [f, w] = g.tag();
      if (f !== 3) { g.skip(w); continue; }
      const m = g.bytes();
      const keys = [], vals = [], refs = [];
      while (m.more()) {
        const [mf, mw] = m.tag();
        if (mf === 2) { const p = m.bytes(); while (p.more()) keys.push(p.varint()); }
        else if (mf === 3) { const p = m.bytes(); while (p.more()) vals.push(p.varint()); }
        else if (mf === 8 && keys.includes(railKey)) { const p = m.bytes(); let id = 0; while (p.more()) { id += p.signed(); refs.push(id); } }
        else m.skip(mw);
      }
      if (!refs.length) continue;
      const tags = Object.fromEntries(keys.map((k, i) => [text(k), text(vals[i])]));
      if (!KINDS.has(tags.railway)) continue;
      ways.push({ tags, refs });
      for (const id of refs) need.set(id, null);
    }
  }
}
console.log(`선로 ${ways.length}개, 꺾이는 점 ${need.size}개 (${Math.round((Date.now() - started) / 1000)}초)`);
for (const buf of blocks(from)) {
  const b = open(buf);
  for (const g of b.groups) {
    while (g.more()) {
      const [f, w] = g.tag();
      if (f !== 2) { g.skip(w); continue; }
      const m = g.bytes();
      let ids, lats, lons;
      while (m.more()) { const [mf, mw] = m.tag(); if (mf === 1) ids = m.bytes(); else if (mf === 8) lats = m.bytes(); else if (mf === 9) lons = m.bytes(); else m.skip(mw); }
      let id = 0, lat = 0, lon = 0;
      while (ids?.more()) {
        id += ids.signed(); lat += lats.signed(); lon += lons.signed();
        if (need.has(id)) need.set(id, [(b.lon0 + b.grain * lon) / 1e9, (b.lat0 + b.grain * lat) / 1e9]);
      }
    }
  }
}
const out = [];
for (const { tags, refs } of ways) {
  const p = refs.map((id) => need.get(id)).filter(Boolean).flatMap(([x, y]) => [Number(x.toFixed(7)), Number(y.toFixed(7))]);
  if (p.length < 4) continue;
  const w = { k: tags.railway, p };
  const gauge = Number(String(tags.gauge ?? '').split(';')[0]);
  if (gauge > 0) w.g = gauge;
  if (tags.bridge && tags.bridge !== 'no') w.b = 1;
  if ((tags.tunnel && tags.tunnel !== 'no') || tags.covered === 'yes') w.t = 1;
  if (Number(tags.layer)) w.y = Number(tags.layer);
  if (tags.service) w.s = 1;
  if (tags.electrified && tags.electrified !== 'no') w.e = tags.electrified;
  out.push(w);
}
writeFileSync(`${to}.tmp`, JSON.stringify({ source: '© OpenStreetMap contributors (ODbL)', madeAt: new Date().toISOString(), ways: out }));
renameSync(`${to}.tmp`, to);
const count = {};
for (const w of out) { const k = [w.k, w.g ?? '궤간 없음', w.b ? '다리' : '', w.t ? '터널' : ''].join(' '); count[k] = (count[k] ?? 0) + 1; }
console.log(`${out.length}개 저장 (${Math.round((Date.now() - started) / 1000)}초)`, count);
