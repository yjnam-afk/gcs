/**
 * 판상형 아파트.
 * 외곽선의 긴 변을 정면(발코니)·배면(복도 쪽 창·계단실)으로, 짧은 변을 창 없는 측벽으로 삼는다.
 * 세로로는 기단 → 1층(필로티 또는 출입구) → 기준층 반복 → 파라펫 → 옥탑(기계실·물탱크).
 */
import type { ApartmentSlabConfig, ProcgenConfig } from './config';
import { cleanFootprint, edgesOf, insetPolygon, rayDistance, type Edge } from './footprint';
import { MeshBuilder } from './mesh';
import { createRng } from './rng';
import type { BuildingInput, BuildingMesh, Vec2 } from './types';

type Role = 'front' | 'back' | 'side';

interface Segment {
  u0: number;
  u1: number;
  kind: 'unit' | 'core';
}

/** 변마다 역할을 정한다. 정면은 frontAzimuth 쪽을 보는 긴 변 */
function rolesOf(edges: Edge[], c: ApartmentSlabConfig): Role[] {
  const az = (c.frontAzimuthDeg * Math.PI) / 180;
  const fx = Math.sin(az);
  const fy = Math.cos(az);
  const roles: Role[] = edges.map((e) => {
    if (e.len <= c.sideMaxLenM) return 'side';
    return e.out[0] * fx + e.out[1] * fy > 0 ? 'front' : 'back';
  });
  if (!roles.includes('front') && !roles.includes('back')) {
    // 작은 건물: 가장 긴 변과 그 맞은편을 정면·배면으로
    const order = edges.map((e, i) => [e.len, i] as const).sort((a, b) => b[0] - a[0]);
    const first = edges[order[0][1]];
    for (const [, i] of order.slice(0, 2)) {
      const e = edges[i];
      const sameWay = e.out[0] * first.out[0] + e.out[1] * first.out[1] > 0;
      const facingFront = first.out[0] * fx + first.out[1] * fy > 0;
      roles[i] = sameWay === facingFront ? 'front' : 'back';
    }
  }
  return roles;
}

/** 배면 한 변을 세대 칸과 계단실 칸으로 나눈다 */
function backSegments(len: number, bays: number, c: ApartmentSlabConfig): Segment[] {
  const bayW = len / bays;
  const perCore = c.baysPerUnit * c.unitsPerCore;
  const coreW = Math.min(c.stairWindowWidthM + 1.5, bayW * 0.8);
  const cuts: number[] = [];
  for (let b = 0; b < bays; b += perCore) {
    const span = Math.min(perCore, bays - b);
    if (span >= 2) cuts.push((b + span / 2) * bayW); // 계단실 가운데 위치
  }
  if (cuts.length === 0) cuts.push(len / 2);
  const segs: Segment[] = [];
  let cursor = 0;
  for (const center of cuts) {
    const a = center - coreW / 2;
    const b = center + coreW / 2;
    if (a - cursor > 0.2) {
      const n = Math.max(1, Math.round((a - cursor) / bayW));
      for (let k = 0; k < n; k += 1) segs.push({ u0: cursor + ((a - cursor) * k) / n, u1: cursor + ((a - cursor) * (k + 1)) / n, kind: 'unit' });
    }
    segs.push({ u0: Math.max(a, 0), u1: Math.min(b, len), kind: 'core' });
    cursor = b;
  }
  if (len - cursor > 0.2) {
    const n = Math.max(1, Math.round((len - cursor) / bayW));
    for (let k = 0; k < n; k += 1) segs.push({ u0: cursor + ((len - cursor) * k) / n, u1: cursor + ((len - cursor) * (k + 1)) / n, kind: 'unit' });
  }
  return segs;
}

