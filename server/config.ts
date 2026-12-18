import type { HomePosition } from '../src/core/types.ts';
import { hostname } from 'node:os';
import { loadVideoConfig, type VideoConfig } from './video.ts';

export interface ServerConfig {
  udpPort: number;
  udpBind: string;
  gcsSysId: number;
  /** 내장 시뮬레이션 기체를 함께 띄울지 */
  sim: boolean;
  /** 내장 시뮬레이션 기체 대수 (System ID 1부터) */
  simCount: number;
  simHome: HomePosition;
  simHeadingDeg: number;
  /** 시뮬레이션 기체 종류 (대수보다 적으면 돌아가며 쓴다) */
  simTypes: SimKind[];
  /** 공간분석 서버(terrain_engine) 주소. 비어 있으면 연동하지 않는다 */
  terrainEngineUrl: string;
  /** 공간분석 서버에 등록된 지역 이름 */
  terrainRegion: string;
  video: VideoConfig;
  /** 이 서버를 부를 때 써도 되는 이름들. IP 주소·localhost·이 컴퓨터 이름은 늘 되고, 도메인으로 쓰려면 GCS_HOSTS 에 적는다 */
  hosts: string[];
  /** 접속해 들어갈 MAVLink TCP 주소들 (GCS_TCP=호스트:포트,호스트:포트) */
  tcp: Array<{ host: string; port: number }>;
  /** 화면에서 고른 연결(시리얼 포트 · RTK 보정 서비스)을 기억할 파일. 빈 문자열이면 기억하지 않는다 */
  linksFile: string;
  /** 비행 기록(.tlog) 폴더. 빈 문자열이면 남기지 않는다 */
  tlogDir: string;
}

export type SimKind = 'quad' | 'hexa' | 'vtol';

/**
 * 내장 시뮬레이터 출발 지점: 김천드론자격센터 활주로 가운데 (고도는 화면 쪽에서 지면에 맞춘다).
 * 초경량비행장치 비행공역 UA 63(김천) 안이고, 둘레 8 km 에 막는 공역(비행금지·제한·관제권)이 없다.
 * 전에 쓰던 광나루 모형 비행장(37.5474, 127.1192)은 500 m 밖이 바로 R75 비행제한구역이라 임무를 시험할 수 없었다. 도심 한가운데(영등포)에서 시작하면 높은 건물에 둘러싸여 뜨자마자 멈추고, 임무마다 높이 상한에 걸렸다.
 * 다른 곳에서 시작하려면 GCS_SIM_LAT / GCS_SIM_LON 환경 변수로 바꾼다. (예: 여의도 한강공원 37.5283, 126.9327)
 * simHeadingDeg 는 여러 대를 늘어놓는 방향 (활주로 방향)
 */
const SIM_HOME: HomePosition = { latDeg: 36.17582, lonDeg: 128.16238, altMslM: 0 };
const SIM_HEADING_DEG = 118;

export function loadConfig(env: NodeJS.ProcessEnv, sim: boolean, simCount = 1): ServerConfig {
  const numberOr = (value: string | undefined, fallback: number): number => {
    const parsed = Number(value);
    return value !== undefined && value !== '' && Number.isFinite(parsed) ? parsed : fallback;
  };
  return {
    udpPort: numberOr(env.GCS_UDP_PORT, 14550),
    udpBind: env.GCS_UDP_BIND || '0.0.0.0',
    gcsSysId: numberOr(env.GCS_SYSID, 255),
    sim: sim || env.GCS_SIM === '1',
    simCount: Math.max(1, Math.min(30, Math.round(numberOr(env.GCS_SIM_COUNT, simCount)))),
    simTypes: ((): SimKind[] => {
      const list = (env.GCS_SIM_TYPES ?? 'quad,hexa,vtol').split(',').map((t) => t.trim())
        .filter((t): t is SimKind => t === 'quad' || t === 'hexa' || t === 'vtol');
      return list.length ? list : ['quad'];
    })(),
    terrainEngineUrl: (env.GCS_TERRAIN_ENGINE_URL ?? '').replace(/\/+$/, ''),
    terrainRegion: env.GCS_TERRAIN_REGION ?? '',
    video: loadVideoConfig(env),
    hosts: ['localhost', hostname(), `${hostname()}.local`, ...(env.GCS_HOSTS ?? '').split(',')].map((h) => h.trim().toLowerCase()).filter(Boolean),
    tcp: (env.GCS_TCP ?? '').split(',').map((t) => t.trim()).filter(Boolean).map((t) => {
      const at = t.lastIndexOf(':');
      return { host: at > 0 ? t.slice(0, at) : '127.0.0.1', port: Number(at >= 0 ? t.slice(at + 1) : t) };
    }).filter((t) => t.port > 0 && t.port < 65536),
    linksFile: env.GCS_LINKS_FILE ?? 'links.json',
    // 실기체·SITL 은 늘 기록한다. 내장 시뮬레이션만 돌릴 때는 디스크를 채우지 않게 끈다 (GCS_TLOG=1 로 켠다)
    tlogDir: env.GCS_TLOG === '0' || ((sim || env.GCS_SIM === '1') && env.GCS_TLOG !== '1') ? '' : (env.GCS_TLOG_DIR || 'flightlogs'),
    simHeadingDeg: numberOr(env.GCS_SIM_HEADING, SIM_HEADING_DEG),
    simHome: {
      latDeg: numberOr(env.GCS_SIM_LAT, SIM_HOME.latDeg),
      lonDeg: numberOr(env.GCS_SIM_LON, SIM_HOME.lonDeg),
      altMslM: numberOr(env.GCS_SIM_ALT, SIM_HOME.altMslM),
    },
  };
}
