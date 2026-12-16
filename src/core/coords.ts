// 운용자용 좌표 형식 변환: 십진 도, 도분초(DMS), UTM, MGRS. 타원체는 WGS84.
// 제한: 노르웨이(32V)·스발바르(31X~37X) 구역 예외와 극지 UPS 는 다루지 않는다.
//       MGRS 는 위도 -80°~84° 범위만 지원한다.

export interface LatLon {
  latDeg: number;
  lonDeg: number;
}

export interface Utm {
  zone: number;
  hemisphere: 'N' | 'S';
  eastingM: number;
  northingM: number;
}

// ── WGS84 상수와 Krüger 급수 계수(n 의 3차까지, 오차 0.1 mm 미만) ──
const SEMI_MAJOR_M = 6378137;
const FLATTENING = 1 / 298.257223563;
const SCALE_K0 = 0.9996;
const FALSE_EASTING_M = 500000;
const FALSE_NORTHING_M = 10000000;

const N1 = FLATTENING / (2 - FLATTENING);
const N2 = N1 * N1;
const N3 = N2 * N1;
const ECC = Math.sqrt(FLATTENING * (2 - FLATTENING));
// 자오선 호 길이를 주는 정류 반지름 × 축척
const RECT_RADIUS_M = (SEMI_MAJOR_M / (1 + N1)) * (1 + N2 / 4 + (N2 * N2) / 64) * SCALE_K0;

const ALPHA = [N1 / 2 - (2 / 3) * N2 + (5 / 16) * N3, (13 / 48) * N2 - (3 / 5) * N3, (61 / 240) * N3];
const BETA = [N1 / 2 - (2 / 3) * N2 + (37 / 96) * N3, (1 / 48) * N2 + (1 / 15) * N3, (17 / 480) * N3];
const DELTA = [2 * N1 - (2 / 3) * N2 - 2 * N3, (7 / 3) * N2 - (8 / 5) * N3, (56 / 15) * N3];

const DEG = Math.PI / 180;

function centralMeridianDeg(zone: number): number {
  return zone * 6 - 183;
}

function normalizeLonDeg(lonDeg: number): number {
  let l = lonDeg;
  while (l > 180) l -= 360;
  while (l < -180) l += 360;
  return l;
}

function isValidLatLon(p: LatLon): boolean {
  return (
    Number.isFinite(p.latDeg) &&
    Number.isFinite(p.lonDeg) &&
    Math.abs(p.latDeg) <= 90 &&
    Math.abs(p.lonDeg) <= 180
  );
}

// ── UTM ──────────────────────────────────────────────────────────────

/** 위경도 → UTM. 구역은 경도 6° 간격 표준 구역만 쓴다(예외 구역 없음). */
export function toUtm(p: LatLon): Utm {
  const lon = normalizeLonDeg(p.lonDeg);
  const zone = Math.min(60, Math.max(1, Math.floor((lon + 180) / 6) + 1));
  const hemisphere: 'N' | 'S' = p.latDeg >= 0 ? 'N' : 'S';

  const phi = p.latDeg * DEG;
  const dLam = (lon - centralMeridianDeg(zone)) * DEG;
  const sinPhi = Math.sin(phi);
  // 등각 위도의 탄젠트
  const t = Math.sinh(Math.atanh(sinPhi) - ECC * Math.atanh(ECC * sinPhi));
  const xiP = Math.atan2(t, Math.cos(dLam));
  const etaP = Math.atanh(Math.sin(dLam) / Math.sqrt(1 + t * t));

  let xi = xiP;
  let eta = etaP;
  for (let j = 1; j <= 3; j++) {
    const a = ALPHA[j - 1] ?? 0;
    xi += a * Math.sin(2 * j * xiP) * Math.cosh(2 * j * etaP);
    eta += a * Math.cos(2 * j * xiP) * Math.sinh(2 * j * etaP);
  }

  const eastingM = FALSE_EASTING_M + RECT_RADIUS_M * eta;
  const northingM = RECT_RADIUS_M * xi + (hemisphere === 'S' ? FALSE_NORTHING_M : 0);
  return { zone, hemisphere, eastingM, northingM };
}

