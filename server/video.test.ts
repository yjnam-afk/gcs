import { describe, expect, it } from 'vitest';
import { parseDetection } from './video.ts';

describe('탐지 결과 읽기', () => {
  it('픽셀 좌표를 0~1 비율로 바꾼다', () => {
    const r = parseDetection({
      stream: 'cam1', timestamp: 1700000000.5, frame_width: 1280, frame_height: 720,
      detections: [{ label: 'person', confidence: 0.91, bbox: [128, 72, 640, 360], track_id: 7 }],
    });
    expect(r?.detections[0]).toEqual({ label: 'person', confidence: 0.91, box: [0.1, 0.1, 0.5, 0.5], trackId: 7 });
    expect(r?.timeMs).toBe(1700000000500);
  });
  it('모양이 다른 메시지와 잘못된 상자는 버린다', () => {
    expect(parseDetection({ stream: 'cam1', detections: [] })).toBeNull();
    expect(parseDetection('x')).toBeNull();
    const r = parseDetection({ stream: 'cam1', frame_width: 100, frame_height: 100, detections: [{ label: 'a', bbox: [1, 2] }, null] });
    expect(r?.detections).toHaveLength(0);
  });
});
