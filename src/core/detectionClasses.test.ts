import { describe, expect, it } from 'vitest';
import { classifyDetection, newSightings, SIGHTING_QUIET_MS, summarizeDetections } from './detectionClasses';
import type { DetectionResult } from './types';

const result = (...items: Array<[string, number]>): DetectionResult => ({
  stream: 'cam1', timeMs: 0, stale: false,
  detections: items.map(([label, confidence], i) => ({ label, confidence, box: [0, 0, 0.1, 0.1], trackId: i })),
});

describe('탐지 분류', () => {
  it('사내 정찰 모델과 범용 모델의 이름을 풀고, 모르는 이름은 그대로 둔다', () => {
    expect(classifyDetection('mil-tank')).toEqual({ name: '군용 전차', category: 'military' });
    expect(classifyDetection('Helicopter').category).toBe('aircraft');
    expect(classifyDetection('car').name).toBe('승용차');
    expect(classifyDetection('zebra')).toEqual({ name: 'zebra', category: 'other' });
  });

  it('중요한 것부터 센다', () => {
    expect(summarizeDetections(result(['civil-car', 0.9], ['person', 0.8], ['mil-tank', 0.7], ['mil-tank', 0.6], ['civil-car', 0.5]).detections))
      .toBe('군용 전차 2 · 사람 1 · 승용차 2');
  });

  it('군용·항공기만 알리고, 계속 보이는 동안에는 되풀이하지 않는다', () => {
    const seen = new Map<string, number>();
    const first = newSightings(seen, result(['mil-tank', 0.9], ['mil-tank', 0.7], ['civil-car', 0.9], ['person', 0.9], ['mil-jeep', 0.3]), 1000);
    expect(first).toEqual([{ label: 'mil-tank', name: '군용 전차', category: 'military', count: 2, confidence: 0.9 }]);
    expect(newSightings(seen, result(['mil-tank', 0.9]), 20_000)).toEqual([]);
    expect(newSightings(seen, result(['mil-tank', 0.9]), 45_000)).toEqual([]); // 계속 보이는 중
    expect(newSightings(seen, result(['mil-tank', 0.9], ['helicopter', 0.8]), 50_000).map((s) => s.name)).toEqual(['헬기']);
    expect(newSightings(seen, result(['mil-tank', 0.9]), 50_000 + SIGHTING_QUIET_MS + 1).map((s) => s.name)).toEqual(['군용 전차']);
  });
});
