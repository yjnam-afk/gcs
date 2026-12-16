import { FIELD_SIZE, MESSAGES, type FieldDef, type MessageDef } from './defs.ts';

export type FieldValue = number | string | number[];
export type Fields = Record<string, FieldValue>;

export interface MavPacket {
  sysId: number;
  compId: number;
  /** 패킷 순번 (0~255). 손실률 계산에 쓴다 */
  seq: number;
  msgId: number;
  name: string;
  fields: Fields;
}

const STX_V2 = 0xfd;
const STX_V1 = 0xfe;

/** X.25 CRC (MAVLink 체크섬) */
function crcAccumulate(byte: number, crc: number): number {
  let tmp = byte ^ (crc & 0xff);
  tmp = (tmp ^ (tmp << 4)) & 0xff;
  return ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff;
}

function crcCalculate(bytes: Uint8Array, start: number, end: number, crcExtra: number): number {
  let crc = 0xffff;
  for (let i = start; i < end; i++) crc = crcAccumulate(bytes[i], crc);
  return crcAccumulate(crcExtra, crc);
}

function readField(view: DataView, f: FieldDef): FieldValue {
  if (f.type === 'char') {
    let s = '';
    for (let i = 0; i < f.count; i++) {
      const c = view.getUint8(f.offset + i);
      if (c === 0) break;
      s += String.fromCharCode(c);
    }
    // STATUSTEXT 등은 UTF-8 일 수 있다
    try {
      return decodeURIComponent(escape(s));
    } catch {
      return s;
    }
  }
  const one = (off: number): number => {
    switch (f.type) {
      case 'u8': return view.getUint8(off);
      case 'i8': return view.getInt8(off);
      case 'u16': return view.getUint16(off, true);
      case 'i16': return view.getInt16(off, true);
      case 'u32': return view.getUint32(off, true);
      case 'i32': return view.getInt32(off, true);
      case 'u64': return Number(view.getBigUint64(off, true));
      case 'f32': return view.getFloat32(off, true);
      default: return 0;
    }
  };
  if (f.count === 0) return one(f.offset);
  const arr: number[] = [];
  for (let i = 0; i < f.count; i++) arr.push(one(f.offset + i * FIELD_SIZE[f.type]));
  return arr;
}

function writeField(view: DataView, f: FieldDef, value: FieldValue | undefined): void {
  if (value === undefined) return;
  if (f.type === 'char') {
    const bytes = new TextEncoder().encode(String(value));
    for (let i = 0; i < Math.min(f.count, bytes.length); i++) view.setUint8(f.offset + i, bytes[i]);
    return;
  }
  const one = (off: number, v: number): void => {
    switch (f.type) {
      case 'u8': view.setUint8(off, v); break;
      case 'i8': view.setInt8(off, v); break;
      case 'u16': view.setUint16(off, v, true); break;
      case 'i16': view.setInt16(off, v, true); break;
      case 'u32': view.setUint32(off, v >>> 0, true); break;
      case 'i32': view.setInt32(off, v | 0, true); break;
      case 'u64': view.setBigUint64(off, BigInt(Math.max(0, Math.round(v))), true); break;
      case 'f32': view.setFloat32(off, v, true); break;
      default: break;
    }
  };
  if (f.count === 0) one(f.offset, Number(value));
  else (value as number[]).forEach((v, i) => i < f.count && one(f.offset + i * FIELD_SIZE[f.type], v));
}

function decodePayload(def: MessageDef, payload: Uint8Array): Fields {
  // v2 는 뒤쪽 0 바이트를 잘라 보내므로 전체 길이로 채운 뒤 읽는다
  const full = new Uint8Array(def.length);
  full.set(payload.subarray(0, def.length));
  const view = new DataView(full.buffer);
  const fields: Fields = {};
  for (const f of def.fields) fields[f.name] = readField(view, f);
  return fields;
}

