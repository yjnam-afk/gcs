import { describe, expect, it } from 'vitest';
import { isOwnParam, paramsToCopy } from './paramCopy';
import { profileOf } from './profiles';

describe('기체 설정 맞추기', () => {
  it('기체 번호·보정값·조종기 끝값은 옮기지 않는다', () => {
    for (const n of ['SYSID_THISMAV', 'COMPASS_OFS_X', 'COMPASS_DEV_ID2', 'INS_ACCOFFS_X', 'INS_GYR2OFFS_Z', 'INS_ACC1_CALTEMP', 'AHRS_TRIM_X', 'BATT_VOLT_MULT', 'BATT2_AMP_PERVLT', 'RC3_TRIM', 'STAT_RUNTIME', 'BARO1_GND_PRESS', 'MIS_TOTAL']) expect(isOwnParam(n), n).toBe(true);
    for (const n of ['RTL_ALT', 'WPNAV_SPEED', 'FS_GCS_ENABLE', 'BATT_LOW_VOLT', 'FENCE_RADIUS', 'INS_GYRO_FILTER', 'COMPASS_USE', 'ATC_RAT_RLL_P', 'SERVO1_FUNCTION', 'FLTMODE1']) expect(isOwnParam(n), n).toBe(false);
  });

  it('다르면서 그 기체에도 있는 값만 고른다', () => {
    expect(paramsToCopy(
      { RTL_ALT: 4000, WPNAV_SPEED: 800, SYSID_THISMAV: 1, NEW_ONE: 1, EMPTY: null },
      { RTL_ALT: 3000, WPNAV_SPEED: 800.0000001, SYSID_THISMAV: 2, EMPTY: 3 },
    )).toEqual([{ name: 'RTL_ALT', from: 3000, to: 4000 }]);
  });

  it('속도는 기체에 든 값을 쓰고, 없거나 말이 안 되면 기종 대푯값을 쓴다', () => {
    const info = { vehicleType: 'Quadrotor' };
    expect(profileOf({ info, tuned: { WPNAV_SPEED: 500, RTL_SPEED: 0, LAND_SPEED: 50 } })).toMatchObject({ cruiseMs: 5, returnSpeedMs: 5, descentMs: 1.5 });
    expect(profileOf({ info, tuned: { WPNAV_SPEED: 1200, RTL_SPEED: 900 } })).toMatchObject({ cruiseMs: 12, returnSpeedMs: 9 });
    expect(profileOf({ info, tuned: { WPNAV_SPEED: 0 } }).cruiseMs).toBe(10);
    expect(profileOf({ info }).cruiseMs).toBe(10);
  });
});
