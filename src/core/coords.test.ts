import { describe, expect, it } from 'vitest';
import {
  formatDms,
  formatLatLon,
  fromMgrs,
  fromUtm,
  parseCoordinate,
  toMgrs,
  toUtm,
  type LatLon,
} from './coords';

// 두 점 사이 거리(m) 근사 — 수 m 수준 비교용
function distanceM(a: LatLon, b: LatLon): number {
  const mPerDeg = 111320;
  const dLat = (a.latDeg - b.latDeg) * mPerDeg;
  const dLon = (a.lonDeg - b.lonDeg) * mPerDeg * Math.cos((a.latDeg * Math.PI) / 180);
  return Math.hypot(dLat, dLon);
}

function gridPoints(): LatLon[] {
  const pts: LatLon[] = [];
  for (let lat = -70; lat <= 70; lat += 7.3) {
    for (let lon = -175; lon <= 175; lon += 23.7) pts.push({ latDeg: lat, lonDeg: lon });
  }
  return pts;
}

const GANGNAM: LatLon = { latDeg: 37.5078, lonDeg: 127.064 };

function expectNear(p: LatLon | null, want: LatLon, tolM: number): void {
  expect(p).not.toBeNull();
  if (p) expect(distanceM(p, want)).toBeLessThan(tolM);
}

describe('UTM', () => {
  it('적도·중앙자오선 기준점', () => {
    const a = toUtm({ latDeg: 0, lonDeg: 129 });
    expect(a.zone).toBe(52);
    expect(a.hemisphere).toBe('N');
    expect(a.eastingM).toBeCloseTo(500000, 6);
    expect(a.northingM).toBeCloseTo(0, 6);

    const b = toUtm({ latDeg: 0, lonDeg: 3 });
    expect(b.zone).toBe(31);
    expect(b.eastingM).toBeCloseTo(500000, 6);
    expect(b.northingM).toBeCloseTo(0, 6);
  });

  it('극점 북향 = WGS84 자오선 사분호(10,001,965.729 m) × 0.9996', () => {
    const u = toUtm({ latDeg: 90, lonDeg: 129 });
    expect(Math.abs(u.northingM - 10001965.729 * 0.9996)).toBeLessThan(0.01);
    expect(u.eastingM).toBeCloseTo(500000, 3);
  });

  it('남반구는 가북향 10,000,000 m', () => {
    const u = toUtm({ latDeg: -0.001, lonDeg: 129 });
    expect(u.hemisphere).toBe('S');
    expect(u.northingM).toBeGreaterThan(9999800);
    expect(u.northingM).toBeLessThan(10000000);
  });

  it('구역 경계', () => {
    expect(toUtm({ latDeg: 10, lonDeg: -180 }).zone).toBe(1);
    expect(toUtm({ latDeg: 10, lonDeg: 180 }).zone).toBe(60);
    expect(toUtm({ latDeg: 10, lonDeg: 126 }).zone).toBe(52);
    expect(toUtm({ latDeg: 10, lonDeg: 125.999 }).zone).toBe(51);
  });

  it('왕복 오차 1e-7° 이내', () => {
    for (const p of gridPoints()) {
      const u = toUtm(p);
      const q = fromUtm(u.zone, u.hemisphere, u.eastingM, u.northingM);
      expect(Math.abs(q.latDeg - p.latDeg)).toBeLessThan(1e-7);
      expect(Math.abs(q.lonDeg - p.lonDeg)).toBeLessThan(1e-7);
    }
  });
});

