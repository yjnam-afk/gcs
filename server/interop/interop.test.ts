import { createSocket } from 'node:dgram';
import { describe, expect, it } from 'vitest';
import { buildCotEvent, CotSender, type CotTrack } from './cot.ts';
import { buildGga, buildRmc, nmeaChecksum } from './nmea.ts';

const AT = new Date(Date.UTC(2026, 11, 14, 3, 5, 9, 250));

/** 문장의 체크섬이 본문과 맞는지 확인하고 쉼표로 나눈 필드를 돌려준다. */
function fields(s: string): string[] {
  const m = /^\$(.*)\*([0-9A-F]{2})$/.exec(s);
  expect(m, s).not.toBeNull();
  expect(nmeaChecksum(m![1])).toBe(m![2]);
  return m![1].split(',');
}

describe('nmeaChecksum', () => {
  it('알려진 GGA 예문의 체크섬 47 을 재현한다', () => {
    expect(nmeaChecksum('GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,')).toBe('47');
  });

  it('한 자리 값도 두 자리로 채운다', () => {
    expect(nmeaChecksum('A')).toBe('41');
    expect(nmeaChecksum('AA')).toBe('00');
  });
});

describe('buildGga', () => {
  it('서울 좌표를 형식대로 쓴다', () => {
    const s = buildGga({ latDeg: 37.5078, lonDeg: 127.064, altMslM: 85.26, satellites: 9, fixQuality: 1, hdop: 0.87 }, AT);
    expect(s).not.toMatch(/[\r\n]/);
    expect(fields(s)).toEqual([
      'GPGGA', '030509.25', '3730.4680', 'N', '12703.8400', 'E', '1', '09', '0.9', '85.3', 'M', '', 'M', '', '',
    ]);
  });

  it('남반구·서반구와 0 채움을 처리한다', () => {
    const f = fields(buildGga({ latDeg: -3.0101, lonDeg: -8.0505, altMslM: -2, satellites: 12, fixQuality: 4 }, AT));
    expect(f.slice(2, 6)).toEqual(['0300.6060', 'S', '00803.0300', 'W']);
    expect(f[7]).toBe('12');
    expect(f[8]).toBe(''); // hdop 없음
    expect(f[9]).toBe('-2.0');
  });

  it('분 반올림이 60 이 되면 도로 올린다', () => {
    const f = fields(
      buildGga({ latDeg: 37 + 59.99999 / 60, lonDeg: 126 + 59.99999 / 60, altMslM: 0, satellites: 8, fixQuality: 1 }, AT),
    );
    expect(f[2]).toBe('3800.0000');
    expect(f[4]).toBe('12700.0000');
  });
});

describe('buildRmc', () => {
  it('서울 좌표·속도·날짜를 형식대로 쓴다', () => {
    const s = buildRmc({ latDeg: 37.5078, lonDeg: 127.064, speedMs: 10, courseDeg: 271.26, valid: true }, AT);
    expect(fields(s)).toEqual([
      'GPRMC', '030509.25', 'A', '3730.4680', 'N', '12703.8400', 'E', '19.4', '271.3', '141226', '', '', 'A',
    ]);
  });

  it('무효 상태와 남반구·서반구, 음수 방위를 처리한다', () => {
    const f = fields(buildRmc({ latDeg: -33.8568, lonDeg: -70.6483, speedMs: 0, courseDeg: -90, valid: false }, AT));
    expect(f[2]).toBe('V');
    expect(f.slice(3, 7)).toEqual(['3351.4080', 'S', '07038.8980', 'W']);
    expect(f[7]).toBe('0.0');
    expect(f[8]).toBe('270.0');
    expect(f[12]).toBe('N');
  });

  it('분 반올림이 60 이 되면 도로 올린다', () => {
    const f = fields(buildRmc({ latDeg: -(9 + 59.99999 / 60), lonDeg: -(9 + 59.99999 / 60), speedMs: 1, courseDeg: 0, valid: true }, AT));
    expect(f.slice(3, 7)).toEqual(['1000.0000', 'S', '01000.0000', 'W']);
  });
});

