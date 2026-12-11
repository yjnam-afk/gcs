import { describe, expect, it } from 'vitest';
import { decodeAll, encode } from './codec.ts';

describe('MAVLink 코덱', () => {
  it('pymavlink 가 만든 HEARTBEAT 패킷과 바이트가 같다', () => {
    // pymavlink(ardupilotmega v2): heartbeat_encode(type=2, autopilot=3, base_mode=81, custom_mode=4, system_status=4), srcSystem=1, srcComponent=1, seq=0
    const expected = PYMAVLINK_HEARTBEAT;
    const ours = encode(
      'HEARTBEAT',
      { custom_mode: 4, type: 2, autopilot: 3, base_mode: 81, system_status: 4, mavlink_version: 3 },
      1, 1, 0,
    );
    expect(Buffer.from(ours).toString('hex')).toBe(expected);
  });

  it('인코딩 → 디코딩 왕복 (잘린 0 바이트 복원, 문자열, 배열 포함)', () => {
    const a = encode('GLOBAL_POSITION_INT',
      { time_boot_ms: 1234, lat: 376584000, lon: 1269780000, alt: 310000, relative_alt: 80000, vx: -120, vy: 340, vz: 0, hdg: 0 },
      7, 1, 42);
    const b = encode('STATUSTEXT', { severity: 4, text: '배터리 낮음 Low battery' }, 7, 1, 43);
    const c = encode('HOME_POSITION', { latitude: 1, longitude: 2, altitude: 3, q: [1, 0, 0, 0] }, 7, 1, 44);
    const joined = new Uint8Array([...a, ...b, ...c]);
    const pk = decodeAll(joined);
    expect(pk.map((p) => p.name)).toEqual(['GLOBAL_POSITION_INT', 'STATUSTEXT', 'HOME_POSITION']);
    expect(pk[0]).toMatchObject({ sysId: 7, compId: 1, seq: 42 });
    expect(pk[0].fields).toMatchObject({ lat: 376584000, lon: 1269780000, relative_alt: 80000, vx: -120, vy: 340, hdg: 0 });
    expect(pk[1].fields.text).toBe('배터리 낮음 Low battery');
    expect(pk[2].fields.q).toEqual([1, 0, 0, 0]);
  });

  it('CRC가 틀린 패킷은 버린다', () => {
    const a = encode('ATTITUDE', { time_boot_ms: 1, roll: 0.1, pitch: -0.2, yaw: 1.5 }, 1, 1, 0);
    a[12] ^= 0xff;
    expect(decodeAll(a)).toHaveLength(0);
  });
});

const PYMAVLINK_HEARTBEAT = 'fd0900000001010000000400000002035104037bae';