/** MAVLink v2 패킷 하나를 만든다 */
export function encode(name: string, fields: Fields, sysId: number, compId: number, seq: number): Uint8Array {
  const def = MESSAGES.byName.get(name);
  if (!def) throw new Error(`정의되지 않은 메시지: ${name}`);
  const payload = new Uint8Array(def.length);
  const view = new DataView(payload.buffer);
  for (const f of def.fields) writeField(view, f, fields[f.name]);
  let len = def.length;
  while (len > 1 && payload[len - 1] === 0) len--;

  const out = new Uint8Array(10 + len + 2);
  out[0] = STX_V2;
  out[1] = len;
  out[2] = 0; // incompat flags
  out[3] = 0; // compat flags
  out[4] = seq & 0xff;
  out[5] = sysId;
  out[6] = compId;
  out[7] = def.id & 0xff;
  out[8] = (def.id >> 8) & 0xff;
  out[9] = (def.id >> 16) & 0xff;
  out.set(payload.subarray(0, len), 10);
  const crc = crcCalculate(out, 1, 10 + len, def.crcExtra);
  out[10 + len] = crc & 0xff;
  out[11 + len] = crc >> 8;
  return out;
}

/** 잘라 낸 프레임 하나. 정의에 없는 메시지도 머리(순번·번호)는 읽는다 */
export interface RawFrame {
  bytes: Uint8Array;
  sysId: number;
  compId: number;
  seq: number;
  msgId: number;
  /** 이 GCS 가 모르는 메시지면 undefined */
  def: MessageDef | undefined;
  payload: Uint8Array;
}

/**
 * 바이트에서 온전한 프레임을 잘라 낸다 (v1·v2). 아는 메시지는 CRC 까지 본다.
 * CRC 가 틀리면 시작 바이트가 우연히 겹친 것일 수 있으니 한 바이트만 넘겨 다시 찾는다.
 * stream 이면 (TCP·시리얼) 아직 다 오지 않은 끝부분을 rest 로 돌려준다.
 */
export function readFrames(data: Uint8Array, stream = false): { frames: RawFrame[]; rest: Uint8Array } {
  const frames: RawFrame[] = [];
  let i = 0;
  while (i < data.length) {
    const stx = data[i];
    if (stx !== STX_V2 && stx !== STX_V1) { i++; continue; }
    const v2 = stx === STX_V2;
    const headerLen = v2 ? 10 : 6;
    const signed = v2 && (data[i + 2] & 0x01) !== 0;
    const total = headerLen + data[i + 1] + 2 + (signed ? 13 : 0);
    if (i + headerLen > data.length || i + total > data.length) {
      if (stream) break;
      i++;
      continue;
    }
    const msgId = v2 ? data[i + 7] | (data[i + 8] << 8) | (data[i + 9] << 16) : data[i + 5];
    const def = MESSAGES.byId.get(msgId);
    const end = i + headerLen + data[i + 1];
    if (def && crcCalculate(data, i + 1, end, def.crcExtra) !== (data[end] | (data[end + 1] << 8))) { i++; continue; }
    frames.push({
      bytes: data.subarray(i, i + total),
      seq: data[i + (v2 ? 4 : 2)], sysId: data[i + (v2 ? 5 : 3)], compId: data[i + (v2 ? 6 : 4)],
      msgId, def, payload: data.subarray(i + headerLen, end),
    });
    i += total;
  }
  return { frames, rest: data.subarray(i) };
}

/** 프레임을 필드까지 푼다. 모르는 메시지면 null */
export function decodeFrame(f: RawFrame): MavPacket | null {
  return f.def ? { sysId: f.sysId, compId: f.compId, seq: f.seq, msgId: f.msgId, name: f.def.name, fields: decodePayload(f.def, f.payload) } : null;
}

/** 데이터그램 하나에서 아는 패킷을 모두 꺼낸다 */
export function decodeAll(data: Uint8Array): MavPacket[] {
  return readFrames(data).frames.map(decodeFrame).filter((p) => p !== null);
}
