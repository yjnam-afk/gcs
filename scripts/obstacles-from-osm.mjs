/**
 * 오픈스트리트맵 전국 원본(.osm.pbf)에서 건물·지형 자료에 없는 비행 장애물을 뽑는다.
 *   node scripts/obstacles-from-osm.mjs [원본.pbf] [결과.json]
 * 원본: https://download.geofabrik.de/asia/south-korea-latest.osm.pbf (© OpenStreetMap contributors, ODbL)
 * 결과:
 *   lines  = 공중에 걸린 선 { k: 'power'(송전선) | 'minor'(배전선) | 'cable'(삭도·케이블카), v 전압(V, 적힌 것만), p [경도,위도,…] }
 *   points = 솟은 것 { k: 'tower'(송전탑) | 'mast' | 'chimney' | 'crane' | 'comm' | 'tower_other', h 높이 m(적힌 것만), x 경도, y 위도 }
 * 높이·전압은 원본에 적힌 것만 넣는다 (지어내지 않는다). 오픈스트리트맵에 없는 선·탑은 여기에도 없다.
 */
import { openSync, readSync, fstatSync, writeFileSync, renameSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

const DATA = process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data';
const from = process.argv[2] ?? `${DATA}/osm/korea.osm.pbf`;
const to = process.argv[3] ?? `${DATA}/osm/obstacles.json`;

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
const LINE = { line: 'power', minor_line: 'minor' };
const CABLE = new Set(['cable_car', 'gondola', 'mixed_lift', 'chair_lift', 'zip_line', 'goods']);
const MAN = { mast: 'mast', chimney: 'chimney', crane: 'crane', communications_tower: 'comm', tower: 'tower_other' };
const num = (s) => { const n = Number.parseFloat(String(s ?? '')); return Number.isFinite(n) && n > 0 ? n : undefined; };
const ways = [];
const need = new Map();
const points = [];
for (const buf of blocks(from)) {
  const b = open(buf);
  const text = (i) => b.strings[i].toString();
  const names = b.strings.map((s) => s.toString('latin1'));
  const powerKey = names.indexOf('power'), aerialKey = names.indexOf('aerialway'), manKey = names.indexOf('man_made');
  if (powerKey < 0 && aerialKey < 0 && manKey < 0) continue;
  for (const g of b.groups) {
    while (g.more()) {
      const [f, w] = g.tag();
      if (f === 3) {
        const m = g.bytes();
        const keys = [], vals = [], refs = [];
        while (m.more()) {
          const [mf, mw] = m.tag();
          if (mf === 2) { const p = m.bytes(); while (p.more()) keys.push(p.varint()); }
          else if (mf === 3) { const p = m.bytes(); while (p.more()) vals.push(p.varint()); }
          else if (mf === 8 && (keys.includes(powerKey) || keys.includes(aerialKey))) { const p = m.bytes(); let id = 0; while (p.more()) { id += p.signed(); refs.push(id); } }
          else m.skip(mw);
        }
        if (!refs.length) continue;
        const tags = Object.fromEntries(keys.map((k, i) => [text(k), text(vals[i])]));
        const k = LINE[tags.power] ?? (CABLE.has(tags.aerialway) ? 'cable' : null);
        if (!k || tags.location === 'underground' || tags.location === 'underwater' || tags.tunnel === 'yes') continue;
        ways.push({ k, v: num(String(tags.voltage ?? '').split(';')[0]), refs });
        for (const id of refs) need.set(id, null);
      } else if (f === 2) {
        // 촘촘히 적힌 점들: 꼬리표는 (키, 값)…0 이 점마다 이어진다
        const m = g.bytes();
        let ids, lats, lons, kv;
        while (m.more()) { const [mf, mw] = m.tag(); if (mf === 1) ids = m.bytes(); else if (mf === 8) lats = m.bytes(); else if (mf === 9) lons = m.bytes(); else if (mf === 10) kv = m.bytes(); else m.skip(mw); }
        if (!kv) continue;
        let lat = 0, lon = 0;
        while (ids?.more()) {
          ids.signed(); lat += lats.signed(); lon += lons.signed();
          let kind = null, h;
          while (kv.more()) {
            const key = kv.varint();
            if (!key) break;
            const val = kv.varint();
            if (key === powerKey && names[val] === 'tower') kind = 'tower';
            else if (key === manKey && MAN[names[val]]) kind = kind ?? MAN[names[val]];
            else if (names[key] === 'height') h = num(text(val));
          }
          if (kind) points.push({ k: kind, ...(h ? { h } : {}), x: Number(((b.lon0 + b.grain * lon) / 1e9).toFixed(6)), y: Number(((b.lat0 + b.grain * lat) / 1e9).toFixed(6)) });
        }
      } else g.skip(w);
    }
  }
}
console.log(`선 ${ways.length}개, 솟은 것 ${points.length}개 (${Math.round((Date.now() - started) / 1000)}초)`);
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
const lines = [];
for (const { k, v, refs } of ways) {
  const p = refs.map((id) => need.get(id)).filter(Boolean).flatMap(([x, y]) => [Number(x.toFixed(6)), Number(y.toFixed(6))]);
  if (p.length >= 4) lines.push({ k, ...(v ? { v } : {}), p });
}
writeFileSync(`${to}.tmp`, JSON.stringify({ source: '© OpenStreetMap contributors (ODbL)', madeAt: new Date().toISOString(), lines, points }));
renameSync(`${to}.tmp`, to);
const count = {};
for (const l of lines) count[l.k] = (count[l.k] ?? 0) + 1;
for (const p of points) { const k = p.k + (p.h ? ' (높이 있음)' : ''); count[k] = (count[k] ?? 0) + 1; }
console.log(`저장 (${Math.round((Date.now() - started) / 1000)}초)`, count);
