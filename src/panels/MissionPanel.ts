/** 임무 창: 경로 만들기 → 올리기 전 점검 → 기체에 올리기 → 기체가 받은 내용 확인 */
import { vehicleName, type VehicleEntry } from '../core/store';
import { buildGridSearch, buildOrbit } from '../mission/recon';
import { profileFor } from '../core/profiles';
import type { GeoPoint, Mission } from '../core/types';
import { buildFigureEight, checkMission, type MissionCheck } from '../mission/plan';
import { escapeHtml, formatDistance, h, on, setHtml, type PanelContext } from './Panel';

/** 여러 대에 같은 경로를 올릴 때 기체마다 벌리는 높이 */
const FLEET_ALT_STEP_M = 8;

function raised(mission: Mission, byM: number): Mission {
  if (byM === 0) return mission;
  return {
    ...mission,
    name: `${mission.name} +${byM} m`,
    items: mission.items.map((it) => (it.kind === 'TAKEOFF' || it.kind === 'WAYPOINT' ? { ...it, altRelM: it.altRelM + byM } : it)),
  };
}

export function createMissionPanel(ctx: PanelContext): { el: HTMLElement; toggle(): void } {
  const el = h('div', 'mission-panel');
  const header = h('div', 'mission-header');
  const title = h('span', '', '임무');
  const close = h('button', 'tool-button', '닫기');
  header.append(title, close);
  const onVehicle = h('div', 'mission-section');
  const form = h('div', 'mission-section mission-form');
  const report = h('div', 'mission-section mission-report');
  const footer = h('div', 'mission-footer');
  el.append(header, onVehicle, form, report, footer);

  const numberInput = (label: string, value: number, min: number, max: number): HTMLInputElement => {
    const wrap = h('label', '', label);
    const input = h('input');
    input.type = 'number';
    input.value = String(value);
    input.min = String(min);
    input.max = String(max);
    wrap.append(input);
    form.append(wrap);
    return input;
  };
  form.append(h('div', 'mission-subtitle', '새 경로: 이륙 지점 중심 8자'));
  const radius = numberInput('고리 반지름(m)', 120, 30, 1000);
  const height = numberInput('지면 위 높이(m)', 40, 15, 120);
  const loopWrap = h('label', 'check', '');
  const loop = h('input');
  loop.type = 'checkbox';
  loopWrap.append(loop, document.createTextNode(' 멈출 때까지 반복 (끄면 한 바퀴 뒤 복귀)'));
  form.append(loopWrap);
  const allWrap = h('label', 'check', '');
  const all = h('input');
  all.type = 'checkbox';
  const allText = document.createTextNode('');
  allWrap.append(all, allText);
  form.append(allWrap);
  const build = h('button', 'command plain', '경로 만들기');
  form.append(build);

  // ----- 정찰: 지도에서 오른쪽 클릭한 지점을 중심으로 경로를 자동으로 만든다 -----
  form.append(h('div', 'mission-subtitle', '정찰 경로 (지도에서 오른쪽 클릭 → 정찰)'));
  const reconWidth = numberInput('수색 가로(m)', 300, 60, 2000);
  const reconLength = numberInput('수색 세로(m)', 200, 60, 2000);
  const reconRadius = numberInput('선회 반지름(m)', 120, 30, 1000);
  const reconLaps = numberInput('선회 횟수 (0 = 멈출 때까지)', 3, 0, 50);

  on<{ kind: 'grid' | 'orbit'; point: GeoPoint }>(ctx.bus, 'recon-picked', ({ kind, point }) => {
    if (!open) toggle();
    const entry = ctx.store.selected;
    const home = entry?.info.home;
    if (!entry || !home) {
      message = '이륙 지점(홈)을 아직 받지 못했습니다. GPS 고정 후 다시 시도하세요.';
      render();
      return;
    }
    const hgt = Number(height.value);
    const w = Number(reconWidth.value);
    const l = Number(reconLength.value);
    const r = Number(reconRadius.value);
    const laps = Math.round(Number(reconLaps.value));
    if (!(hgt >= 15 && hgt <= 120) || !(w >= 60 && w <= 2000) || !(l >= 60 && l <= 2000) || !(r >= 30 && r <= 1000) || !(laps >= 0 && laps <= 50)) {
      message = '정찰 값을 확인하세요: 높이 15~120 m, 수색 60~2000 m, 선회 반지름 30~1000 m, 횟수 0~50.';
      render();
      return;
    }
    working = true;
    message = '정찰 경로를 만들고 지면 높이를 읽는 중…';
    render();
    const cruise = profileFor(entry.info.vehicleType).cruiseMs;
    const job = kind === 'grid'
      ? buildGridSearch(home, point, { widthM: w, lengthM: l, heightM: hgt }, cruise, ctx.session.sampleGround)
      : buildOrbit(home, point, { radiusM: r, heightM: hgt, laps }, cruise, ctx.session.sampleGround);
    void job.then((mission) => {
      working = false;
      message = '';
      check = null;
      ctx.session.setDraft(mission);
    });
  });

  const upload = h('button', 'command confirm-yes', '기체에 올리기');
  const discard = h('button', 'command plain', '지우기');
  footer.append(upload, discard);

  let open = false;
  let check: MissionCheck | null = null;
  let checkedFor = 0;
  let message = '';
  let working = false;

  async function runCheck(): Promise<void> {
    const draft = ctx.store.state.draftMission;
    const entry = ctx.store.selected;
    if (!draft || !entry) {
      check = null;
      return;
    }
    checkedFor = draft.createdAtMs;
    check = await checkMission(draft, entry.info.home, ctx.session.sampleGround, ctx.store.state.terrain === 'world', ctx.store.state.airspace);
    render();
  }

  build.addEventListener('click', () => {
    const entry = ctx.store.selected;
    const home = entry?.info.home;
    if (!home) {
      message = '이륙 지점(홈)을 아직 받지 못했습니다. GPS 고정 후 다시 시도하세요.';
      render();
      return;
    }
    const r = Number(radius.value);
    const hgt = Number(height.value);
    if (!(r >= 30 && r <= 1000) || !(hgt >= 15 && hgt <= 120)) {
      message = '반지름은 30~1000 m, 높이는 15~120 m 사이로 넣으세요.';
      render();
      return;
    }
    working = true;
    message = '지면 높이를 읽는 중…';
    render();
    void buildFigureEight(home, { radiusM: r, heightM: hgt, loop: loop.checked }, ctx.session.sampleGround).then((mission) => {
      working = false;
      message = '';
      check = null;
      ctx.session.setDraft(mission);
    });
  });

  discard.addEventListener('click', () => {
    check = null;
    message = '';
    ctx.session.setDraft(null);
  });

  upload.addEventListener('click', () => {
    const draft = ctx.store.state.draftMission;
    const entry = ctx.store.selected;
    if (!draft || !entry || !check?.ok) return;
    // 대상: 선택한 한 대, 또는 전체 (기체마다 높이를 벌려서)
    const fleet: VehicleEntry[] = all.checked ? Object.values(ctx.store.state.vehicles).filter((v) => v.frame) : [entry];
    working = true;
    void (async () => {
      const done: string[] = [];
      const failed: string[] = [];
      for (let i = 0; i < fleet.length; i++) {
        const name = vehicleName(fleet[i].info.sysId);
        message = `${name}에 올리는 중… (${i + 1}/${fleet.length}, 항목마다 기체 확인 대기)`;
        render();
        const result = await ctx.session.upload(fleet[i].info.sysId, raised(draft, i * FLEET_ALT_STEP_M));
        if (result.ok) done.push(`${name}${i ? ` (+${i * FLEET_ALT_STEP_M} m)` : ''}`);
        else failed.push(`${name}: ${result.message ?? '사유 없음'}`);
      }
      working = false;
      if (!failed.length) {
        message = `올리기 완료: ${done.join(', ')}. 각 ${draft.items.length}개 항목.`;
        ctx.session.setDraft(null);
      } else {
        message = `올리기 실패 — ${failed.join(' / ')}.${done.length ? ` 성공: ${done.join(', ')}.` : ''} 실패한 기체의 임무는 바뀌지 않았을 수 있으니 다시 올리세요.`;
      }
      render();
    })();
  });

  function render(): void {
    if (!open) return;
    const state = ctx.store.state;
    const entry = ctx.store.selected;
    const draft = state.draftMission;
    title.textContent = entry ? `임무 · 대상 ${vehicleName(entry.info.sysId)}` : '임무';

    const m = entry?.mission;
    setHtml(onVehicle, `<div class="mission-subtitle">기체에 올라가 있는 임무</div>${
      m && m.items.length
        ? `<div>${escapeHtml(m.name)} · ${m.items.length}개 항목 <span class="legend live">지도의 하늘색 실선</span></div>`
        : '<div class="muted">없음</div>'}`);

    if (draft && draft.createdAtMs !== checkedFor) void runCheck();
    let html = '';
    if (draft) {
      html += `<div class="mission-subtitle">작성 중인 경로 (아직 기체에 없음)</div><div>${escapeHtml(draft.name)} · ${draft.items.length}개 항목 <span class="legend draft">지도의 주황 점선</span></div>`;
      if (!check || draft.createdAtMs !== checkedFor) {
        html += '<div class="muted">올리기 전 점검 중…</div>';
      } else {
        html += `<div>총 거리 ${formatDistance(check.totalDistanceM)}${check.minClearanceM === null ? '' : ` · 가장 낮은 지면 여유 ${Math.round(check.minClearanceM)} m`}</div>`;
        html += check.ok ? '<div class="check ok">점검 통과: 올릴 수 있음</div>' : '';
        html += check.problems.map((p) => `<div class="check fail">올릴 수 없음: ${escapeHtml(p)}</div>`).join('');
        html += check.notes.map((n) => `<div class="check note">참고: ${escapeHtml(n)}</div>`).join('');
      }
    }
    if (message) html += `<div class="mission-message">${escapeHtml(message)}</div>`;
    setHtml(report, html);

    const fleetCount = Object.values(state.vehicles).filter((v) => v.frame).length;
    allWrap.style.display = fleetCount > 1 ? '' : 'none';
    if (fleetCount <= 1) all.checked = false;
    allText.textContent = ` 전체 ${fleetCount}대에 올리기 (기체마다 높이 ${FLEET_ALT_STEP_M} m 씩 분리)`;
    const busyVehicles = all.checked ? Object.values(state.vehicles) : entry ? [entry] : [];
    const flying = busyVehicles.some((v) => v.frame?.mode === 'AUTO' && v.frame.armed);
    upload.disabled = working || !draft || !check?.ok || draft.createdAtMs !== checkedFor || flying;
    upload.title = flying ? '임무 수행 중에는 올릴 수 없습니다. 먼저 일시 정지하세요' : '';
    discard.disabled = working || !draft;
    build.disabled = working;
  }
  ctx.store.subscribe(render);
  close.addEventListener('click', () => toggle());

  function toggle(): void {
    open = !open;
    el.classList.toggle('open', open);
    render();
  }
  return { el, toggle };
}