describe('MGRS', () => {
  it('적도·중앙자오선 기준점', () => {
    expect(toMgrs({ latDeg: 0, lonDeg: 3 })).toBe('31N EA 00000 00000');
    expectNear(fromMgrs('31N EA 00000 00000'), { latDeg: 0, lonDeg: 3 }, 0.01);
  });

  it('한국: 52S C..', () => {
    const s = toMgrs(GANGNAM);
    expect(s.startsWith('52S C')).toBe(true);
    expect(s).toMatch(/^52S C[A-V] \d{5} \d{5}$/);
    expectNear(fromMgrs(s), GANGNAM, 2);
  });

  it('호놀룰루 예시 4Q FJ 12345 67890', () => {
    const p = fromMgrs('4QFJ1234567890');
    expect(p).not.toBeNull();
    if (p) {
      expect(Math.abs(p.latDeg - 21.41)).toBeLessThan(0.02);
      expect(Math.abs(p.lonDeg - -157.92)).toBeLessThan(0.02);
      expect(toMgrs(p)).toBe('04Q FJ 12345 67890');
    }
  });

  it('남반구: 시드니는 56H LH', () => {
    const sydney = { latDeg: -33.8688, lonDeg: 151.2093 };
    const s = toMgrs(sydney);
    expect(s.startsWith('56H LH')).toBe(true);
    expectNear(fromMgrs(s), sydney, 2);
  });

  it('왕복 오차 2 m 이내', () => {
    for (const p of gridPoints()) {
      const s = toMgrs(p);
      expect(s).not.toBe('');
      expectNear(fromMgrs(s), p, 2);
    }
  });

  it('X 위도대(72°~84°)와 범위 밖', () => {
    const p = { latDeg: 80, lonDeg: 100 };
    const s = toMgrs(p);
    expect(s.slice(2, 3)).toBe('X');
    expectNear(fromMgrs(s), p, 2);
    expect(toMgrs({ latDeg: 85, lonDeg: 0 })).toBe('');
    expect(toMgrs({ latDeg: -81, lonDeg: 0 })).toBe('');
  });

  it('자릿수: 절사 표기, 거친 정밀도는 칸 중심', () => {
    const full = toMgrs(GANGNAM);
    const [gzd, sq, e, n] = full.split(' ');
    for (const d of [1, 2, 3, 4] as const) {
      expect(toMgrs(GANGNAM, d)).toBe(`${gzd} ${sq} ${e?.slice(0, d)} ${n?.slice(0, d)}`);
      const cell = Math.pow(10, 5 - d);
      // 칸 중심이므로 대각선 절반 이내
      expectNear(fromMgrs(toMgrs(GANGNAM, d)), GANGNAM, cell * 0.72);
    }
    // 중심 여부: 100 m 칸의 남서 모서리에서 동·북으로 50 m
    const c = fromMgrs(toMgrs(GANGNAM, 3));
    const sw = fromMgrs(`${gzd}${sq}${e?.slice(0, 3)}00${n?.slice(0, 3)}00`);
    expect(c && sw).toBeTruthy();
    if (c && sw) {
      const d = distanceM(c, sw);
      expect(d).toBeGreaterThan(70.2);
      expect(d).toBeLessThan(71.2);
    }
  });

  it('공백·대소문자 무관', () => {
    const want = fromMgrs('52S CG 12345 67890');
    expect(want).not.toBeNull();
    expect(fromMgrs('52SCG1234567890')).toEqual(want);
    expect(fromMgrs('  52s cg 12345 67890 ')).toEqual(want);
    expect(fromMgrs('52scg1234567890')).toEqual(want);
    if (want) {
      expect(want.latDeg).toBeGreaterThan(32);
      expect(want.latDeg).toBeLessThan(40);
      expect(want.lonDeg).toBeGreaterThan(126);
      expect(want.lonDeg).toBeLessThan(129);
    }
  });

  it('잘못된 입력은 null', () => {
    expect(fromMgrs('')).toBeNull();
    expect(fromMgrs('52SCG12345')).toBeNull(); // 홀수 자릿수
    expect(fromMgrs('52SCG123456789012')).toBeNull(); // 12자리
    expect(fromMgrs('52SCG')).toBeNull(); // 숫자부 없음
    expect(fromMgrs('52S CG 123 45678')).toBeNull(); // 묶음 자릿수 불일치
    expect(fromMgrs('61SCG1234567890')).toBeNull(); // 구역 범위 밖
    expect(fromMgrs('0SCG1234567890')).toBeNull();
    expect(fromMgrs('52ICG1234567890')).toBeNull(); // 위도대 I 없음
    expect(fromMgrs('52SJG1234567890')).toBeNull(); // 52 구역 열 문자는 A~H
    expect(fromMgrs('52SCW1234567890')).toBeNull(); // 행 문자는 A~V
    expect(fromMgrs('hello')).toBeNull();
  });
});

