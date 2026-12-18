/**
 * 이 GCS가 쓰는 MAVLink 메시지 정의 (common 방언의 부분집합).
 * 필드는 전송 순서(크기순 정렬 + 확장 필드)이며 pymavlink 의 정의와 대조해 확인했다.
 * 형식: "이름:타입" 또는 "이름:타입[길이]"
 */

export type FieldType = 'u8' | 'i8' | 'u16' | 'i16' | 'u32' | 'i32' | 'u64' | 'f32' | 'char';

export interface FieldDef {
  name: string;
  type: FieldType;
  /** 배열 길이. 배열이 아니면 0 */
  count: number;
  offset: number;
}

export interface MessageDef {
  id: number;
  name: string;
  crcExtra: number;
  fields: FieldDef[];
  /** 확장 필드까지 포함한 전체 페이로드 길이 */
  length: number;
}

const SIZE: Record<FieldType, number> = { u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, u64: 8, f32: 4, char: 1 };

const RAW: Array<[number, string, number, string]> = [
  [0, 'HEARTBEAT', 50, 'custom_mode:u32 type:u8 autopilot:u8 base_mode:u8 system_status:u8 mavlink_version:u8'],
  [1, 'SYS_STATUS', 124,
    'onboard_control_sensors_present:u32 onboard_control_sensors_enabled:u32 onboard_control_sensors_health:u32 load:u16 voltage_battery:u16 current_battery:i16 drop_rate_comm:u16 errors_comm:u16 errors_count1:u16 errors_count2:u16 errors_count3:u16 errors_count4:u16 battery_remaining:i8 onboard_control_sensors_present_extended:u32 onboard_control_sensors_enabled_extended:u32 onboard_control_sensors_health_extended:u32'],
  [11, 'SET_MODE', 89, 'custom_mode:u32 target_system:u8 base_mode:u8'],
  [20, 'PARAM_REQUEST_READ', 214, 'param_index:i16 target_system:u8 target_component:u8 param_id:char[16]'],
  [21, 'PARAM_REQUEST_LIST', 159, 'target_system:u8 target_component:u8'],
  [22, 'PARAM_VALUE', 220, 'param_value:f32 param_count:u16 param_index:u16 param_id:char[16] param_type:u8'],
  [23, 'PARAM_SET', 168, 'param_value:f32 target_system:u8 target_component:u8 param_id:char[16] param_type:u8'],
  [24, 'GPS_RAW_INT', 24,
    'time_usec:u64 lat:i32 lon:i32 alt:i32 eph:u16 epv:u16 vel:u16 cog:u16 fix_type:u8 satellites_visible:u8 alt_ellipsoid:i32 h_acc:u32 v_acc:u32 vel_acc:u32 hdg_acc:u32 yaw:u16'],
  [30, 'ATTITUDE', 39, 'time_boot_ms:u32 roll:f32 pitch:f32 yaw:f32 rollspeed:f32 pitchspeed:f32 yawspeed:f32'],
  [33, 'GLOBAL_POSITION_INT', 104,
    'time_boot_ms:u32 lat:i32 lon:i32 alt:i32 relative_alt:i32 vx:i16 vy:i16 vz:i16 hdg:u16'],
  [40, 'MISSION_REQUEST', 230, 'seq:u16 target_system:u8 target_component:u8 mission_type:u8'],
  [42, 'MISSION_CURRENT', 28, 'seq:u16 total:u16 mission_state:u8 mission_mode:u8'],
  [43, 'MISSION_REQUEST_LIST', 132, 'target_system:u8 target_component:u8 mission_type:u8'],
  [44, 'MISSION_COUNT', 221, 'count:u16 target_system:u8 target_component:u8 mission_type:u8'],
  [46, 'MISSION_ITEM_REACHED', 11, 'seq:u16'],
  [47, 'MISSION_ACK', 153, 'target_system:u8 target_component:u8 type:u8 mission_type:u8'],
  [51, 'MISSION_REQUEST_INT', 196, 'seq:u16 target_system:u8 target_component:u8 mission_type:u8'],
  [65, 'RC_CHANNELS', 118, 'time_boot_ms:u32 chan_raw:u16[18] chancount:u8 rssi:u8'],
  [73, 'MISSION_ITEM_INT', 38,
    'param1:f32 param2:f32 param3:f32 param4:f32 x:i32 y:i32 z:f32 seq:u16 command:u16 target_system:u8 target_component:u8 frame:u8 current:u8 autocontinue:u8 mission_type:u8'],
  [74, 'VFR_HUD', 20, 'airspeed:f32 groundspeed:f32 alt:f32 climb:f32 heading:i16 throttle:u16'],
  [75, 'COMMAND_INT', 158,
    'param1:f32 param2:f32 param3:f32 param4:f32 x:i32 y:i32 z:f32 command:u16 target_system:u8 target_component:u8 frame:u8 current:u8 autocontinue:u8'],
  [76, 'COMMAND_LONG', 152,
    'param1:f32 param2:f32 param3:f32 param4:f32 param5:f32 param6:f32 param7:f32 command:u16 target_system:u8 target_component:u8 confirmation:u8'],
  [77, 'COMMAND_ACK', 143, 'command:u16 result:u8 progress:u8 result_param2:i32 target_system:u8 target_component:u8'],
  [84, 'SET_POSITION_TARGET_LOCAL_NED', 143,
    'time_boot_ms:u32 x:f32 y:f32 z:f32 vx:f32 vy:f32 vz:f32 afx:f32 afy:f32 afz:f32 yaw:f32 yaw_rate:f32 type_mask:u16 target_system:u8 target_component:u8 coordinate_frame:u8'],
  [109, 'RADIO_STATUS', 185, 'rxerrors:u16 fixed:u16 rssi:u8 remrssi:u8 txbuf:u8 noise:u8 remnoise:u8'],
  [168, 'WIND', 1, 'direction:f32 speed:f32 speed_z:f32'],
  [191, 'MAG_CAL_PROGRESS', 92, 'direction_x:f32 direction_y:f32 direction_z:f32 compass_id:u8 cal_mask:u8 cal_status:u8 attempt:u8 completion_pct:u8 completion_mask:u8[10]'],
  [192, 'MAG_CAL_REPORT', 36,
    'fitness:f32 ofs_x:f32 ofs_y:f32 ofs_z:f32 diag_x:f32 diag_y:f32 diag_z:f32 offdiag_x:f32 offdiag_y:f32 offdiag_z:f32 compass_id:u8 cal_mask:u8 cal_status:u8 autosaved:u8 orientation_confidence:f32 old_orientation:u8 new_orientation:u8 scale_factor:f32'],
  [241, 'VIBRATION', 90, 'time_usec:u64 vibration_x:f32 vibration_y:f32 vibration_z:f32 clipping_0:u32 clipping_1:u32 clipping_2:u32'],
  [233, 'GPS_RTCM_DATA', 35, 'flags:u8 len:u8 data:u8[180]'],
  [242, 'HOME_POSITION', 104,
    'latitude:i32 longitude:i32 altitude:i32 x:f32 y:f32 z:f32 q:f32[4] approach_x:f32 approach_y:f32 approach_z:f32 time_usec:u64'],
  [245, 'EXTENDED_SYS_STATE', 130, 'vtol_state:u8 landed_state:u8'],
  [246, 'ADSB_VEHICLE', 184,
    'ICAO_address:u32 lat:i32 lon:i32 altitude:i32 heading:u16 hor_velocity:u16 ver_velocity:i16 flags:u16 squawk:u16 altitude_type:u8 callsign:char[9] emitter_type:u8 tslc:u8'],
  [253, 'STATUSTEXT', 83, 'severity:u8 text:char[50] id:u16 chunk_seq:u8'],
];

