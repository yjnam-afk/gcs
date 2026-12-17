/**
 * RTK 보정 신호의 바이트 다루기: 수신기 출력에서 RTCM3 · UBX · NMEA 조각을 잘라 내고, u-blox 설정문을 만든다.
 * 설정 번호(키)는 PX4 GPSDrivers 와 SparkFun u-blox 라이브러리의 값과 대조했다.
 */

/** CRC-24Q (RTCM3 검사값) */
export function crc24q(bytes: Uint8Array, end = bytes.length): number {
  let crc = 0;
  for (let i = 0; i < end; i += 1) {
    crc ^= bytes[i] << 16;
    for (let b = 0; b < 8; b += 1) {
      crc <<= 1;
      if (crc & 0x1000000) crc ^= 0x1864cfb;
    }
  }
  return crc & 0xffffff;
}

export type GnssPart =
  | { kind: 'rtcm'; type: number; bytes: Uint8Array }
  | { kind: 'ubx'; cls: number; id: number; payload: Uint8Array }
  | { kind: 'nmea'; text: string };

/** 검사값이 맞는 조각만 돌려준다. 아직 다 오지 않은 끝부분은 rest */
export function splitGnss(data: Uint8Array): { parts: GnssPart[]; rest: Uint8Array } {
  const parts: GnssPart[] = [];
  let i = 0;
  while (i < data.length) {
    const left = data.length - i;
    if (data[i] === 0xd3) {
      if (left < 3) break;
      if ((data[i + 1] & 0xfc) === 0) {
        const len = ((data[i + 1] & 3) << 8) | data[i + 2];
        if (left < len + 6) break;
        const f = data.subarray(i, i + len + 6);
        if (len >= 2 && crc24q(f, len + 3) === ((f[len + 3] << 16) | (f[len + 4] << 8) | f[len + 5])) {
          parts.push({ kind: 'rtcm', type: (f[3] << 4) | (f[4] >> 4), bytes: f.slice() });
          i += len + 6;
          continue;
        }
      }
    } else if (data[i] === 0xb5) {
      if (left < 2) break;
      if (data[i + 1] === 0x62) {
        if (left < 6) break;
        const len = data[i + 4] | (data[i + 5] << 8);
        if (len <= 2048) {
          if (left < len + 8) break;
          const [a, b] = ubxSum(data.subarray(i + 2, i + 6 + len));
          if (a === data[i + 6 + len] && b === data[i + 7 + len]) {
            parts.push({ kind: 'ubx', cls: data[i + 2], id: data[i + 3], payload: data.slice(i + 6, i + 6 + len) });
            i += len + 8;
            continue;
          }
        }
      }
    } else if (data[i] === 0x24) {
      const end = data.indexOf(0x0a, i);
      if (end < 0 && left < 100) break;
      if (end > 0 && end - i <= 100) {
        const text = String.fromCharCode(...data.subarray(i, end)).trim();
        const m = /^\$([A-Z0-9,.\-+ ]*)\*([0-9A-F]{2})$/i.exec(text);
        if (m && nmeaSum(m[1]) === m[2].toUpperCase()) {
          parts.push({ kind: 'nmea', text });
          i = end + 1;
          continue;
        }
      }
    }
    i += 1;
  }
  return { parts, rest: data.slice(i) };
}

function ubxSum(bytes: Uint8Array): [number, number] {
  let a = 0;
  let b = 0;
  for (const x of bytes) { a = (a + x) & 0xff; b = (b + a) & 0xff; }
  return [a, b];
}

const nmeaSum = (body: string): string => {
  let x = 0;
  for (const c of body) x ^= c.charCodeAt(0);
  return x.toString(16).toUpperCase().padStart(2, '0');
};

export function ubx(cls: number, id: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(payload.length + 8);
  out.set([0xb5, 0x62, cls, id, payload.length & 0xff, payload.length >> 8]);
  out.set(payload, 6);
  out.set(ubxSum(out.subarray(2, 6 + payload.length)), 6 + payload.length);
  return out;
}