describe('표시 형식', () => {
  it('formatDms', () => {
    expect(formatDms(GANGNAM)).toBe('37°30\'28.1"N 127°03\'50.4"E');
    expect(formatDms({ latDeg: -33.5, lonDeg: -70.25 })).toBe('33°30\'00.0"S 70°15\'00.0"W');
    // 올림이 분·도로 넘어가는 경우
    expect(formatDms({ latDeg: 36.99999999, lonDeg: 0 })).toBe('37°00\'00.0"N 0°00\'00.0"E');
  });

  it('formatLatLon', () => {
    expect(formatLatLon(GANGNAM)).toBe('37.507800, 127.064000');
    expect(formatLatLon(GANGNAM, 3)).toBe('37.508, 127.064');
    expect(formatLatLon({ latDeg: -1.5, lonDeg: -2.25 }, 2)).toBe('-1.50, -2.25');
  });
});

describe('parseCoordinate', () => {
  it('십진 도', () => {
    expect(parseCoordinate('37.5078, 127.0640')).toEqual(GANGNAM);
    expect(parseCoordinate('37.5078 127.0640')).toEqual(GANGNAM);
    expect(parseCoordinate('37.5078,127.0640')).toEqual(GANGNAM);
    expect(parseCoordinate('  37.5078 ,  127.0640  ')).toEqual(GANGNAM);
    expect(parseCoordinate('-33.8688, 151.2093')).toEqual({ latDeg: -33.8688, lonDeg: 151.2093 });
    expect(parseCoordinate('37, 127')).toEqual({ latDeg: 37, lonDeg: 127 });
  });

  it('반구 글자가 붙은 십진 도', () => {
    expect(parseCoordinate('N37.5078 E127.0640')).toEqual(GANGNAM);
    expect(parseCoordinate('n37.5078, e127.0640')).toEqual(GANGNAM);
    expect(parseCoordinate('37.5078N 127.0640E')).toEqual(GANGNAM);
    expect(parseCoordinate('E127.0640 N37.5078')).toEqual(GANGNAM);
    expect(parseCoordinate('S33.8688 W70.5')).toEqual({ latDeg: -33.8688, lonDeg: -70.5 });
  });

  it('첫 값이 ±90 밖이면 경도,위도 순', () => {
    expect(parseCoordinate('127.0640, 37.5078')).toEqual(GANGNAM);
    // 둘 다 ±90 안이면 위도,경도 그대로
    expect(parseCoordinate('10, 20')).toEqual({ latDeg: 10, lonDeg: 20 });
  });

  it('도분초', () => {
    expectNear(parseCoordinate('37°30\'28.1"N 127°03\'50.4"E'), GANGNAM, 2);
    expectNear(parseCoordinate('37 30 28.1 N 127 03 50.4 E'), GANGNAM, 2);
    expectNear(parseCoordinate('N 37 30 28.1 E 127 03 50.4'), GANGNAM, 2);
    expectNear(parseCoordinate('37 30.468 N 127 3.84 E'), GANGNAM, 1);
    expectNear(parseCoordinate('37 30 28.08 127 03 50.4'), GANGNAM, 1);
    expectNear(parseCoordinate(formatDms(GANGNAM)), GANGNAM, 2);
    const s = parseCoordinate('33°30\'00.0"S 70°15\'00.0"W');
    expect(s?.latDeg).toBeCloseTo(-33.5, 9);
    expect(s?.lonDeg).toBeCloseTo(-70.25, 9);
  });

  it('MGRS', () => {
    const want = fromMgrs('52SCG1234567890');
    expect(want).not.toBeNull();
    expect(parseCoordinate('52SCG1234567890')).toEqual(want);
    expect(parseCoordinate('52S CG 12345 67890')).toEqual(want);
    expect(parseCoordinate('52s cg 12345 67890')).toEqual(want);
    expectNear(parseCoordinate(toMgrs(GANGNAM)), GANGNAM, 2);
    expectNear(parseCoordinate('31N EA 00000 00000'), { latDeg: 0, lonDeg: 3 }, 0.01);
  });

  it('UTM', () => {
    const want = fromUtm(52, 'N', 329000, 4153000);
    // 52 구역 북위 37.5° 부근(한국)
    expect(want.latDeg).toBeGreaterThan(37);
    expect(want.latDeg).toBeLessThan(38);
    expect(want.lonDeg).toBeGreaterThan(126.9);
    expect(want.lonDeg).toBeLessThan(127.2);
    expect(parseCoordinate('52N 329000 4153000')).toEqual(want);
    // 52S: 위도대 S(북반구)로 풀어 한국에 떨어지면 그 해석을 쓴다
    expect(parseCoordinate('52S 329000 4153000')).toEqual(want);
    expect(parseCoordinate('52s 329000, 4153000')).toEqual(want);
    // 위도대 글자 T(북반구), H(남반구)
    expect(parseCoordinate('52T 329000 4500000')).toEqual(fromUtm(52, 'N', 329000, 4500000));
    expect(parseCoordinate('56H 334000 6250000')).toEqual(fromUtm(56, 'S', 334000, 6250000));
    // 52S 인데 북반구로 풀면 위도대 S 밖 → 남반구로 해석
    const south = parseCoordinate('52S 329000 6000000');
    expect(south).toEqual(fromUtm(52, 'S', 329000, 6000000));
    expect(south?.latDeg).toBeLessThan(0);
    // 왕복
    const u = toUtm(GANGNAM);
    const text = `${u.zone}${u.hemisphere} ${u.eastingM.toFixed(0)} ${u.northingM.toFixed(0)}`;
    expectNear(parseCoordinate(text), GANGNAM, 1);
    expectNear(parseCoordinate('31N 500000 0'), { latDeg: 0, lonDeg: 3 }, 0.01);
  });

  it('잘못된 입력은 null', () => {
    expect(parseCoordinate('')).toBeNull();
    expect(parseCoordinate('   ')).toBeNull();
    expect(parseCoordinate('hello')).toBeNull();
    expect(parseCoordinate('37.5078')).toBeNull();
    expect(parseCoordinate('37.5078, abc')).toBeNull();
    expect(parseCoordinate('1 2 3')).toBeNull();
    expect(parseCoordinate('91, 181')).toBeNull();
    expect(parseCoordinate('95, 127')).toBeNull(); // 둘 다 ±90 밖
    expect(parseCoordinate('37.5, 190')).toBeNull();
    expect(parseCoordinate('N95 E127')).toBeNull();
    expect(parseCoordinate('N37.5 N127')).toBeNull(); // 같은 축 글자 둘
    expect(parseCoordinate('N37.5 127')).toBeNull(); // 글자 하나
    expect(parseCoordinate('-37.5N 127E')).toBeNull(); // 부호와 글자 중복
    expect(parseCoordinate('37 61 00 N 127 00 00 E')).toBeNull(); // 분 60 이상
    expect(parseCoordinate('37 30 60 N 127 00 00 E')).toBeNull(); // 초 60 이상
    expect(parseCoordinate('52SCG12345')).toBeNull(); // MGRS 홀수 자릿수
    expect(parseCoordinate('61N 329000 4153000')).toBeNull(); // 구역 범위 밖
    expect(parseCoordinate('52N 329000 99999999')).toBeNull(); // 북향 범위 밖
  });
});