export function generateApartmentSlab(input: BuildingInput, config: ProcgenConfig): Omit<BuildingMesh, 'stats'> {
  const c = config.apartmentSlab;
  const common = config.common;
  const rng = createRng(input.id);
  const mb = new MeshBuilder();
  const poly = cleanFootprint(input.footprint);
  const edges = edgesOf(poly);
  const roles = rolesOf(edges, c);

  // ----- 세로 치수 -----
  const wallTop = Math.max(input.heightM, common.plinthHeightM + c.parapetHeightM + c.floorHeightMinM);
  const roofZ = wallTop - c.parapetHeightM;
  const plinthTop = common.plinthHeightM;
  let floors = Math.max(1, Math.round(input.floors));
  let floorH = (roofZ - plinthTop) / floors;
  if (floorH < c.floorHeightMinM || floorH > c.floorHeightMaxM) {
    // 자료의 층수와 높이가 맞지 않는다: 높이를 믿고 층수를 다시 잡는다
    floors = Math.max(1, Math.round((roofZ - plinthTop) / ((c.floorHeightMinM + c.floorHeightMaxM) / 2)));
    floorH = (roofZ - plinthTop) / floors;
  }
  const floorZ = (k: number): number => plinthTop + k * floorH;
  const slope = Math.max(0, input.groundMaxM - input.groundMinM);
  const plinthBottom = -(slope + common.plinthEmbedM);

  const pilotis = floors >= 3 && (c.groundFloor === 'pilotis' || (c.groundFloor === 'auto' && rng.chance(c.pilotisChance)));
  const firstWallFloor = pilotis ? 1 : 0;
  const wallColor = rng.pick(c.wallColors);
  const accentColor = rng.pick(c.accentColors);
  let coreCount = 0;
  let tankCount = 0;

  /** 창이 하나 뚫린 벽 한 칸. 창은 안으로 들어가고, 유리와 가운데 창틀이 붙는다 */
  const windowWall = (
    e: Edge,
    u0: number,
    u1: number,
    z0: number,
    z1: number,
    win: { w: number; sill: number; h: number },
    wallMat: 'wall' | 'accent',
  ): void => {
    const w = Math.min(win.w, u1 - u0 - 0.3);
    const h = Math.min(win.h, z1 - z0 - win.sill - 0.15);
    if (w < 0.4 || h < 0.4) {
      mb.wall(wallMat, e.p0, e.dir, e.out, u0, u1, z0, z1);
      return;
    }
    const wa = (u0 + u1) / 2 - w / 2;
    const wb = wa + w;
    const za = z0 + win.sill;
    const zb = za + h;
    const r = c.windowRecessM;
    mb.wall(wallMat, e.p0, e.dir, e.out, u0, wa, z0, z1);
    mb.wall(wallMat, e.p0, e.dir, e.out, wb, u1, z0, z1);
    mb.wall(wallMat, e.p0, e.dir, e.out, wa, wb, z0, za);
    mb.wall(wallMat, e.p0, e.dir, e.out, wa, wb, zb, z1);
    // 창 둘레의 깊이 면 (좌·우·아래·위)
    const at = (u: number, o: number, z: number): [number, number, number] => [e.p0[0] + e.dir[0] * u + e.out[0] * o, e.p0[1] + e.dir[1] * u + e.out[1] * o, z];
    mb.quad('frame', at(wa, -r, za), at(wa, 0, za), at(wa, 0, zb), at(wa, -r, zb));
    mb.quad('frame', at(wb, 0, za), at(wb, -r, za), at(wb, -r, zb), at(wb, 0, zb));
    mb.quad('frame', at(wa, -r, za), at(wb, -r, za), at(wb, 0, za), at(wa, 0, za));
    mb.quad('frame', at(wa, 0, zb), at(wb, 0, zb), at(wb, -r, zb), at(wa, -r, zb));
    mb.wall('glass', e.p0, e.dir, e.out, wa, wb, za, zb, -r);
    if (w > 1.4) {
      const m = c.mullionWidthM;
      mb.wall('frame', e.p0, e.dir, e.out, (wa + wb) / 2 - m / 2, (wa + wb) / 2 + m / 2, za, zb, -r + 0.03);
    }
  };

  /** 발코니 난간 한 줄 (바닥 높이 z 에서 시작) */
  const railing = (p: Vec2, dir: Vec2, out: Vec2, u0: number, u1: number, z: number): void => {
    const t = c.railingRailM;
    const top = z + c.railingHeightM;
    const solidTop = c.railingStyle === 'solid' ? z + c.railingSolidHeightM : z;
    if (c.railingStyle === 'solid') mb.box('balconySlab', p, dir, out, u0, u1, -0.12, 0, z, solidTop, { bottom: true });
    mb.box('railing', p, dir, out, u0, u1, -t, 0, top - t, top); // 손잡이
    if (c.railingStyle !== 'solid') mb.box('railing', p, dir, out, u0, u1, -t, 0, z + 0.08, z + 0.08 + t); // 아래 가로대
    const posts = Math.max(1, Math.round((u1 - u0) / c.railingPostSpacingM));
    for (let k = 0; k <= posts; k += 1) {
      const u = u0 + ((u1 - u0 - t) * k) / posts;
      mb.box('railing', p, dir, out, u, u + t, -t, 0, solidTop, top - t, { top: true, bottom: true });
    }
    if (c.railingStyle === 'glass') {
      mb.wall('railingGlass', p, dir, out, u0, u1, z + 0.08 + t, top - t, -t / 2);
    } else if (c.railingStyle === 'bars') {
      const bars = Math.max(1, Math.round((u1 - u0) / c.railingBarSpacingM));
      const bw = 0.018;
      for (let k = 1; k < bars; k += 1) {
        const u = u0 + ((u1 - u0) * k) / bars;
        mb.wall('railing', p, dir, out, u - bw / 2, u + bw / 2, z + 0.08 + t, top - t, -t / 2); // 살은 한 면으로 (양면 재질)
      }
    }
  };

  // ----- 기단: 지형 최저점 아래까지 내려간다 -----
  for (const e of edges) mb.wall('plinth', e.p0, e.dir, e.out, 0, e.len, plinthBottom, plinthTop);

  // ----- 변마다 벽 -----
  edges.forEach((e, i) => {
    const role = roles[i];
    if (role === 'side') {
      mb.wall('sideWall', e.p0, e.dir, e.out, 0, e.len, plinthTop, wallTop);
      return;
    }
    const bays = Math.max(1, Math.round(e.len / c.bayWidthM));
    const bayW = e.len / bays;
    mb.wall('wall', e.p0, e.dir, e.out, 0, e.len, roofZ, wallTop); // 파라펫 바깥면

    if (role === 'front') {
      for (let k = firstWallFloor; k < floors; k += 1) {
        const z0 = floorZ(k);
        for (let b = 0; b < bays; b += 1) {
          windowWall(e, b * bayW, (b + 1) * bayW, z0, z0 + floorH, { w: bayW * c.frontWindowWidthRatio, sill: c.frontWindowSillM, h: c.frontWindowHeightM }, 'wall');
        }
        // 발코니 슬래브와 난간 (층마다 실제 지오메트리)
        const D = c.balconyDepthM;
        mb.box('balconySlab', e.p0, e.dir, e.out, 0, e.len, 0, D, z0 - c.balconySlabThicknessM, z0, { back: true });
        railing([e.p0[0] + e.out[0] * D, e.p0[1] + e.out[1] * D], e.dir, e.out, 0, e.len, z0);
      }
      // 맨 위 발코니의 지붕 슬래브
      mb.box('balconySlab', e.p0, e.dir, e.out, 0, e.len, 0, c.balconyDepthM, roofZ - c.balconySlabThicknessM, roofZ, { back: true });
      // 세대 사이 칸막이 벽과 양 끝 벽 (아래에서 위까지 이어진다)
      if (c.balconyFinThicknessM > 0) {
        const t = c.balconyFinThicknessM;
        for (let b = 0; b <= bays; b += c.baysPerUnit) {
          const u = Math.min(Math.max(b * bayW - t / 2, 0), e.len - t);
          mb.box('wall', e.p0, e.dir, e.out, u, u + t, 0, c.balconyDepthM + 0.02, floorZ(firstWallFloor) - c.balconySlabThicknessM, roofZ, { back: true });
        }
        if (bays % c.baysPerUnit !== 0) mb.box('wall', e.p0, e.dir, e.out, e.len - t, e.len, 0, c.balconyDepthM + 0.02, floorZ(firstWallFloor) - c.balconySlabThicknessM, roofZ, { back: true });
      }
    } else {
      const segs = backSegments(e.len, bays, c);
      for (let k = firstWallFloor; k < floors; k += 1) {
        const z0 = floorZ(k);
        for (const s of segs) {
          if (s.kind === 'unit') {
            windowWall(e, s.u0, s.u1, z0, z0 + floorH, { w: c.backWindowWidthM, sill: c.backWindowSillM, h: c.backWindowHeightM }, 'wall');
          } else if (k === 0) {
            // 출입구: 유리문과 캐노피
            windowWall(e, s.u0, s.u1, z0, z0 + floorH, { w: c.entranceDoorWidthM, sill: 0.02, h: c.entranceDoorHeightM }, 'accent');
            const mid = (s.u0 + s.u1) / 2;
            const half = (s.u1 - s.u0) / 2 + 0.5;
            const cz = z0 + c.entranceDoorHeightM + 0.25;
            mb.box('balconySlab', e.p0, e.dir, e.out, mid - half, mid + half, 0, c.canopyDepthM, cz, cz + c.canopyThicknessM, { back: true });
          } else {
            windowWall(e, s.u0, s.u1, z0, z0 + floorH, { w: c.stairWindowWidthM, sill: c.stairWindowSillM, h: c.stairWindowHeightM }, 'accent');
          }
        }
      }

      // 계단실마다: 필로티 코어, 옥탑 기계실, 물탱크
      const inward: Vec2 = [-e.out[0], -e.out[1]];
      for (const s of segs) {
        if (s.kind !== 'core') continue;
        const mid = (s.u0 + s.u1) / 2;
        const probe: Vec2 = [e.p0[0] + e.dir[0] * mid + inward[0] * 0.05, e.p0[1] + e.dir[1] * mid + inward[1] * 0.05];
        const depth = rayDistance(poly, probe, inward);
        if (!Number.isFinite(depth) || depth < 4) continue;
        coreCount += 1;

        if (pilotis) {
          const w = Math.min(c.coreWidthM, e.len) / 2;
          const d = Math.min(c.coreDepthM, depth * 0.65);
          mb.box('accent', e.p0, e.dir, inward, Math.max(mid - w, 0), Math.min(mid + w, e.len), 0, d, plinthTop, floorZ(1), { top: true, bottom: true });
          // 코어 정면(배면 쪽) 유리문
          const dw = c.entranceDoorWidthM / 2;
          mb.wall('glass', e.p0, e.dir, e.out, mid - dw, mid + dw, plinthTop + 0.02, plinthTop + Math.min(c.entranceDoorHeightM, floorH - 0.3), 0.02);
        }

        // 옥탑 기계실 (엘리베이터·계단)
        const mw = Math.min(c.machineRoomWidthM, e.len - 0.6) / 2;
        const md = Math.min(c.machineRoomDepthM, depth - c.parapetThicknessM - 1.0);
        const ms = Math.max(c.machineRoomSetbackM, c.parapetThicknessM);
        if (md < 2 || mw < 1) continue;
        const mTop = roofZ + c.machineRoomHeightM;
        mb.box('sideWall', e.p0, e.dir, inward, mid - mw, mid + mw, ms, ms + md, roofZ, mTop, { top: true, bottom: true });
        const ov = c.roofLidOverhangM;
        mb.box('roof', e.p0, e.dir, inward, mid - mw - ov, mid + mw + ov, ms - Math.min(ov, ms), ms + md + ov, mTop, mTop + c.roofLidThicknessM);
        // 기계실 문 (옥상 안쪽을 본다)
        mb.wall('frame', [e.p0[0] + inward[0] * (ms + md), e.p0[1] + inward[1] * (ms + md)], e.dir, inward, mid - 0.45, mid + 0.45, roofZ + 0.05, roofZ + 2.05, 0.02);

        // 물탱크: 기계실 옆 옥상 바닥에 다리를 두고 놓는다
        if ((coreCount - 1) % Math.max(1, c.waterTankEveryCores) === 0) {
          const [tw, td, th] = c.waterTankSizeM;
          const side = rng.chance(0.5) ? 1 : -1;
          let tu0 = side > 0 ? mid + mw + 0.8 : mid - mw - 0.8 - tw;
          if (tu0 < 0.8 || tu0 + tw > e.len - 0.8) tu0 = side > 0 ? mid - mw - 0.8 - tw : mid + mw + 0.8;
          const to0 = ms + Math.max(0.6, (md - td) / 2);
          if (tu0 >= 0.6 && tu0 + tw <= e.len - 0.6 && to0 + td < depth - 0.8) {
            const leg = c.waterTankLegM;
            for (const [lu, lo] of [[0, 0], [tw - 0.2, 0], [0, td - 0.2], [tw - 0.2, td - 0.2]] as const) {
              mb.box('railing', e.p0, e.dir, inward, tu0 + lu, tu0 + lu + 0.2, to0 + lo, to0 + lo + 0.2, roofZ, roofZ + leg, { top: true, bottom: true });
            }
            mb.box('roofEquipment', e.p0, e.dir, inward, tu0, tu0 + tw, to0, to0 + td, roofZ + leg, roofZ + leg + th);
            tankCount += 1;
          }
        }
      }
    }

    // 필로티: 칸 경계마다 기둥
    if (pilotis) {
      const s = c.columnSizeM;
      const inward: Vec2 = [-e.out[0], -e.out[1]];
      for (let b = 0; b <= bays; b += 1) {
        const u = Math.min(Math.max(b * bayW - s / 2, 0), e.len - s);
        mb.box('balconySlab', e.p0, e.dir, inward, u, u + s, 0, s, plinthTop, floorZ(1), { top: true, bottom: true });
      }
    }
  });

  // ----- 필로티 바닥과 천장 -----
  if (pilotis) {
    mb.polygon('plinth', poly, plinthTop, true);
    mb.polygon('balconySlab', poly, floorZ(1), false);
  }

  // ----- 옥상: 바닥, 파라펫 안쪽면과 윗면 -----
  const inner = insetPolygon(poly, c.parapetThicknessM);
  mb.polygon('roof', inner, roofZ, true);
  for (let i = 0; i < poly.length; i += 1) {
    const j = (i + 1) % poly.length;
    const a = poly[i];
    const b = poly[j];
    const ia = inner[i];
    const ib = inner[j];
    mb.quad('balconySlab', [a[0], a[1], wallTop], [b[0], b[1], wallTop], [ib[0], ib[1], wallTop], [ia[0], ia[1], wallTop]);
    mb.quad('balconySlab', [ib[0], ib[1], roofZ], [ia[0], ia[1], roofZ], [ia[0], ia[1], wallTop], [ib[0], ib[1], wallTop]);
  }

  return {
    type: 'apartmentSlab',
    ...mb.build(),
    colors: { wall: wallColor, sideWall: wallColor, accent: accentColor },
    bounds: { minZ: mb.minZ, maxZ: mb.maxZ },
    info: {
      종류: '판상형 아파트',
      층수: floors,
      층고: Math.round(floorH * 100) / 100,
      '1층': pilotis ? '필로티' : '출입구',
      계단실: coreCount,
      물탱크: tankCount,
      '정면 변': roles.filter((r) => r === 'front').length,
      '배면 변': roles.filter((r) => r === 'back').length,
      측벽: roles.filter((r) => r === 'side').length,
      '기단 깊이': Math.round(-plinthBottom * 100) / 100,
    },
  };
}
