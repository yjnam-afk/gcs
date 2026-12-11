/**
 * 영상 탐지 모델의 분류 이름 풀이.
 * 사내 정찰 모델(models/best.pt, YOLOv8s 기반)의 11개 분류와, 범용 모델(yolov8n, COCO)에서 정찰에 쓰는 분류를 안다.
 * 모르는 이름은 그대로 보여 준다.
 */
import type { DetectionResult } from './types';

export type DetectionCategory = 'military' | 'aircraft' | 'person' | 'civil' | 'other';

export interface DetectionClass {
  name: string;
  category: DetectionCategory;
}

const CLASSES: Record<string, DetectionClass> = {
  // 사내 정찰 모델
  'mil-tank': { name: '군용 전차', category: 'military' },
  'mil-truck': { name: '군용 트럭', category: 'military' },
  'mil-jeep': { name: '군용 지프', category: 'military' },
  'mil-hmv': { name: '군용 험비', category: 'military' },
  'mil-aircraft': { name: '군용 항공기', category: 'military' },
  helicopter: { name: '헬기', category: 'aircraft' },
  'civil-aircraft': { name: '민간 항공기', category: 'aircraft' },
  'civil-car': { name: '승용차', category: 'civil' },
  'civil-bus': { name: '버스', category: 'civil' },
  'civil-truck': { name: '트럭', category: 'civil' },
  person: { name: '사람', category: 'person' },
  // 범용 모델 (COCO)
  car: { name: '승용차', category: 'civil' },
  bus: { name: '버스', category: 'civil' },
  truck: { name: '트럭', category: 'civil' },
  motorcycle: { name: '오토바이', category: 'civil' },
  bicycle: { name: '자전거', category: 'civil' },
  boat: { name: '배', category: 'civil' },
  airplane: { name: '항공기', category: 'aircraft' },
};

/** 화면 표시색: 군용은 붉게, 항공기는 주황, 사람은 노랑, 민간은 하늘색 */
export const CATEGORY_COLOR: Record<DetectionCategory, string> = {
  military: '#ff4b5c',
  aircraft: '#ffb347',
  person: '#ffe066',
  civil: '#38dcff',
  other: '#b8c4d4',
};

export function classifyDetection(label: string): DetectionClass {
  return CLASSES[label.trim().toLowerCase()] ?? { name: label, category: 'other' };
}

const ORDER: DetectionCategory[] = ['military', 'aircraft', 'person', 'civil', 'other'];

/** "군용 전차 2 · 사람 1" 처럼 중요한 것부터 센다 */
export function summarizeDetections(detections: DetectionResult['detections']): string {
  const counts = new Map<string, { n: number; rank: number }>();
  for (const d of detections) {
    const c = classifyDetection(d.label);
    const cur = counts.get(c.name) ?? { n: 0, rank: ORDER.indexOf(c.category) };
    cur.n += 1;
    counts.set(c.name, cur);
  }
  return [...counts.entries()]
    .sort((a, b) => a[1].rank - b[1].rank || b[1].n - a[1].n)
    .map(([name, v]) => `${name} ${v.n}`)
    .join(' · ');
}

/** 같은 종류를 다시 알리기까지 두는 시간 (계속 보이는 표적을 되풀이해 알리지 않는다) */
export const SIGHTING_QUIET_MS = 30_000;
/** 이 신뢰도 이상만 알린다 (잘못 잡은 것으로 운용자를 놀라게 하지 않게) */
export const SIGHTING_MIN_CONFIDENCE = 0.5;

export interface Sighting {
  label: string;
  name: string;
  category: DetectionCategory;
  count: number;
  confidence: number;
}

/**
 * 새로 알릴 표적 (군용, 항공기). lastSeen 은 종류별로 마지막으로 본 시각이며 이 함수가 갱신한다.
 * 계속 보이는 동안에는 다시 알리지 않고, 안 보인 지 SIGHTING_QUIET_MS 가 지난 뒤 다시 보이면 알린다.
 */
export function newSightings(lastSeen: Map<string, number>, result: DetectionResult, nowMs: number): Sighting[] {
  const best = new Map<string, Sighting>();
  for (const d of result.detections) {
    if (d.confidence < SIGHTING_MIN_CONFIDENCE) continue;
    const c = classifyDetection(d.label);
    if (c.category !== 'military' && c.category !== 'aircraft') continue;
    const key = d.label.trim().toLowerCase();
    const cur = best.get(key);
    if (cur) {
      cur.count += 1;
      cur.confidence = Math.max(cur.confidence, d.confidence);
    } else {
      best.set(key, { label: key, name: c.name, category: c.category, count: 1, confidence: d.confidence });
    }
  }
  const out: Sighting[] = [];
  for (const [key, s] of best) {
    const before = lastSeen.get(key);
    if (before === undefined || nowMs - before > SIGHTING_QUIET_MS) out.push(s);
    lastSeen.set(key, nowMs);
  }
  return out.sort((a, b) => ORDER.indexOf(a.category) - ORDER.indexOf(b.category));
}
