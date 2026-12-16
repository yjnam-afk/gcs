import { describe, expect, it } from 'vitest';
import type { Mission, MissionItem } from '../core/types';
import { detectMissionFile, fromKml, fromQgcPlan, fromWaypoints, toQgcPlan, toWaypoints } from './files';

const HOME = { latDeg: 37.512, lonDeg: 127.059, altMslM: 38 };

/** 이륙, 경로점, 반복(3회·계속), 착륙, 복귀가 모두 든 임무 */
const sample: Mission = {
  createdAtMs: 1,
  name: '시험 임무',
  items: [
    { kind: 'TAKEOFF', latDeg: 37.512, lonDeg: 127.059, altRelM: 30 },
    { kind: 'WAYPOINT', latDeg: 37.5131234, lonDeg: 127.0591234, altRelM: 50 },
    { kind: 'WAYPOINT', latDeg: 37.5137654, lonDeg: 127.0604321, altRelM: 62.5 },
    { kind: 'WAYPOINT', latDeg: 37.5121111, lonDeg: 127.0612222, altRelM: 45 },
    { kind: 'JUMP', latDeg: 0, lonDeg: 0, altRelM: 0, jumpTo: 1, repeat: 3 },
    { kind: 'WAYPOINT', latDeg: 37.5115, lonDeg: 127.0585, altRelM: 40 },
    { kind: 'LAND', latDeg: 37.5116, lonDeg: 127.0586, altRelM: 0 },
    { kind: 'WAYPOINT', latDeg: -33.8567844, lonDeg: -151.2152967, altRelM: 20 },
    { kind: 'JUMP', latDeg: 0, lonDeg: 0, altRelM: 0, jumpTo: 5, repeat: -1 },
    { kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 },
  ],
};

function expectSameItems(got: MissionItem[], want: MissionItem[]): void {
  expect(got.length).toBe(want.length);
  want.forEach((w, i) => {
    const g = got[i];
    expect(g.kind, `항목 ${i} 종류`).toBe(w.kind);
    expect(Math.abs(g.latDeg - w.latDeg), `항목 ${i} 위도`).toBeLessThan(1e-7);
    expect(Math.abs(g.lonDeg - w.lonDeg), `항목 ${i} 경도`).toBeLessThan(1e-7);
    expect(Math.abs(g.altRelM - w.altRelM), `항목 ${i} 고도`).toBeLessThan(0.01);
    expect(g.jumpTo, `항목 ${i} jumpTo`).toBe(w.jumpTo);
    expect(g.repeat, `항목 ${i} repeat`).toBe(w.repeat);
  });
}