/** 기준국으로 쓰게 하는 설정 [키, 값]. USB 와 UART1 양쪽에 켠다 (어느 쪽에 꽂혔는지 몰라도 되게) */
const baseStation = (minS: number, accM: number): Array<[number, number]> => [
  [0x10780001, 1], [0x10780004, 1], [0x10740004, 1], // USB 에 UBX·RTCM3, UART1 에 RTCM3 내보내기
  [0x209102c0, 1], [0x209102be, 1], // 1005 기준국 위치
  [0x20910361, 1], [0x2091035f, 1], // 1074 GPS
  [0x20910366, 1], [0x20910364, 1], // 1084 GLONASS
  [0x2091036b, 1], [0x20910369, 1], // 1094 Galileo
  [0x20910370, 1], [0x2091036e, 1], // 1124 BeiDou
  [0x20910306, 5], [0x20910304, 5], // 1230 GLONASS 편차 (5번에 한 번)
  [0x40030010, minS], [0x40030011, Math.round(accM * 10_000)], // 최소 시간(초), 정확도(0.1 mm)
  [0x20030001, 1], // 제자리 측량(survey-in) 시작
];

/** UBX-CFG-VALSET: 전원을 끄면 사라지는 곳(RAM)에만 쓴다. 수신기에 저장된 설정은 바꾸지 않는다 */
export function surveyInMessage(minS: number, accM: number): Uint8Array {
  const body: number[] = [0, 1, 0, 0];
  for (const [key, value] of baseStation(minS, accM)) {
    const size = (key >>> 28) === 4 ? 4 : 1;
    for (let i = 0; i < 4; i += 1) body.push((key >>> (8 * i)) & 0xff);
    for (let i = 0; i < size; i += 1) body.push((value >>> (8 * i)) & 0xff);
  }
  return ubx(0x06, 0x8a, Uint8Array.from(body));
}

/** UBX-NAV-SVIN: 제자리 측량 진행 */
export function readSurvey(payload: Uint8Array): { seconds: number; accM: number; valid: boolean; active: boolean } | null {
  if (payload.length < 40) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.length);
  return { seconds: view.getUint32(8, true), accM: view.getUint32(28, true) / 10_000, valid: payload[36] === 1, active: payload[37] === 1 };
}

/** 가상 기준점(VRS) 서비스에 알려 줄 내 자리 */
export function ggaSentence(latDeg: number, lonDeg: number, altMslM: number, sats: number, at = new Date()): string {
  const dm = (deg: number, width: number): string => {
    const a = Math.abs(deg);
    const total = Math.round(a * 60 * 1e5) / 1e5;
    const d = Math.floor(total / 60);
    return `${String(d).padStart(width, '0')}${(total - d * 60).toFixed(5).padStart(8, '0')}`;
  };
  const t = at.toISOString().slice(11, 19).replace(/:/g, '');
  const body = `GPGGA,${t}.00,${dm(latDeg, 2)},${latDeg < 0 ? 'S' : 'N'},${dm(lonDeg, 3)},${lonDeg < 0 ? 'W' : 'E'},1,${String(Math.min(sats, 12)).padStart(2, '0')},1.0,${altMslM.toFixed(1)},M,0.0,M,,`;
  return `$${body}*${nmeaSum(body)}\r\n`;
}

/**
 * RTCM3 한 개를 GPS_RTCM_DATA 조각(180바이트씩, 최대 4개)으로 나눈다. 720바이트를 넘으면 보낼 수 없다 (null).
 * 받는 쪽은 덜 찬 조각을 끝으로 보므로, 딱 떨어지면 빈 조각을 하나 더 보낸다.
 */
export function rtcmFragments(bytes: Uint8Array, seq: number): Array<{ flags: number; len: number; data: number[] }> | null {
  if (bytes.length > 720) return null;
  const pack = (part: Uint8Array, flags: number): { flags: number; len: number; data: number[] } => ({ flags, len: part.length, data: [...part, ...new Array<number>(180 - part.length).fill(0)] });
  const order = (seq & 31) << 3;
  if (bytes.length <= 180) return [pack(bytes, order)];
  const out = [];
  for (let i = 0; i * 180 < bytes.length; i += 1) out.push(pack(bytes.subarray(i * 180, (i + 1) * 180), order | (i << 1) | 1));
  if (bytes.length % 180 === 0 && out.length < 4) out.push(pack(new Uint8Array(0), order | (out.length << 1) | 1));
  return out;
}