/** UTM → 위경도. */
export function fromUtm(
  zone: number,
  hemisphere: 'N' | 'S',
  eastingM: number,
  northingM: number,
): LatLon {
  const xi = (northingM - (hemisphere === 'S' ? FALSE_NORTHING_M : 0)) / RECT_RADIUS_M;
  const eta = (eastingM - FALSE_EASTING_M) / RECT_RADIUS_M;

  let xiP = xi;
  let etaP = eta;
  for (let j = 1; j <= 3; j++) {
    const b = BETA[j - 1] ?? 0;
    xiP -= b * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
    etaP -= b * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
  }

  const chi = Math.asin(Math.sin(xiP) / Math.cosh(etaP));
  let phi = chi;
  for (let j = 1; j <= 3; j++) {
    phi += (DELTA[j - 1] ?? 0) * Math.sin(2 * j * chi);
  }
  const dLam = Math.atan2(Math.sinh(etaP), Math.cos(xiP));

  return {
    latDeg: phi / DEG,
    lonDeg: normalizeLonDeg(centralMeridianDeg(zone) + dLam / DEG),
  };
}

// ── MGRS ─────────────────────────────────────────────────────────────

// 위도대 C..X (I, O 제외). 8° 간격이고 X 만 12°(72°~84°).
const BAND_LETTERS = 'CDEFGHJKLMNPQRSTUVWX';
// 100 km 격자 열 문자: 구역 % 3 이 1, 2, 0 인 순서로 8자씩
const COLUMN_SETS = ['STUVWXYZ', 'ABCDEFGH', 'JKLMNPQR'];
// 100 km 격자 행 문자: 20자 순환, 짝수 구역은 F 부터 시작
const ROW_LETTERS = 'ABCDEFGHJKLMNPQRSTUV';
const ROW_CYCLE_M = 2000000;

function bandRangeDeg(bandIndex: number): { south: number; north: number } {
  const south = -80 + bandIndex * 8;
  return { south, north: bandIndex === 19 ? 84 : south + 8 };
}

/**
 * 위경도 → MGRS. digits 는 동·북 각각의 자릿수(5 = 1 m). 값은 반올림이 아니라 절사한다.
 * 위도 -80°~84° 밖(UPS 영역)이거나 값이 유효하지 않으면 빈 문자열.
 */
export function toMgrs(p: LatLon, digits: 1 | 2 | 3 | 4 | 5 = 5): string {
  if (!isValidLatLon(p) || p.latDeg < -80 || p.latDeg > 84) return '';
  const u = toUtm(p);

  const bandIndex = Math.min(19, Math.floor((p.latDeg + 80) / 8));
  const band = BAND_LETTERS.charAt(bandIndex);

  // 급수 절단 오차(약 0.05 mm)로 1 m 아래로 떨어지는 것을 막는 1 mm 보정
  const e = Math.floor(u.eastingM + 1e-3);
  let n = Math.floor(u.northingM + 1e-3);
  if (u.hemisphere === 'S') n = Math.min(n, FALSE_NORTHING_M - 1);

  const colIndex = Math.floor(e / 100000);
  if (colIndex < 1 || colIndex > 8) return '';
  const col = (COLUMN_SETS[u.zone % 3] ?? '').charAt(colIndex - 1);
  const rowIndex = (Math.floor(n / 100000) + (u.zone % 2 === 0 ? 5 : 0)) % 20;
  const row = ROW_LETTERS.charAt(rowIndex);

  const div = Math.pow(10, 5 - digits);
  const eText = String(Math.floor((e % 100000) / div)).padStart(digits, '0');
  const nText = String(Math.floor((n % 100000) / div)).padStart(digits, '0');
  return `${String(u.zone).padStart(2, '0')}${band} ${col}${row} ${eText} ${nText}`;
}

/**
 * MGRS → 위경도. 공백·대소문자 무관, 숫자부는 2~10자리(짝수).
 * 1 m 보다 거친 정밀도는 격자 칸의 중심을, 5+5 자리는 그 점 자체를 돌려준다.
 * 숫자부를 공백으로 나눠 쓴 경우 두 묶음의 자릿수가 같아야 한다.
 */
