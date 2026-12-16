/**
 * 기준 기체의 설정을 같은 기종의 다른 기체에 맞추기.
 * 기체마다 달라야 하는 값(기체 번호 · 센서 보정 · 조종기 끝값 · 장치 식별 번호 · 기록)은 절대 옮기지 않는다:
 * 남의 나침반·가속도계 보정값이 들어가면 기체가 기울거나 돌아 버린다.
 */
export type ParamSet = Record<string, number | null>;

const OWN: RegExp[] = [
  /^(SYSID_|MAV_SYSID|MAV_GCS_SYSID)/, // 기체 번호
  /^COMPASS_(OFS|DIA|ODI|MOT|DEV_ID|PRIO|SCALE|DEC)/, /^AHRS_TRIM/,
  /^INS_(ACC(?!EL_FILTER)|GYR(?!O_FILTER|O_RATE)|TCAL)/, /^INS\d_/,
  /^BARO\d*_(GND|DEVID|ALT_OFFSET|FIELD)/, /^ARSPD\d*_(OFFSET|RATIO|DEVID)/,
  /^BATT\d*_(VOLT_MULT|AMP_PERVLT|AMP_OFFSET|SERIAL_NUM)/,
  /^RC\d+_(MIN|MAX|TRIM)$/, /^SERVO\d+_(MIN|MAX|TRIM)$/, /^MOT_THST_HOVER$/, /^MOT_HOVER/,
  /_(NODEID|CAN_NODEID|NODE|DEVID|DEV_ID|DEV_ID\d|MACADDR\d*|SERIAL_NUM)$/, /^GPS\d*_CAN_NODEID/, /^NET_(IPADDR|MACADDR|GWADDR)/,
  /^STAT_/, /^(MIS|FENCE|RALLY)_TOTAL$/, /FORMAT_VERSION$/,
];

/** 기체마다 따로 가져야 하는 값인가 */
export const isOwnParam = (name: string): boolean => OWN.some((re) => re.test(name));

const same = (a: number, b: number): boolean => Math.abs(a - b) <= Math.max(1e-6, Math.abs(b) * 1e-5);

/** target 에 써야 할 값들 (기준과 다르고, 기체 고유값이 아니고, 그 기체에도 있는 이름만) */
export function paramsToCopy(base: ParamSet, target: ParamSet): Array<{ name: string; from: number; to: number }> {
  return Object.keys(base).sort().flatMap((name) => {
    const to = base[name];
    const from = target[name];
    if (to === null || from === null || from === undefined || isOwnParam(name) || same(from, to)) return [];
    return [{ name, from, to }];
  });
}
