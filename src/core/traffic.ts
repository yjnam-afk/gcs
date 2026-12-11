/**
 * 주변 비행체와 피아 식별.
 * GCS 가 아는 것은 "신호를 보내는 비행체"(ADS-B 등)와 "외부 탐지 장비가 알려 준 것"뿐이다.
 * 아무 신호도 없고 탐지 장비에도 안 잡힌 비행체는 여기에 나타나지 않는다.
 */
import { distanceM } from './geo';
import type { GeoPoint, TrafficContact } from './types';

/** friendly = 등록한 아군, identified = 신원 신호는 있으나 등록되지 않음, unknown = 신원 신호 없음 */
export type Identity = 'friendly' | 'identified' | 'unknown';

export const IDENTITY_LABEL: Record<Identity, string> = { friendly: '아군', identified: '식별', unknown: '미확인' };

/** 이보다 오래 소식이 없으면 목록에서 지운다 */
export const TRAFFIC_EXPIRE_MS = 15_000;

function key(text: string): string {
  return text.trim().toUpperCase();
}

export function identify(contact: TrafficContact, friends: string[]): Identity {
  const names = new Set(friends.map(key));
  if (names.has(key(contact.id)) || (contact.callsign && names.has(key(contact.callsign)))) return 'friendly';
  // 외부 탐지 장비가 본 것은 신원 신호가 아니라 "무언가 있다"는 뜻이다
  if (contact.source === 'sensor' || !contact.callsign.trim()) return 'unknown';
  return 'identified';
}

export function contactName(contact: TrafficContact): string {
  return contact.callsign.trim() || contact.id;
}

export type Proximity = 'none' | 'warning' | 'emergency';

/** 근접 기준 (수평·수직을 둘 다 만족해야 한다). 미확인은 의도를 모르므로 더 일찍 알린다 */
export const PROXIMITY: Record<Identity, { warn: [number, number]; emergency: [number, number] }> = {
  friendly: { warn: [80, 30], emergency: [30, 15] },
  identified: { warn: [1000, 150], emergency: [300, 60] },
  unknown: { warn: [1500, 200], emergency: [400, 80] },
};

export interface ProximityState {
  horizontalM: number;
  verticalM: number;
  level: Proximity;
}

export function proximity(own: GeoPoint & { altMslM: number }, contact: TrafficContact, identity: Identity): ProximityState {
  const horizontalM = distanceM(own, contact);
  const verticalM = Math.abs(own.altMslM - contact.altMslM);
  const limit = PROXIMITY[identity];
  const within = ([h, v]: [number, number]): boolean => horizontalM < h && verticalM < v;
  return { horizontalM, verticalM, level: within(limit.emergency) ? 'emergency' : within(limit.warn) ? 'warning' : 'none' };
}
