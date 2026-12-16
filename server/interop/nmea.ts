/**
 * NMEA 0183 문장 출력 — 기체 위치를 GGA·RMC 로 내보낸다.
 * 반환 문자열에는 줄바꿈(CRLF)이 없다. 보내는 쪽에서 붙인다.
 */

const MS_TO_KNOTS = 1.9438444924;

/** `$` 와 `*` 사이 문자들의 XOR 값을 대문자 16진수 두 자리로 돌려준다. */
export function nmeaChecksum(body: string): string {
  let sum = 0;
  for (let i = 0; i < body.length; i++) sum ^= body.charCodeAt(i);
  return (sum & 0xff).toString(16).toUpperCase().padStart(2, '0');
}

function sentence(body: string): string {
  return `$${body}*${nmeaChecksum(body)}`;
}

/**
 * 도 단위 좌표를 ddmm.mmmm 꼴로 바꾼다.
 * 1/10000 분 단위 정수로 먼저 반올림하므로 59.99999 분은 60.0000 이 아니라 다음 도로 올라간다.
 */
function degMin(valueDeg: number, degDigits: number): string {
  const total = Math.round(Math.abs(valueDeg) * 600000);
  const deg = Math.floor(total / 600000);
  const min = (total % 600000) / 10000;
  return String(deg).padStart(degDigits, '0') + min.toFixed(4).padStart(7, '0');
}

function latField(latDeg: number): string {
  return `${degMin(latDeg, 2)},${latDeg < 0 ? 'S' : 'N'}`;
}

function lonField(lonDeg: number): string {
  return `${degMin(lonDeg, 3)},${lonDeg < 0 ? 'W' : 'E'}`;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** UTC 시각 hhmmss.ss */
function timeField(at: Date): string {
  const cs = Math.floor(at.getUTCMilliseconds() / 10);
  return `${pad2(at.getUTCHours())}${pad2(at.getUTCMinutes())}${pad2(at.getUTCSeconds())}.${pad2(cs)}`;
}

/** UTC 날짜 ddmmyy */
function dateField(at: Date): string {
  return `${pad2(at.getUTCDate())}${pad2(at.getUTCMonth() + 1)}${pad2(at.getUTCFullYear() % 100)}`;
}

/** GGA — 위치·고도·수신 상태. 지오이드고는 알 수 없어 비워 둔다. */
export function buildGga(
  p: { latDeg: number; lonDeg: number; altMslM: number; satellites: number; fixQuality: number; hdop?: number },
  at: Date,
): string {
  const hdop = p.hdop === undefined ? '' : p.hdop.toFixed(1);
  return sentence(
    `GPGGA,${timeField(at)},${latField(p.latDeg)},${lonField(p.lonDeg)},${p.fixQuality},` +
      `${pad2(p.satellites)},${hdop},${p.altMslM.toFixed(1)},M,,M,,`,
  );
}

/** RMC — 위치·속도(노트)·진행 방향·날짜. 자기 편차는 비워 둔다. */
export function buildRmc(
  p: { latDeg: number; lonDeg: number; speedMs: number; courseDeg: number; valid: boolean },
  at: Date,
): string {
  const knots = (p.speedMs * MS_TO_KNOTS).toFixed(1);
  let course = ((p.courseDeg % 360) + 360) % 360;
  if (course >= 359.95) course = 0;
  // 끝의 모드 표시는 유효하면 A(단독 측위), 아니면 N(무효).
  return sentence(
    `GPRMC,${timeField(at)},${p.valid ? 'A' : 'V'},${latField(p.latDeg)},${lonField(p.lonDeg)},` +
      `${knots},${course.toFixed(1)},${dateField(at)},,,${p.valid ? 'A' : 'N'}`,
  );
}
