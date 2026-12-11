/** 단순 상자: 외곽선을 높이만큼 세운 것. 아직 생성기가 없는 건물과 비교 화면에 쓴다 */
import type { ProcgenConfig } from './config';
import { cleanFootprint, edgesOf } from './footprint';
import { MeshBuilder } from './mesh';
import type { BuildingInput, BuildingMesh } from './types';

export function generateBox(input: BuildingInput, config: ProcgenConfig): Omit<BuildingMesh, 'stats'> {
  const poly = cleanFootprint(input.footprint);
  const mb = new MeshBuilder();
  const bottom = -(Math.max(0, input.groundMaxM - input.groundMinM) + config.common.plinthEmbedM);
  const top = Math.max(2, input.heightM);
  for (const e of edgesOf(poly)) mb.wall('wall', e.p0, e.dir, e.out, 0, e.len, bottom, top);
  if (poly.length >= 3) mb.polygon('roof', poly, top, true);
  return { type: 'box', ...mb.build(), colors: {}, bounds: { minZ: mb.minZ, maxZ: mb.maxZ }, info: { 종류: '단순 상자' } };
}
