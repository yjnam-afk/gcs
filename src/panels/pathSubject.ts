import type { HomePosition, Mission } from '../core/types';
import type { PanelContext } from './Panel';

/** 지금 고칠 수 있는 임무: 작성 중인 초안 → 고른 기체의 군집 초안 → 기체에 올라가 있는 임무 */
export interface PathSubject { sysId: number; mission: Mission; home: HomePosition; offset: number; from: 'draft' | 'fleet' | 'onboard' }

export function pathSubject(ctx: PanelContext): PathSubject | null {
  const s = ctx.store.state;
  const pack = (sysId: number | null | undefined, mission: Mission | null | undefined, from: PathSubject['from']): PathSubject | null => {
    const v = s.vehicles[sysId ?? -1];
    return v?.info.home && mission?.items.length ? { sysId: v.info.sysId, mission, home: v.info.home, offset: v.datumOffsetM, from } : null;
  };
  if (s.draftMission) return pack(s.draftSysId, s.draftMission, 'draft');
  if (s.fleetDraft) return pack(s.selectedSysId, s.fleetDraft.find((it) => it.sysId === s.selectedSysId)?.mission, 'fleet');
  if (s.groupAll) return null;
  const v = ctx.store.selected;
  if (!v || (v.frame?.armed && v.frame.mode === 'AUTO')) return null; // 그 임무를 날고 있다
  return pack(v.info.sysId, v.mission, 'onboard');
}
