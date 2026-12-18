/**
 * 기상 예보 (바람·돌풍·비·시정). Open-Meteo 예보 API 를 서버가 대신 받아 온다 (열쇠 없음, https://open-meteo.com · CC BY 4.0).
 * 운용 위치가 밖으로 나가므로 좌표는 0.05° (약 5 km) 칸으로 뭉개서 보낸다. 10분 동안은 다시 묻지 않는다.
 * 못 받으면 null: 지어낸 값을 내지 않는다.
 */
export interface Weather {
  source: string;
  /** 예보 기준 시각 (현지) */
  at: string;
  tempC: number;
  rainMm: number;
  cloudPct: number;
  /** 지상 10 m 바람 */
  windMs: number;
  /** 바람이 불어오는 쪽 (도, 북 0) */
  windFromDeg: number;
  gustMs: number;
  /** 80 m · 120 m 높이의 바람 (지금 시각) */
  wind80Ms: number | null;
  wind120Ms: number | null;
  visibilityM: number | null;
  /** 쌓인 눈 (m). 자료에 없으면 null */
  snowDepthM: number | null;
  /** 앞으로 몇 시간 */
  next: Array<{ time: string; wind80Ms: number; gustMs: number; rainMm: number; rainPct: number }>;
}

const KEEP_MS = 10 * 60_000;
const cache = new Map<string, { at: number; value: Promise<Weather | null> }>();

async function ask(lon: number, lat: number): Promise<Weather | null> {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(2)}&longitude=${lon.toFixed(2)}`
    + '&current=temperature_2m,precipitation,cloud_cover,wind_speed_10m,wind_direction_10m,wind_gusts_10m,snow_depth'
    + '&hourly=wind_speed_80m,wind_speed_120m,wind_gusts_10m,precipitation,precipitation_probability,visibility'
    + '&forecast_hours=6&wind_speed_unit=ms&timezone=Asia%2FSeoul';
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'gcs-client' }, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return null;
    const j = await r.json() as { current?: Record<string, number | string>; hourly?: Record<string, Array<number | string>> };
    const c = j.current, hr = j.hourly;
    if (!c || typeof c.wind_speed_10m !== 'number') return null;
    const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const times = (hr?.time ?? []) as string[];
    return {
      source: 'Open-Meteo (CC BY 4.0)', at: String(c.time ?? ''),
      tempC: n(c.temperature_2m) ?? 0, rainMm: n(c.precipitation) ?? 0, cloudPct: n(c.cloud_cover) ?? 0,
      windMs: c.wind_speed_10m, windFromDeg: n(c.wind_direction_10m) ?? 0, gustMs: n(c.wind_gusts_10m) ?? c.wind_speed_10m,
      wind80Ms: n(hr?.wind_speed_80m?.[0]), wind120Ms: n(hr?.wind_speed_120m?.[0]), visibilityM: n(hr?.visibility?.[0]), snowDepthM: n(c.snow_depth),
      next: times.map((time, i) => ({
        time, wind80Ms: n(hr?.wind_speed_80m?.[i]) ?? 0, gustMs: n(hr?.wind_gusts_10m?.[i]) ?? 0, rainMm: n(hr?.precipitation?.[i]) ?? 0, rainPct: n(hr?.precipitation_probability?.[i]) ?? 0,
      })),
    };
  } catch {
    return null;
  }
}

export function weatherAt(lon: number, lat: number): Promise<Weather | null> {
  const cx = Math.round(lon * 20) / 20, cy = Math.round(lat * 20) / 20;
  const key = `${cx}_${cy}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.value;
  const value = ask(cx, cy);
  cache.set(key, { at: Date.now(), value });
  // 못 받은 것은 붙잡아 두지 않는다 (다음에 다시 묻는다)
  void value.then((w) => { if (!w && cache.get(key)?.value === value) cache.delete(key); });
  if (cache.size > 200) cache.delete(cache.keys().next().value as string);
  return value;
}