describe('QGC .plan', () => {
  it('내보낸 파일의 구조', () => {
    const text = toQgcPlan(sample, HOME);
    expect(text).toContain('\n    "fileType": "Plan"');
    const doc = JSON.parse(text);
    expect(doc).toMatchObject({
      fileType: 'Plan',
      version: 1,
      groundStation: 'QGroundControl',
      geoFence: { version: 2, circles: [], polygons: [] },
      rallyPoints: { version: 2, points: [] },
      mission: { version: 2, firmwareType: 3, vehicleType: 2, plannedHomePosition: [37.512, 127.059, 38] },
    });
    expect(typeof doc.mission.cruiseSpeed).toBe('number');
    expect(typeof doc.mission.hoverSpeed).toBe('number');
    const items = doc.mission.items;
    expect(items).toHaveLength(sample.items.length);
    expect(items.map((it: { command: number }) => it.command)).toEqual([22, 16, 16, 16, 177, 16, 21, 16, 177, 20]);
    expect(items.map((it: { doJumpId: number }) => it.doJumpId)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(items[1]).toMatchObject({
      type: 'SimpleItem', command: 16, frame: 3, autoContinue: true, doJumpId: 2, AltitudeMode: 1, Altitude: 50,
      params: [0, 0, 0, null, 37.5131234, 127.0591234, 50],
    });
    for (const it of items) expect(it.params).toHaveLength(7);
    // DO_JUMP 의 param1 은 대상 항목의 doJumpId (순번 1 → doJumpId 2)
    expect(items[4]).toMatchObject({ command: 177, frame: 2, params: [2, 3, 0, 0, 0, 0, 0] });
    expect(items[8].params.slice(0, 2)).toEqual([6, -1]);
  });

  it('내보냈다 다시 읽으면 같다', () => {
    const back = fromQgcPlan(toQgcPlan(sample, HOME));
    expectSameItems(back.mission.items, sample.items);
    expect(back.warnings).toEqual([]);
    expect(back.mission.name).toBe('불러온 임무 (.plan, 10개 항목)');
    expect(back.mission.createdAtMs).toBeGreaterThan(1);
  });

  it('홈을 몰라도 내보내고 다시 읽을 수 있다', () => {
    const text = toQgcPlan(sample, null);
    expect(JSON.parse(text).mission.plannedHomePosition).toEqual([37.512, 127.059, 0]);
    expectSameItems(fromQgcPlan(text).mission.items, sample.items);
  });

  it('QGC 가 쓴 형태의 파일: 측량 항목은 풀어 쓴 목록으로, 모르는 명령은 건너뛴다', () => {
    const simple = (doJumpId: number, command: number, frame: number, params: Array<number | null>, extra: object = {}): object => ({
      AMSLAltAboveTerrain: null, Altitude: params[6], AltitudeMode: 1, autoContinue: true, command, doJumpId, frame, params, type: 'SimpleItem', ...extra,
    });
    const plan = {
      fileType: 'Plan',
      geoFence: { circles: [], polygons: [], version: 2 },
      groundStation: 'QGroundControl',
      mission: {
        cruiseSpeed: 15,
        firmwareType: 3,
        globalPlanAltitudeMode: 1,
        hoverSpeed: 5,
        items: [
          simple(1, 22, 3, [0, 0, 0, null, 47.3977419, 8.5455938, 20]),
          simple(2, 16, 3, [0, 0, 0, null, 47.3980001, 8.5460002, 40]),
          simple(3, 178, 2, [1, 8, -1, 0, 0, 0, 0]),
          {
            TransectStyleComplexItem: {
              CameraCalc: { CameraName: 'Manual (no camera specs)', DistanceToSurface: 50, DistanceToSurfaceRelative: true, version: 1 },
              CameraShots: 0,
              CameraTriggerInTurnAround: true,
              HoverAndCapture: false,
              Items: [
                simple(4, 206, 2, [25, 0, 1, 0, 0, 0, 0]),
                simple(5, 16, 3, [0, 0, 0, null, 47.3985, 8.5461, 50]),
                simple(6, 16, 3, [0, 0, 0, null, 47.3985, 8.5471, 50]),
                simple(7, 206, 2, [0, 0, 1, 0, 0, 0, 0]),
              ],
              Refly90Degrees: false,
              TurnAroundDistance: 10,
              VisualTransectPoints: [[47.3985, 8.5461], [47.3985, 8.5471]],
              version: 2,
            },
            angle: 0,
            complexItemType: 'survey',
            entryLocation: 0,
            flyAlternateTransects: false,
            polygon: [[47.3984, 8.546], [47.3986, 8.546], [47.3986, 8.5472], [47.3984, 8.5472]],
            splitConcavePolygons: false,
            type: 'ComplexItem',
            version: 5,
          },
          { complexItemType: 'StructureScan', type: 'ComplexItem', version: 3, polygon: [] },
          simple(8, 19, 3, [10, 0, 0, null, 47.399, 8.5465, 45]),
          // 대상 4 는 건너뛴 카메라 명령이므로 그 다음 항목(doJumpId 5)으로 간다
          simple(9, 177, 2, [4, 2, 0, 0, 0, 0, 0]),
          simple(10, 20, 2, [0, 0, 0, 0, 0, 0, 0]),
        ],
        plannedHomePosition: [47.3977419, 8.5455938, 488],
        vehicleType: 2,
        version: 2,
      },
      rallyPoints: { points: [], version: 2 },
      version: 1,
    };
    const { mission, warnings } = fromQgcPlan(JSON.stringify(plan, null, 4));
    expect(mission.items).toEqual([
      { kind: 'TAKEOFF', latDeg: 47.3977419, lonDeg: 8.5455938, altRelM: 20 },
      { kind: 'WAYPOINT', latDeg: 47.3980001, lonDeg: 8.5460002, altRelM: 40 },
      { kind: 'WAYPOINT', latDeg: 47.3985, lonDeg: 8.5461, altRelM: 50 },
      { kind: 'WAYPOINT', latDeg: 47.3985, lonDeg: 8.5471, altRelM: 50 },
      { kind: 'WAYPOINT', latDeg: 47.399, lonDeg: 8.5465, altRelM: 45 },
      { kind: 'JUMP', latDeg: 0, lonDeg: 0, altRelM: 0, jumpTo: 2, repeat: 2 },
      { kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 },
    ]);
    expect(mission.name).toBe('불러온 임무 (.plan, 7개 항목)');
    expect(warnings.some((w) => w.includes('StructureScan'))).toBe(true);
    expect(warnings.some((w) => w.includes('명령 19') && w.includes('경로점'))).toBe(true);
    expect(warnings.some((w) => w.includes('명령 178') && w.includes('건너뜀'))).toBe(true);
    expect(warnings.some((w) => w.includes('명령 206') && w.includes('2개'))).toBe(true);
  });

  it('해발 고도 항목은 홈 고도를 빼고, 대상 없는 반복은 뺀다', () => {
    const plan = {
      fileType: 'Plan',
      mission: {
        plannedHomePosition: [47.39, 8.54, 488],
        items: [
          { type: 'SimpleItem', command: 16, frame: 0, doJumpId: 1, params: [0, 0, 0, null, 47.391, 8.541, 538] },
          { type: 'SimpleItem', command: 177, frame: 2, doJumpId: 2, params: [99, 1, 0, 0, 0, 0, 0] },
          { type: 'SimpleItem', command: 16, frame: 3, doJumpId: 3, params: [0, 0, 0, null, 47.392, 8.542, 30] },
          { type: 'SimpleItem', command: 177, frame: 2, doJumpId: 4, params: [3, -1, 0, 0, 0, 0, 0] },
        ],
      },
    };
    const { mission, warnings } = fromQgcPlan(JSON.stringify(plan));
    expect(mission.items).toEqual([
      { kind: 'WAYPOINT', latDeg: 47.391, lonDeg: 8.541, altRelM: 50 },
      { kind: 'WAYPOINT', latDeg: 47.392, lonDeg: 8.542, altRelM: 30 },
      { kind: 'JUMP', latDeg: 0, lonDeg: 0, altRelM: 0, jumpTo: 1, repeat: -1 },
    ]);
    expect(warnings.some((w) => w.includes('해발'))).toBe(true);
    expect(warnings.some((w) => w.includes('DO_JUMP'))).toBe(true);
  });

  it('plan 파일이 아니면 한국어 오류', () => {
    expect(() => fromQgcPlan('QGC WPL 110')).toThrow(/아닙니다/);
    expect(() => fromQgcPlan('{"fileType":"Parameters"}')).toThrow(/아닙니다/);
    expect(() => fromQgcPlan('[1,2]')).toThrow(/아닙니다/);
    expect(() => fromQgcPlan('{"fileType":"Plan","mission":{}}')).toThrow(/항목/);
  });
});

describe('QGC WPL 110 (.waypoints)', () => {
  it('내보낸 파일의 구조', () => {
    const text = toWaypoints(sample, HOME);
    const lines = text.split('\r\n');
    expect(lines[0]).toBe('QGC WPL 110');
    expect(lines[lines.length - 1]).toBe('');
    expect(lines).toHaveLength(sample.items.length + 3);
    const rows = lines.slice(1, -1).map((l) => l.split('\t'));
    for (const r of rows) expect(r).toHaveLength(12);
    // 0번 줄은 홈: current 1, frame 0, command 16
    expect(rows[0].slice(0, 4)).toEqual(['0', '1', '0', '16']);
    expect(rows[0].slice(8, 11).map(Number)).toEqual([37.512, 127.059, 38]);
    expect(rows.map((r) => Number(r[0]))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(rows.slice(1).map((r) => Number(r[3]))).toEqual([22, 16, 16, 16, 177, 16, 21, 16, 177, 20]);
    expect(rows.slice(1).every((r) => r[1] === '0' && r[11] === '1')).toBe(true);
    // DO_JUMP 의 param1 은 대상 순번 (홈이 0 이므로 모델 순번 + 1)
    expect(rows[5].slice(2, 6).map(Number)).toEqual([2, 177, 2, 3]);
    expect(rows[9].slice(4, 6).map(Number)).toEqual([6, -1]);
  });

  it('내보냈다 다시 읽으면 같다', () => {
    const back = fromWaypoints(toWaypoints(sample, HOME));
    expectSameItems(back.mission.items, sample.items);
    expect(back.warnings).toEqual([]);
    expect(back.mission.name).toBe('불러온 임무 (.waypoints, 10개 항목)');
  });

  it('홈을 몰라도 내보내고 다시 읽을 수 있다', () => {
    expectSameItems(fromWaypoints(toWaypoints(sample, null)).mission.items, sample.items);
  });

  it('Mission Planner 가 쓴 형태의 파일', () => {
    const text = [
      'QGC WPL 110',
      '0\t1\t0\t16\t0\t0\t0\t0\t37.5120000\t127.0590000\t38.000000\t1',
      '1\t0\t3\t22\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t30.000000\t1',
      '2\t0\t3\t16\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t37.51300000\t127.05900000\t50.000000\t1',
      '3\t0\t3\t178\t0.00000000\t8.00000000\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t0.000000\t1',
      '4\t0\t3\t16\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t37.51300000\t127.06000000\t50.000000\t1',
      '5\t0\t3\t19\t10.00000000\t0.00000000\t0.00000000\t0.00000000\t37.51200000\t127.06000000\t40.000000\t1',
      '6\t0\t3\t177\t2.00000000\t3.00000000\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t0.000000\t1',
      '7\t0\t0\t16\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t37.51150000\t127.05950000\t88.000000\t1',
      '8\t0\t3\t21\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t0.000000\t1',
      '9\t0\t3\t20\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t0.000000\t1',
      '',
    ].join('\r\n');
    const { mission, warnings } = fromWaypoints(text);
    expect(mission.items).toEqual([
      // 이륙 좌표가 0 이면 홈 위치
      { kind: 'TAKEOFF', latDeg: 37.512, lonDeg: 127.059, altRelM: 30 },
      { kind: 'WAYPOINT', latDeg: 37.513, lonDeg: 127.059, altRelM: 50 },
      { kind: 'WAYPOINT', latDeg: 37.513, lonDeg: 127.06, altRelM: 50 },
      { kind: 'WAYPOINT', latDeg: 37.512, lonDeg: 127.06, altRelM: 40 },
      // 순번 2 → 이 목록의 1
      { kind: 'JUMP', latDeg: 0, lonDeg: 0, altRelM: 0, jumpTo: 1, repeat: 3 },
      // 해발 88 m − 홈 38 m
      { kind: 'WAYPOINT', latDeg: 37.5115, lonDeg: 127.0595, altRelM: 50 },
      // 좌표 없는 착륙은 바로 앞 위치
      { kind: 'LAND', latDeg: 37.5115, lonDeg: 127.0595, altRelM: 0 },
      { kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 },
    ]);
    expect(mission.name).toBe('불러온 임무 (.waypoints, 8개 항목)');
    expect(warnings.some((w) => w.includes('명령 178') && w.includes('건너뜀'))).toBe(true);
    expect(warnings.some((w) => w.includes('명령 19') && w.includes('경로점'))).toBe(true);
    expect(warnings.some((w) => w.includes('해발'))).toBe(true);
  });

  it('공백 구분, 빈 줄, LF, WPL 120 도 읽는다. 건너뛴 항목을 가리키는 반복은 다음 항목으로', () => {
    const text = [
      'QGC WPL 120',
      '',
      '0 1 0 16 0 0 0 0 37.512 127.059 38 1',
      '1 0 3 22 0 0 0 0 37.512 127.059 20 1',
      '   ',
      '2 0 3 178 0 5 0 0 0 0 0 1',
      '3 0 3 16 0 0 0 0 37.513   127.059 25 1',
      '4 0 3 16 0 0 0 0 37.514 127.059 25 1',
      '5 0 3 177 2 -1 0 0 0 0 0 1',
      '깨진 줄',
    ].join('\n');
    const { mission, warnings } = fromWaypoints(text);
    expect(mission.items.map((it) => it.kind)).toEqual(['TAKEOFF', 'WAYPOINT', 'WAYPOINT', 'JUMP']);
    expect(mission.items[3]).toMatchObject({ jumpTo: 1, repeat: -1 });
    expect(warnings.some((w) => w.includes('잘못된 줄 1개'))).toBe(true);
  });

  it('머리줄이 없으면 한국어 오류', () => {
    expect(() => fromWaypoints('')).toThrow(/QGC WPL 110/);
    expect(() => fromWaypoints('0\t1\t0\t16\t0\t0\t0\t0\t37.5\t127.0\t38\t1')).toThrow(/아닙니다/);
    expect(() => fromWaypoints('{"fileType":"Plan"}')).toThrow(/아닙니다/);
  });
});

describe('KML', () => {
  const kml = (body: string): string =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2">\n<Document>\n${body}\n</Document>\n</kml>`;

  it('첫 LineString 을 경로점으로, 앞에 이륙 뒤에 복귀', () => {
    const text = kml(`
      <Placemark><name>표시</name><Point><coordinates>127.1,37.6,0</coordinates></Point></Placemark>
      <Placemark><name>경로</name>
        <LineString><tessellate>1</tessellate>
          <coordinates>
            127.0590,37.5120,0 127.0600,37.5130,0
            127.0610,37.5125
          </coordinates>
        </LineString>
      </Placemark>
      <Placemark><LineString><coordinates>1,2,0 3,4,0</coordinates></LineString></Placemark>`);
    const { mission, warnings } = fromKml(text);
    expect(mission.items).toEqual([
      { kind: 'TAKEOFF', latDeg: 37.512, lonDeg: 127.059, altRelM: 50 },
      { kind: 'WAYPOINT', latDeg: 37.512, lonDeg: 127.059, altRelM: 50 },
      { kind: 'WAYPOINT', latDeg: 37.513, lonDeg: 127.06, altRelM: 50 },
      { kind: 'WAYPOINT', latDeg: 37.5125, lonDeg: 127.061, altRelM: 50 },
      { kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 },
    ]);
    expect(mission.name).toBe('불러온 임무 (.kml, 5개 항목)');
    expect(warnings).toEqual(['경로선 2개 중 첫 번째만 가져옴']);
  });

  it('좌표에 고도가 있으면 그 값을, 없으면 넘겨받은 기본 고도를 쓴다', () => {
    const text = kml(
      '<Placemark><LineString><altitudeMode>relativeToGround</altitudeMode><coordinates>127.059,37.512,80 127.060,37.513,0 127.061,37.514</coordinates></LineString></Placemark>',
    );
    const { mission, warnings } = fromKml(text, 35);
    expect(mission.items.map((it) => it.altRelM)).toEqual([80, 80, 35, 35, 0]);
    expect(warnings).toEqual([]);
    const abs = fromKml(text.replace('relativeToGround', 'absolute'), 35);
    expect(abs.warnings.some((w) => w.includes('해발'))).toBe(true);
  });

  it('LineString 이 없으면 Point 들을 문서 순서대로', () => {
    const text = kml(`
      <Placemark><name>A</name><Point><coordinates>127.059,37.512,0</coordinates></Point></Placemark>
      <Placemark><name>B</name><Point><coordinates> 127.060,37.513,60 </coordinates></Point></Placemark>
      <Placemark><name>C</name><Point><coordinates>999,37.514,0</coordinates></Point></Placemark>
      <Placemark><name>D</name><Point><coordinates>127.062,37.515</coordinates></Point></Placemark>`);
    const { mission, warnings } = fromKml(text, 40);
    expect(mission.items).toEqual([
      { kind: 'TAKEOFF', latDeg: 37.512, lonDeg: 127.059, altRelM: 40 },
      { kind: 'WAYPOINT', latDeg: 37.512, lonDeg: 127.059, altRelM: 40 },
      { kind: 'WAYPOINT', latDeg: 37.513, lonDeg: 127.06, altRelM: 60 },
      { kind: 'WAYPOINT', latDeg: 37.515, lonDeg: 127.062, altRelM: 40 },
      { kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 },
    ]);
    expect(warnings).toEqual(['잘못된 좌표 1개를 건너뜀']);
  });

  it('좌표가 없으면 한국어 오류', () => {
    expect(() => fromKml(kml('<Placemark><name>빈 것</name></Placemark>'))).toThrow(/좌표를 찾지 못했습니다/);
    expect(() => fromKml('그냥 글')).toThrow(/좌표를 찾지 못했습니다/);
    // 다각형만 있는 파일은 경로가 아니다
    expect(() =>
      fromKml(kml('<Placemark><Polygon><outerBoundaryIs><LinearRing><coordinates>127,37,0 127.1,37,0 127,37.1,0</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>')),
    ).toThrow(/좌표를 찾지 못했습니다/);
  });
});

describe('detectMissionFile', () => {
  it('확장자가 먼저', () => {
    expect(detectMissionFile('a.plan', '')).toBe('plan');
    expect(detectMissionFile('임무.WAYPOINTS', '')).toBe('waypoints');
    expect(detectMissionFile('route.Kml', '')).toBe('kml');
    expect(detectMissionFile('a.plan', 'QGC WPL 110')).toBe('plan');
  });

  it('확장자를 모르면 내용으로', () => {
    expect(detectMissionFile('mission.txt', toWaypoints(sample, HOME))).toBe('waypoints');
    expect(detectMissionFile('mission.json', toQgcPlan(sample, HOME))).toBe('plan');
    expect(detectMissionFile('noext', '﻿  QGC WPL 110\r\n')).toBe('waypoints');
    expect(detectMissionFile('route.xml', '<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2"></kml>')).toBe('kml');
    expect(detectMissionFile('a.json', '{"fileType":"Parameters"}')).toBeNull();
    expect(detectMissionFile('a.json', '{ 깨진')).toBeNull();
    expect(detectMissionFile('a.txt', '아무 글')).toBeNull();
    expect(detectMissionFile('a.kmz', 'PK\u0003\u0004')).toBeNull();
  });
});
