/** 기상 예보: 서버(/twin/weather)가 받아 온 것을 쓴다. 못 받으면 null 이고, 화면은 "모름"으로 둔다 */
import type { GeoPoint } from './types';

export interface Weather {
  source: string; at: string; tempC: number; rainMm: number; cloudPct: number;
  windMs: number; windFromDeg: number; gustMs: number; wind80Ms: number | null; wind120Ms: number | null; visibilityM: number | null;
  /** 쌓인 눈 (m) */
  snowDepthM?: number | null;
  next: Array<{ time: string; wind80Ms: number; gustMs: number; rainMm: number; rainPct: number }>;
}

/** 돌풍이 이만큼이면 주의 · 위험으로 알린다 (작은 멀티콥터 기준으로 정한 값. 기체 설명서의 한계가 우선이다) */
export const GUST_WARN_MS = 10;
export const GUST_BAD_MS = 15;
export const weatherLevel = (w: Weather): 'ok' | 'warn' | 'bad' => (w.gustMs >= GUST_BAD_MS || w.rainMm >= 1 ? 'bad' : w.gustMs >= GUST_WARN_MS || w.rainMm > 0 || (w.visibilityM !== null && w.visibilityM < 1500) ? 'warn' : 'ok');

const COMPASS = ['북', '북동', '동', '남동', '남', '남서', '서', '북서'];
export const fromName = (deg: number): string => COMPASS[Math.round((((deg % 360) + 360) % 360) / 45) % 8];

/** 한 줄 요약 */
export function weatherLine(w: Weather): string {
  const parts = [`${fromName(w.windFromDeg)}풍 ${w.windMs.toFixed(0)} m/s`, `돌풍 ${w.gustMs.toFixed(0)} m/s`];
  if (w.wind80Ms !== null) parts.push(`80 m 높이 ${w.wind80Ms.toFixed(0)} m/s`);
  if (w.rainMm > 0) parts.push(`비 ${w.rainMm.toFixed(1)} mm`);
  if (w.visibilityM !== null && w.visibilityM < 5000) parts.push(`시정 ${(w.visibilityM / 1000).toFixed(1)} km`);
  if ((w.snowDepthM ?? 0) >= 0.01) parts.push(`적설 ${Math.round((w.snowDepthM ?? 0) * 100)} cm`);
  return parts.join(' · ');
}

const KEEP_MS = 10 * 60_000;
const cache = new Map<string, { at: number; value: Promise<Weather | null> }>();
export function weatherAround(p: GeoPoint): Promise<Weather | null> {
  const key = `${Math.round(p.lonDeg * 20)}_${Math.round(p.latDeg * 20)}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.value;
  const value = fetch(`/twin/weather?lon=${p.lonDeg.toFixed(2)}&lat=${p.latDeg.toFixed(2)}`)
    .then((r) => (r.ok ? (r.json() as Promise<{ weather: Weather | null }>).then((j) => j.weather) : null))
    .catch(() => null);
  cache.set(key, { at: Date.now(), value });
  void value.then((w) => { if (!w && cache.get(key)?.value === value) cache.delete(key); });
  return value;
}