const TRACK: CotTrack = {
  uid: 'GCS-UAV-1',
  callsign: 'ALPHA-1',
  latDeg: 37.5078,
  lonDeg: 127.064,
  haeM: 120.44,
  courseDeg: 45,
  speedMs: 12.345,
};

/** 이벤트에서 속성 값을 꺼낸다. */
function attr(xml: string, name: string): string {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(xml);
  expect(m, name).not.toBeNull();
  return m![1];
}

describe('buildCotEvent', () => {
  it('기본 속성과 위치·상세 항목을 담는다', () => {
    const xml = buildCotEvent(TRACK, AT.getTime());
    expect(xml.startsWith('<event version="2.0" ')).toBe(true);
    expect(xml.endsWith('</event>')).toBe(true);
    expect(attr(xml, 'uid')).toBe('GCS-UAV-1');
    expect(attr(xml, 'type')).toBe('a-f-A-M-H-Q');
    expect(attr(xml, 'how')).toBe('m-g');
    expect(xml).toContain('<point lat="37.5078000" lon="127.0640000" hae="120.4" ce="10" le="10"/>');
    expect(xml).toContain('<contact callsign="ALPHA-1"/>');
    expect(xml).toContain('<track course="45.0" speed="12.35"/>');
    expect(xml).not.toContain('<remarks>');
  });

  it('시각은 밀리초가 있는 UTC ISO 형식이고 stale 이 뒤에 온다', () => {
    const xml = buildCotEvent(TRACK, AT.getTime());
    const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    const time = attr(xml, 'time');
    const start = attr(xml, 'start');
    const stale = attr(xml, 'stale');
    for (const t of [time, start, stale]) expect(t).toMatch(iso);
    expect(time).toBe('2026-12-14T03:05:09.250Z');
    expect(start).toBe(time);
    expect(Date.parse(stale) - Date.parse(time)).toBe(10_000);

    const custom = buildCotEvent({ ...TRACK, staleS: 30, type: 'a-f-A-M-F-Q' }, AT.getTime());
    expect(Date.parse(attr(custom, 'stale')) - Date.parse(attr(custom, 'time'))).toBe(30_000);
    expect(attr(custom, 'type')).toBe('a-f-A-M-F-Q');
  });

  it('호출부호와 비고의 특수문자를 바꾼다', () => {
    const xml = buildCotEvent({ ...TRACK, callsign: 'A&B "1"', remarks: `<정찰> it's & ok` }, AT.getTime());
    expect(xml).toContain('<contact callsign="A&amp;B &quot;1&quot;"/>');
    expect(xml).toContain('<remarks>&lt;정찰&gt; it&apos;s &amp; ok</remarks>');
  });
});

describe('CotSender', () => {
  it('로컬 UDP 소켓으로 이벤트를 전달한다', async () => {
    const receiver = createSocket('udp4');
    const port = await new Promise<number>((resolve, reject) => {
      receiver.once('error', reject);
      receiver.bind(0, '127.0.0.1', () => resolve(receiver.address().port));
    });
    const sender = new CotSender('127.0.0.1', port);
    try {
      const received = new Promise<string>((resolve) => {
        receiver.once('message', (msg) => resolve(msg.toString('utf8')));
      });
      sender.send(TRACK);
      const xml = await received;
      expect(attr(xml, 'uid')).toBe('GCS-UAV-1');
      expect(xml).toContain('<contact callsign="ALPHA-1"/>');
      expect(xml).toContain('lat="37.5078000"');
    } finally {
      sender.close();
      await new Promise<void>((resolve) => receiver.close(() => resolve()));
    }
    // 닫은 뒤 호출해도 예외가 나오지 않는다.
    expect(() => sender.send(TRACK)).not.toThrow();
    expect(() => sender.close()).not.toThrow();
  });
});