export function fromMgrs(text: string): LatLon | null {
  const m = /^(\d{1,2})\s*([A-Z])\s*([A-Z])\s*([A-Z])\s*(\d+)(?:\s+(\d+))?$/.exec(
    text.trim().toUpperCase(),
  );
  if (!m) return null;

  const zone = Number(m[1]);
  if (zone < 1 || zone > 60) return null;
  const bandIndex = BAND_LETTERS.indexOf(m[2] ?? '?');
  const colIndex = (COLUMN_SETS[zone % 3] ?? '').indexOf(m[3] ?? '?');
  const rowIndex = ROW_LETTERS.indexOf(m[4] ?? '?');
  if (bandIndex < 0 || colIndex < 0 || rowIndex < 0) return null;

  let eText = m[5] ?? '';
  let nText = m[6] ?? '';
  if (nText === '') {
    if (eText.length % 2 !== 0) return null;
    const half = eText.length / 2;
    nText = eText.slice(half);
    eText = eText.slice(0, half);
  }
  const digits = eText.length;
  if (digits < 1 || digits > 5 || nText.length !== digits) return null;

  const cell = Math.pow(10, 5 - digits);
  const center = digits < 5 ? cell / 2 : 0;
  const eastingM = (colIndex + 1) * 100000 + Number(eText) * cell + center;
  const row100k = (rowIndex - (zone % 2 === 0 ? 5 : 0) + 20) % 20;
  const northBase = row100k * 100000 + Number(nText) * cell + center;

  // 북향은 2,000 km 마다 반복되므로 위도대 안에 떨어지는 주기를 고른다.
  const hemisphere: 'N' | 'S' = bandIndex >= 10 ? 'N' : 'S';
  const range = bandRangeDeg(bandIndex);
  let best: LatLon | null = null;
  let bestDist = Infinity;
  for (let k = 0; k < 5; k++) {
    const cand = fromUtm(zone, hemisphere, eastingM, northBase + k * ROW_CYCLE_M);
    const dist = Math.max(range.south - cand.latDeg, cand.latDeg - range.north, 0);
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  // 칸 중심이 위도대 경계를 살짝 넘을 수 있어 0.1° 여유를 둔다.
  if (!best || bestDist > 0.1 || !isValidLatLon(best)) return null;
  return best;
}

// ── 표시 형식 ────────────────────────────────────────────────────────

function dmsPart(valueDeg: number, positive: string, negative: string): string {
  // 0.1초 단위로 먼저 반올림해 60.0" 같은 올림 오류를 막는다.
  const tenths = Math.round(Math.abs(valueDeg) * 36000);
  const deg = Math.floor(tenths / 36000);
  const min = Math.floor((tenths % 36000) / 600);
  const sec = (tenths % 600) / 10;
  const mm = String(min).padStart(2, '0');
  const ss = sec.toFixed(1).padStart(4, '0');
  return `${deg}°${mm}'${ss}"${valueDeg < 0 ? negative : positive}`;
}

/** 도분초 표기. 예: 37°30'28.1"N 127°03'50.4"E */
export function formatDms(p: LatLon): string {
  return `${dmsPart(p.latDeg, 'N', 'S')} ${dmsPart(p.lonDeg, 'E', 'W')}`;
}

/** 십진 도 표기. 예: 37.507800, 127.064000 */
export function formatLatLon(p: LatLon, digits = 6): string {
  return `${p.latDeg.toFixed(digits)}, ${p.lonDeg.toFixed(digits)}`;
}

// ── 자유 형식 입력 해석 ──────────────────────────────────────────────

const UTM_RE = /^(\d{1,2})\s*([C-HJ-NP-X])\s+(\d{6}(?:\.\d+)?)[\s,]+(\d{1,8}(?:\.\d+)?)$/;
const MGRS_RE = /^\d{1,2}[C-HJ-NP-X][A-HJ-NP-Z][A-HJ-NP-V]\d{2,10}$/;
const TOKEN_RE = /[NSEW]|[+-]?\d+(?:\.\d+)?/g;
const SEPARATORS_RE = /^[\s,;:°º'"′″’”]*$/;

/**
 * UTM 문자열 해석. 구역 번호 뒤 글자는 위도대로 본다.
 * 모호한 경우: `52S` 의 S 는 위도대 S(북위 32°~40°, 한국)일 수도, 남반구 표시일 수도 있다.
 * 위도대 S 로 풀어 본 결과가 실제로 32°~40°N 에 들어오면 그것을 쓰고, 아니면 남반구로 푼다.
 * N 은 위도대 N(0°~8°N)이든 북반구 표시든 모두 북반구라 모호하지 않다.
 */
function parseUtm(s: string): LatLon | null {
  const m = UTM_RE.exec(s);
  if (!m) return null;
  const zone = Number(m[1]);
  const letter = m[2] ?? '';
  const e = Number(m[3]);
  const n = Number(m[4]);
  if (zone < 1 || zone > 60 || e >= 1000000 || n > FALSE_NORTHING_M) return null;

  let p: LatLon;
  if (letter === 'S') {
    p = fromUtm(zone, 'N', e, n);
    if (p.latDeg < 32 || p.latDeg >= 40) p = fromUtm(zone, 'S', e, n);
  } else {
    p = fromUtm(zone, letter >= 'N' ? 'N' : 'S', e, n);
  }
  return isValidLatLon(p) ? p : null;
}

// 도 / 도 분 / 도 분 초 묶음을 십진 도로. 부호는 첫 값에서만 받는다.
function groupToDeg(tokens: string[], allowSign: boolean): number | null {
  if (tokens.length < 1 || tokens.length > 3) return null;
  const first = tokens[0] ?? '';
  const negative = first.startsWith('-');
  if (!allowSign && /^[+-]/.test(first)) return null;

  const nums = tokens.map((t) => Math.abs(Number(t)));
  let value = 0;
  for (let i = 0; i < nums.length; i++) {
    const v = nums[i] ?? NaN;
    const token = tokens[i] ?? '';
    if (!Number.isFinite(v)) return null;
    // 분·초에는 부호가 올 수 없고 60 미만이어야 한다. 마지막 값만 소수 허용.
    if (i > 0 && (/^[+-]/.test(token) || v >= 60)) return null;
    if (i < nums.length - 1 && !Number.isInteger(v)) return null;
    value += v / Math.pow(60, i);
  }
  return negative ? -value : value;
}

function parseLatLonText(s: string): LatLon | null {
  const tokens = s.match(TOKEN_RE);
  if (!tokens || !SEPARATORS_RE.test(s.replace(TOKEN_RE, ''))) return null;

  const isLetter = (t: string | undefined): boolean => t !== undefined && /^[NSEW]$/.test(t);
  const letterIdx: number[] = [];
  tokens.forEach((t, i) => {
    if (isLetter(t)) letterIdx.push(i);
  });

  if (letterIdx.length === 0) {
    // 글자가 없으면 앞 절반이 위도, 뒤 절반이 경도
    if (tokens.length % 2 !== 0) return null;
    const half = tokens.length / 2;
    const a = groupToDeg(tokens.slice(0, half), true);
    const b = groupToDeg(tokens.slice(half), true);
    if (a === null || b === null) return null;
    // 첫 값이 ±90 밖이고 둘째가 안이면 경도,위도 순으로 본다.
    const p =
      Math.abs(a) > 90 && Math.abs(b) <= 90 ? { latDeg: b, lonDeg: a } : { latDeg: a, lonDeg: b };
    return isValidLatLon(p) ? p : null;
  }

  if (letterIdx.length !== 2) return null;
  const i0 = letterIdx[0] ?? 0;
  const i1 = letterIdx[1] ?? 0;
  const last = tokens.length - 1;
  let g0: string[];
  let g1: string[];
  if (i0 === 0 && i1 !== last) {
    // 글자가 앞에 붙는 형식: N37.5 E127.0
    g0 = tokens.slice(1, i1);
    g1 = tokens.slice(i1 + 1);
  } else if (i1 === last && i0 !== 0) {
    // 글자가 뒤에 붙는 형식: 37.5N 127.0E
    g0 = tokens.slice(0, i0);
    g1 = tokens.slice(i0 + 1, last);
  } else {
    return null;
  }

  const l0 = tokens[i0] ?? '';
  const l1 = tokens[i1] ?? '';
  const v0 = groupToDeg(g0, false);
  const v1 = groupToDeg(g1, false);
  if (v0 === null || v1 === null) return null;

  const signed = (v: number, l: string): number => (l === 'S' || l === 'W' ? -v : v);
  const isNs = (l: string): boolean => l === 'N' || l === 'S';
  let p: LatLon;
  if (isNs(l0) && !isNs(l1)) p = { latDeg: signed(v0, l0), lonDeg: signed(v1, l1) };
  else if (!isNs(l0) && isNs(l1)) p = { latDeg: signed(v1, l1), lonDeg: signed(v0, l0) };
  else return null;
  return isValidLatLon(p) ? p : null;
}

/**
 * 운용자 자유 입력 해석. 십진 도, 도분초, MGRS, UTM 을 받는다.
 * 해석할 수 없거나 범위(|위도| ≤ 90, |경도| ≤ 180)를 벗어나면 null.
 */
export function parseCoordinate(text: string): LatLon | null {
  const s = text.trim().toUpperCase();
  if (s === '') return null;

  if (UTM_RE.test(s)) return parseUtm(s);
  if (MGRS_RE.test(s.replace(/\s+/g, ''))) return fromMgrs(s);
  return parseLatLonText(s);
}