function build(): { byId: Map<number, MessageDef>; byName: Map<string, MessageDef> } {
  const byId = new Map<number, MessageDef>();
  const byName = new Map<string, MessageDef>();
  for (const [id, name, crcExtra, spec] of RAW) {
    let offset = 0;
    const fields: FieldDef[] = spec.split(' ').map((token) => {
      const m = /^(\w+):(\w+)(?:\[(\d+)\])?$/.exec(token);
      if (!m) throw new Error(`잘못된 필드 정의: ${name} ${token}`);
      const type = m[2] as FieldType;
      const count = m[3] ? Number(m[3]) : 0;
      const def: FieldDef = { name: m[1], type, count, offset };
      offset += SIZE[type] * (count || 1);
      return def;
    });
    const def: MessageDef = { id, name, crcExtra, fields, length: offset };
    byId.set(id, def);
    byName.set(name, def);
  }
  return { byId, byName };
}

export const MESSAGES = build();
export const FIELD_SIZE = SIZE;

/** 자주 쓰는 MAVLink 상수 */
export const MAV = {
  CMD: {
    NAV_WAYPOINT: 16,
    NAV_RETURN_TO_LAUNCH: 20,
    NAV_LAND: 21,
    NAV_TAKEOFF: 22,
    DO_SET_MODE: 176,
    DO_JUMP: 177,
    DO_REPOSITION: 192,
    DO_CHANGE_SPEED: 178,
    NAV_PAYLOAD_PLACE: 94,
    DO_SET_RELAY: 181,
    DO_SET_SERVO: 183,
    DO_GO_AROUND: 191,
    DO_SET_ROI_LOCATION: 195,
    DO_SET_ROI_NONE: 197,
    DO_DIGICAM_CONTROL: 203,
    DO_MOUNT_CONTROL: 205,
    DO_MOTOR_TEST: 209,
    DO_GRIPPER: 211,
    DO_SET_MISSION_CURRENT: 224,
    PREFLIGHT_CALIBRATION: 241,
    PREFLIGHT_REBOOT_SHUTDOWN: 246,
    SET_CAMERA_ZOOM: 531,
    DO_GIMBAL_MANAGER_PITCHYAW: 1000,
    IMAGE_START_CAPTURE: 2000,
    VIDEO_START_CAPTURE: 2500,
    VIDEO_STOP_CAPTURE: 2501,
    DO_VTOL_TRANSITION: 3000,
    DO_START_MAG_CAL: 42424,
    ACCELCAL_VEHICLE_POS: 42429,
    DO_ACCEPT_MAG_CAL: 42425,
    DO_CANCEL_MAG_CAL: 42426,
    MISSION_START: 300,
    COMPONENT_ARM_DISARM: 400,
    SET_MESSAGE_INTERVAL: 511,
    REQUEST_MESSAGE: 512,
  },
  RESULT: { ACCEPTED: 0, TEMPORARILY_REJECTED: 1, DENIED: 2, UNSUPPORTED: 3, FAILED: 4, IN_PROGRESS: 5 },
  FRAME: { GLOBAL: 0, MISSION: 2, GLOBAL_RELATIVE_ALT: 3, GLOBAL_RELATIVE_ALT_INT: 6 },
  AUTOPILOT: { GENERIC: 0, ARDUPILOTMEGA: 3, INVALID: 8, PX4: 12 },
  TYPE: { FIXED_WING: 1, QUADROTOR: 2, GCS: 6, HEXAROTOR: 13, OCTOROTOR: 14 },
  MODE_FLAG: { CUSTOM_MODE_ENABLED: 1, SAFETY_ARMED: 128 },
  STATE: { STANDBY: 3, ACTIVE: 4, CRITICAL: 5 },
  COMP: { AUTOPILOT1: 1, MISSIONPLANNER: 190 },
} as const;
