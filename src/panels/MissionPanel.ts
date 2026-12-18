/**
 * 임무 창. 위에서 아래로 한 번에 끝나게 놓았다:
 *   ① 대상 고르기 (한 대 또는 여러 대)  ② 경로 만들기 (8자 / 정찰 지점을 지도에서 고르기)
 *   ③ 배정·점검 확인  ④ 기체에 올리기  ⑤ 임무 시작
 * 여러 대를 고르면 군집 임무가 된다: 정찰 구역을 기체 수만큼 나눠 동선이 짧게 배정한다 (mission/swarm.ts).
 */
import { voltText } from '../core/battery';
import { vehicleName, type FleetDraftItem, type VehicleEntry, groupMembers } from '../core/store';
import { buildGridSearch, buildOrbit, buildPerimeter, buildRoadRecon, buildDelivery, buildWaypointRoute, buildSpiral, isLoopKind, RECON_LABEL, type ReconKind, type RouteLimits } from '../mission/recon';
import { saveTargets } from '../core/store';
import { buildSwarmMission, planSwarmGrid, planSwarmOrbit, planSwarmPerimeter, planSwarmSpiral, SWARM_ALT_STEP_M, SWARM_LAYERS, withLaps, type SwarmMember } from '../mission/swarm';
import { distanceM, offsetM } from '../core/geo';
/** 여러 대가 함께 수송할 때 내려놓는 자리 사이 거리 */
const DROP_GAP_M = 12;
import { profileOf } from '../core/profiles';
import type { GeoPoint, Mission } from '../core/types';
import { buildFigureEight, checkMission, flightLegs, missionPath, type MissionCheck, type TerrainSampler } from '../mission/plan';
import { roofRevision, roofsUnknown } from '../core/roofs';
import { obstaclesAround, routeHazards } from '../core/obstacles';
import { weatherAround, weatherLevel, weatherLine } from '../core/weather';
import { nationalUnknown } from '../core/airspace';
import { isFlying } from '../core/flight';
import { reconSvg } from './icons';
import { simAt, simulateFlight, type FlightSim } from '../mission/simulate';
import { createPathTable } from './PathTable';
import { detectMissionFile, fromKml, fromQgcPlan, fromWaypoints, toQgcPlan, toWaypoints } from '../mission/files';
import { emit, escapeHtml, fleetColor, formatDistance, h, on, setHtml, setText, type PanelContext } from './Panel';

/** 올릴 수 있는 가장 높은 지면 위 높이 */
const MAX_HEIGHT_M = 120;
/** 예상 비행 시간이 남은 배터리로 날 수 있는 시간의 이 비율을 넘으면 알린다 */
const BATTERY_USE_LIMIT = 0.8;

function raised(mission: Mission, byM: number): Mission {
  if (byM === 0) return mission;
  return {
    ...mission,
    name: `${mission.name} +${byM} m`,
    items: mission.items.map((it) => (it.kind === 'TAKEOFF' || it.kind === 'WAYPOINT' ? { ...it, altRelM: it.altRelM + byM } : it)),
  };
}

/** 남은 배터리로 이 임무를 마치기 빠듯하면 알리는 말. 넉넉하면 null */
function batteryNote(entry: VehicleEntry, timeS: number): string | null {
  const pct = entry.frame?.batteryPct;
  if (pct === undefined || pct === null) return null;
  const availableMin = (profileOf(entry).enduranceMin * pct) / 100;
  const needMin = timeS / 60;
  if (needMin <= availableMin * BATTERY_USE_LIMIT) return null;
  return `배터리 ${voltText(entry.frame?.batteryV ?? 0)} 로는 빠듯함 (예상 ${Math.max(1, Math.round(needMin))}분, 남은 비행 약 ${Math.round(availableMin)}분)`;
}

export function createMissionPanel(ctx: PanelContext): { el: HTMLElement; toggle(): void; isOpen(): boolean } {
  const el = h('div', 'mission-panel');
  const header = h('div', 'mission-header');
  const title = h('span', '', '임무');
  const close = h('button', 'tool-button', '✕');
  close.title = '닫기 (Esc)';
  header.append(title, close);
  const onVehicle = h('div', 'mission-section hide-on-pick');
  const who = h('div', 'mission-section hide-on-pick');
  const form = h('div', 'mission-section mission-form');
  const report = h('div', 'mission-section mission-report hide-on-pick');
  const footer = h('div', 'mission-footer hide-on-pick');
  const more = h('details', 'mission-more hide-on-pick');
  more.append(h('summary', '', '⋯'));
  const table = createPathTable(ctx);
  // 미리 날려 보기: 올리기 전에 경로를 시간 순서로 돌려 본다
  const preview = h('div', 'mission-section mission-preview hide-on-pick');
  const previewPlay = h('button', 'command mission-preview-play', '▷ 미리 날려 보기');
  const previewBar = h('input', 'mission-preview-bar');
  previewBar.type = 'range';
  previewBar.min = '0';
  previewBar.max = '1000';
  previewBar.value = '0';
  previewBar.setAttribute('aria-label', '미리 날려 보기 시각');
  const previewText = h('div', 'mission-preview-text');
  preview.append(previewPlay, previewBar, previewText);
  preview.hidden = true;
  // 길 고르기: 후보 길을 나란히 보여 주고 운용자가 고른다
  const candBox = h('div', 'mission-section mission-cands hide-on-pick');
  candBox.hidden = true;
  const sendTitle = h('div', 'mission-subtitle mission-section hide-on-pick');
  sendTitle.append(h('span', 'step-no', '3'), document.createTextNode('확인하고 보내기'));
  sendTitle.hidden = true;
  el.append(header, who, form, sendTitle, candBox, report, preview, table.el, footer, more);
  more.append(onVehicle);

  /** 순서 번호가 붙은 소제목 */
  const step = (no: number, text: string): HTMLElement => {
    const d = h('div', 'mission-subtitle');
    d.append(h('span', 'step-no', String(no)), document.createTextNode(text));
    return d;
  };
  // ----- ① 대상 -----
  who.append(step(1, '누구에게'));
  const whoRow = h('div', 'mission-targets');
  const whoNote = h('div', 'muted mission-hint hide-on-draft');
  who.append(whoRow, whoNote);
  /** 직접 고른 기체. 비어 있으면 화면에서 선택한 기체 한 대 */
  const picked = new Set<number>();
  let whoKey = '';

  function targets(): VehicleEntry[] {
    const state = ctx.store.state;
    const live = Object.values(state.vehicles).filter((v) => v.frame);
    // 지도만 보이는 화면: 대상을 여기서 따로 고르지 않는다. 아래 줄에서 고른 한 대 또는 전체가 그대로 대상이다
    if (document.body.classList.contains('lean')) {
      if (state.groupAll && live.length > 1) return groupMembers(state);
      const sel = ctx.store.selected;
      return sel?.frame ? [sel] : [];
    }
    const chosen = live.filter((v) => picked.has(v.info.sysId));
    if (chosen.length) return chosen;
    const one = ctx.store.selected;
    return one?.frame ? [one] : [];
  }

  /** 명령 창의 범위(한 대/전체)를 여기서 고른 대상과 맞춘다: 대상을 두 군데서 따로 정하지 않게 */
  function syncScope(): void {
    const live = Object.values(ctx.store.state.vehicles).filter((v) => v.frame);
    const now = targets();
    const all = live.length > 1 && now.length === live.length;
    if (now.length === 1 && ctx.store.state.selectedSysId !== now[0].info.sysId) ctx.session.select(now[0].info.sysId);
    // 지도만 보이는 화면에서는 대상을 아래에서 고른다: 여기서 범위를 바꾸지 않는다 (일부만 묶은 것이 풀린다)
    if (document.body.classList.contains('lean')) return;
    if (ctx.store.state.groupAll !== all) { if (all) ctx.session.selectGroup(null); else if (now[0]) ctx.session.select(now[0].info.sysId); }
  }

  function renderTargets(): void {
    const state = ctx.store.state;
    const live = Object.values(state.vehicles).filter((v) => v.frame);
    const now = targets().map((v) => v.info.sysId);
    const key = `${live.map((v) => v.info.sysId).join(',')}|${now.join(',')}|${working}`;
    if (key === whoKey) return;
    whoKey = key;
    whoRow.textContent = '';
    for (const v of live) {
      // 여러 대면 번호만 (30대도 두 줄에 들어가게)
      const b = h('button', `chip mission-target${now.includes(v.info.sysId) ? ' selected' : ''}`, live.length > 6 ? String(v.info.sysId) : vehicleName(v.info.sysId));
      b.disabled = working;
      b.title = `${profileOf(v).label} · 누르면 대상에 넣거나 뺍니다`;
      b.addEventListener('click', () => {
        // 지도만 보이는 화면: 아래 줄의 묶음과 같은 것을 여기서도 고친다 (여러 대에 한 번에 내리려고)
        if (document.body.classList.contains('lean')) {
          const set = new Set(now);
          if (set.has(v.info.sysId)) set.delete(v.info.sysId);
          else set.add(v.info.sysId);
          if (!set.size) return;
          clearDrafts();
          ctx.session.selectGroup([...set]);
          render();
          return;
        }
        // 처음 누를 때: 지금 대상(선택 기체)에서 시작해 더하거나 뺀다
        if (!picked.size) for (const id of now) picked.add(id);
        if (picked.has(v.info.sysId)) picked.delete(v.info.sysId);
        else picked.add(v.info.sysId);
        clearDrafts();
        syncScope();
        render();
      });
      whoRow.append(b);
    }
    if (live.length > 1) {
      const all = h('button', `chip mission-target${now.length === live.length ? ' selected' : ''}`, `전체 ${live.length}대`);
      all.disabled = working;
      all.addEventListener('click', () => {
        const wasAll = now.length === live.length;
        if (document.body.classList.contains('lean')) {
          clearDrafts();
          if (wasAll) ctx.session.select(ctx.store.state.selectedSysId ?? live[0].info.sysId);
          else ctx.session.selectGroup(null);
          render();
          return;
        }
        picked.clear();
        if (!wasAll) for (const v of live) picked.add(v.info.sysId);
        clearDrafts();
        syncScope();
        render();
      });
      whoRow.append(all);
      // 대수로 고르기: 하나씩 누르지 않고 앞 번호부터 N대
      for (const n of [3, 5, 10, 20]) {
        if (n >= live.length) continue;
        const ids = live.map((v) => v.info.sysId).sort((a, b) => a - b).slice(0, n);
        const b = h('button', `chip mission-target mission-count${now.length === n && ids.every((id) => now.includes(id)) ? ' selected' : ''}`, `${n}대`);
        b.disabled = working;
        b.title = `${ids[0]}번부터 ${ids[n - 1]}번까지 ${n}대`;
        b.addEventListener('click', () => {
          clearDrafts();
          if (document.body.classList.contains('lean')) ctx.session.selectGroup(ids);
          else { picked.clear(); for (const id of ids) picked.add(id); syncScope(); }
          render();
        });
        whoRow.append(b);
      }
    }
    setText(whoNote, !live.length ? '연결된 기체가 없습니다.'
      : now.length > 1 ? `군집 ${now.length}대: 정찰 구역을 나눠 맡기고, 높이를 ${SWARM_ALT_STEP_M} m 씩 벌립니다.`
        : '여러 대를 고르면 구역을 나눠 맡는 군집 임무가 됩니다.');
  }

  // ----- ② 경로 -----
  const numberInput = (parent: HTMLElement, label: string, value: number, min: number, max: number): HTMLInputElement => {
    const [sign, unit, tip] = label.split('|');
    const wrap = h('label', 'mchip');
    wrap.title = tip ?? '';
    wrap.append(h('span', 'mchip-sign', sign));
    const input = h('input');
    input.type = 'number';
    input.value = String(value);
    input.min = String(min);
    input.max = String(max);
    wrap.append(input, h('span', 'mchip-unit', unit ?? ''));
    parent.append(wrap);
    return input;
  };
  const formTitle = step(2, '무엇을 · 고르고 지도에서 찍기');
  formTitle.classList.add('hide-on-pick');
  form.append(formTitle);
  const height = numberInput(form, '높이|m|지면 위 높이', 40, 15, MAX_HEIGHT_M);
  height.parentElement?.classList.add('hide-on-pick');

  const reconBox = h('div', 'mission-kind');
  reconBox.append(h('div', 'mission-kind-title hide-on-pick', '정찰'));
  const reconGrid = h('div', 'mission-grid2 hide-on-pick');
  // 기본값은 건물이 많은 곳에서도 첫 시도에 통과하기 쉬운 작은 구역 (크게 잡으면 높은 건물을 넘느라 높이 상한에 걸린다)
  const reconWidth = numberInput(reconGrid, '가로|m|구역 가로', 150, 60, 2000);
  const reconLength = numberInput(reconGrid, '세로|m|구역 세로', 120, 60, 2000);
  const reconRadius = numberInput(reconGrid, '반지름|m|선회 반지름', 60, 30, 1000);
  const reconLaps = numberInput(reconGrid, '횟수|회|도는 횟수 (0 = 계속)', 3, 0, 50);
  reconLaps.title = '선회 감시·경계 순찰에서 도는 횟수. 0 을 넣으면 멈출 때까지 계속 돕니다';
  const pickRow = h('div', 'mission-pick-row');
  /** 방식마다: 무엇을 하는지(누르기 전에 읽는 말) */
  const KIND_HELP: Record<ReconKind, string> = {
    grid: '가로×세로 구역을 빠짐없이 훑습니다. 군집이면 구역을 띠로 나눠 맡습니다',
    orbit: '한 지점을 반지름만큼 떨어져 둘러 돕니다. 군집이면 원 위에 고르게 벌려 섭니다',
    perimeter: '가로×세로 구역의 둘레를 돕니다. 군집이면 둘레 위에 같은 거리로 벌려 섭니다',
    spiral: '고른 지점에서 시작해 바깥으로 넓혀 가며 찾습니다 (한 변 = 가로·세로 중 큰 값). 군집이면 안쪽·바깥쪽 띠로 나눠 맡습니다',
  };
  const KINDS: ReconKind[] = ['grid', 'orbit', 'perimeter', 'spiral'];
  const pickButtons = new Map<ReconKind, HTMLButtonElement>();
  for (const kind of KINDS) {
    const b = h('button', 'command plain mkind');
    b.innerHTML = `${reconSvg(kind, 26)}<span>${RECON_LABEL[kind]}</span>`;
    b.title = KIND_HELP[kind];
    pickButtons.set(kind, b);
    pickRow.append(b);
  }
  // 직접 찍기: 지도에 경유점을 차례로 찍고 Enter (또는 완료)
  const pathButton = h('button', 'command plain mkind');
  pathButton.innerHTML = `${reconSvg('path', 26)}<span>직접 찍기</span>`;
  pathButton.title = '지도에 경유점을 차례로 찍습니다 · Enter 완료 · ⌫ 마지막 점 지우기 · Esc 취소';
  pickRow.prepend(pathButton);
  // 수송: 목적지 한 곳만 찍으면 안전한 길 → 내려놓기 → 복귀
  const deliveryButton = h('button', 'command plain mkind');
  deliveryButton.innerHTML = `${reconSvg('delivery', 26)}<span>수송</span>`;
  deliveryButton.title = '목적지를 한 곳 찍으면 높은 건물·금지 구역을 돌아가는 길로 가서 짐을 내려놓고 돌아옵니다';
  pickRow.append(deliveryButton);
  deliveryButton.addEventListener('click', () => {
    const on = ctx.store.state.pickingRecon === 'delivery';
    ctx.store.update((s) => { s.pickingRecon = on ? null : 'delivery'; s.pickingPath = null; s.pickingGoto = false; s.pickingPoint = null; });
  });
  const pathDone = h('button', 'command confirm-yes mission-path-done', '완료');
  pathButton.addEventListener('click', () => {
    const on = !!ctx.store.state.pickingPath;
    ctx.store.update((s) => { s.pickingPath = on ? null : []; s.pickingRecon = null; s.pickingGoto = false; s.pickingPoint = null; });
  });
  /** 지오펜스의 높이·반경과 금지 구역 안에서 길을 낸다 */
  let limits: RouteLimits | null = null;
  const limitsFrom = (home: GeoPoint): RouteLimits => {
    const { fence, zones } = ctx.store.state.airspace;
    return limits = {
      capM: fence.enabled ? fence.maxAltM : Number.POSITIVE_INFINITY,
      closed: (p) => (fence.enabled && distanceM(home, p) > fence.radiusM - 10) || zones.some((z) => z.kind === 'prohibited' && distanceM(z.center, p) < z.radiusM + 10),
    };
  };
  const finishPath = (): void => {
    const pts = ctx.store.state.pickingPath ?? [];
    if (pts.length < 2) return;
    lastPick = null;
    ctx.store.update((s) => { s.pickingPath = null; });
    const list = targets();
    // 여러 대를 골라 두었으면 지금 보고 있는 기체의 경로다 (다 찍은 뒤에 거절하지 않는다)
    const entry = list.find((v) => v === ctx.store.selected) ?? list[0];
    if (!entry) return fail('대상 기체가 없습니다');
    const home = entry.info.home;
    if (!home) return fail('이륙 지점을 아직 못 받음 · GPS 고정 후 다시');
    const bad = heightProblem(1);
    if (bad) return fail(bad);
    working = true;
    workingSince = Date.now();
    message = '길 후보를 찾는 중';
    render();
    const hgt = Number(height.value);
    void offer(entry, home, hgt, pts, (lim, heightM) => buildWaypointRoute(home, pts, { heightM }, profileOf(entry).cruiseMs, ctx.session.samplerFor(entry.info.sysId), lim));
  };
  pathDone.addEventListener('click', finishPath);
  on(ctx.bus, 'draft-edited', () => { uploaded = []; message = ''; if (!open) toggle(); });
  on(ctx.bus, 'path-done', () => { if (!open) toggle(); finishPath(); });
  const pickNote = h('div', 'muted mission-hint');
  const reconRoadLen = numberInput(reconGrid, '도로|m|도로 정찰 길이 (지도 오른쪽 클릭 → 도로 정찰)', 600, 100, 6000);
  reconRoadLen.title = '도로 정찰: 고른 지점을 가운데로 이 길이만큼 도로를 따라갔다가 같은 길로 돌아옵니다';
  reconBox.append(reconGrid, pickRow, pathDone, pickNote);
  // 표적 목록: 지도에서 오른쪽 클릭 → 표적으로 표시
  const targetBox = h('div', 'mission-targets hide-on-pick');
  reconBox.append(targetBox);
  let targetKey = '';
  const renderMarks = (): void => {
    const list = ctx.store.state.targets;
    const key = list.map((t) => t.id + ':' + t.note).join(',');
    if (key === targetKey) return;
    targetKey = key;
    targetBox.textContent = '';
    if (!list.length) return;
    targetBox.append(h('div', 'mission-kind-title', `표적 ${list.length}개`));
    for (const t of list) {
      const row = h('div', 'mission-target-row');
      const time = new Date(t.atMs).toLocaleTimeString('ko-KR', { hour12: false });
      row.append(h('span', 'mission-target-name', `표적 ${t.id}`), h('span', 'muted', `${t.latDeg.toFixed(5)}, ${t.lonDeg.toFixed(5)} · ${time}`));
      const watch = h('button', 'command plain', '선회 감시');
      watch.title = '이 표적을 둘러 도는 경로를 만듭니다 (반지름·횟수는 위 값)';
      watch.addEventListener('click', () => emit(ctx.bus, 'recon-picked', { kind: 'orbit', point: { latDeg: t.latDeg, lonDeg: t.lonDeg } }));
      const look = h('button', 'command plain', '보기');
      look.title = '지도를 이 표적으로 옮깁니다';
      look.addEventListener('click', () => emit(ctx.bus, 'target-focus', t.id));
      const del = h('button', 'command plain', '지우기');
      del.addEventListener('click', () => ctx.store.update((st) => { st.targets = st.targets.filter((x) => x.id !== t.id); saveTargets(st.targets); }));
      row.append(watch, look, del);
      targetBox.append(row);
    }
  };
  ctx.store.subscribe(renderMarks);
  renderMarks();
  form.append(reconBox);

  // 시험 비행용이라 평소에는 접어 둔다 (배정 결과가 아래로 밀리지 않게)
  const eightBox = h('details', 'mission-kind hide-on-pick hide-on-draft');
  eightBox.append(h('summary', '', '시험 비행 · 이륙 지점 중심 8자'));
  const eightGrid = h('div', 'mission-grid2');
  const radius = numberInput(eightGrid, '8자|m|8자 고리 반지름', 40, 30, 1000);
  const loopWrap = h('label', 'check', '');
  const loop = h('input');
  loop.type = 'checkbox';
  loopWrap.append(loop, document.createTextNode(' 멈출 때까지 반복'));
  eightGrid.append(loopWrap);
  const build = h('button', 'command plain', '8자 경로 만들기');
  eightBox.append(eightGrid, build);
  more.append(eightBox);

  // 임무 파일: 다른 GCS 와 주고받는다 (QGroundControl .plan, Mission Planner .waypoints, 경로 KML)
  const fileBox = h('details', 'mission-kind hide-on-pick');
  fileBox.append(h('summary', '', '임무 파일 · 불러오기 / 저장'));
  const fileRow = h('div', 'mission-grid2');
  const fileOpen = h('button', 'command plain', '파일 불러오기');
  fileOpen.title = '.plan (QGroundControl) · .waypoints (Mission Planner) · .kml (경로선)';
  const savePlan = h('button', 'command plain', '.plan 으로 저장');
  const saveWp = h('button', 'command plain', '.waypoints 로 저장');
  fileRow.append(fileOpen, savePlan, saveWp);
  fileBox.append(fileRow, h('div', 'airspace-note', '불러온 임무도 올리기 전에 지형·건물·공역 점검을 똑같이 거칩니다. 저장은 지금 만들어 둔(아직 올리지 않은) 한 대짜리 임무를 내보냅니다.'));
  more.append(fileBox);

  const startPick = (kind: ReconKind): void => {
    const now = ctx.store.state.pickingRecon;
    ctx.store.update((s) => { s.pickingRecon = now === kind ? null : kind; s.pickingGoto = false; s.pickingPoint = null; });
  };
  for (const [kind, b] of pickButtons) b.addEventListener('click', () => startPick(kind));

  // ----- ④ ⑤ 올리기·시작 -----
  const upload = h('button', 'command confirm-yes', '기체에 올리기');
  const discard = h('button', 'command plain', '✕');
  discard.title = '만든 경로 지우기';
  const start = h('button', 'command confirm-yes mission-start', '임무 시작');
  const why = h('div', 'mission-why');
  // 올리기와 시작을 한 번에: 흔한 경우(만들고 바로 보낸다)가 한 번 누르기로 끝난다. 올리기만 하려면 옆의 작은 단추
  const uploadOnly = h('button', 'command mission-upload-only', '올리기만');
  let autoStart = false;
  uploadOnly.addEventListener('click', () => { autoStart = false; uploadJob(); });
  // 시작 확인: 무슨 일이 일어나는지 말하고, 시작과 취소를 나란히 둔다
  const startAsk = h('div', 'mission-start-ask');
  startAsk.hidden = true;
  const startCancel = h('button', 'command plain mission-start-cancel', '취소');
  startCancel.hidden = true;
  footer.append(why, upload, uploadOnly, discard, startAsk, start, startCancel);

  let open = false;
  let check: MissionCheck | null = null;
  let checkedFor = '';
  /** 군집 임무의 기체별 점검 결과 */
  let fleetChecks = new Map<number, MissionCheck>();
  let fleetCheckedFor = '';
  let message = '';
  let working = false;
  /** 오래 걸리는 일을 시작한 시각 (경과 시간을 보여 준다) */
  let workingSince = 0;
  /** 방금 임무를 올린 기체들 (바로 시작할 수 있게) */
  let uploaded: number[] = [];
  let startArmed = false;
  let startTimer: number | undefined;

  const fleetKey = (fleet: FleetDraftItem[] | null): string => (fleet ? `${fleet.map((it) => `${it.sysId}:${it.mission.createdAtMs}:${homeKey(ctx.store.state.vehicles[it.sysId])}`).join(';')}|${airKey()}|${ctx.store.state.terrain}|${roofRevision()}` : '');

  function clearDrafts(): void {
    candidates = [];
    check = null;
    fleetChecks = new Map();
    message = '';
    if (ctx.store.state.draftMission) ctx.session.setDraft(null);
    if (ctx.store.state.fleetDraft) ctx.session.setFleetDraft(null);
  }

  /** 높이 값과 대상 수가 올릴 수 있는 범위인지. 문제가 있으면 알리는 말 */
  function heightProblem(count: number): string | null {
    const hgt = Number(height.value);
    if (!(hgt >= 15 && hgt <= MAX_HEIGHT_M)) return `높이는 15~${MAX_HEIGHT_M} m 사이로 넣으세요.`;
    const layers = Math.min(count, SWARM_LAYERS) - 1;
    const top = hgt + layers * SWARM_ALT_STEP_M;
    if (top > MAX_HEIGHT_M) return `높이를 ${MAX_HEIGHT_M - layers * SWARM_ALT_STEP_M} m 이하로 (층 간격 ${SWARM_ALT_STEP_M} m)`;
    return null;
  }

  function fail(text: string): void {
    working = false;
    message = text;
    render();
  }

  /** 작성 중인 임무의 주인. 만든 뒤 다른 기체를 골라도 바뀌지 않는다 (높이가 그 기체의 이륙 지점 기준이다) */
  function draftOwner(): VehicleEntry | null {
    const { draftMission, draftSysId, vehicles } = ctx.store.state;
    return draftMission ? vehicles[draftSysId ?? -1] ?? null : null;
  }
  /** 점검 결과가 유효한 조건: 임무·기체·이륙 지점·공역 설정이 그대로여야 한다 */
  const homeKey = (v: VehicleEntry | null | undefined): string => { const p = v?.info.home; return p ? `${p.latDeg.toFixed(6)},${p.lonDeg.toFixed(6)},${p.altMslM.toFixed(0)}` : ''; };
  let airSeen: unknown = null;
  let airNo = 0;
  const airKey = (): number => { if (airSeen !== ctx.store.state.airspace) { airSeen = ctx.store.state.airspace; airNo += 1; } return airNo; };
  const draftKey = (): string => { const s = ctx.store.state; return s.draftMission ? `${s.draftMission.createdAtMs}|${s.draftSysId}|${homeKey(draftOwner())}|${airKey()}|${s.terrain}|${roofRevision()}` : ''; };
  async function checkOne(mission: Mission, entry: VehicleEntry | undefined): Promise<MissionCheck> {
    const s = ctx.store.state;
    const rtl = entry?.tuned?.RTL_ALT; // cm
    const result = await checkMission(mission, entry?.info.home ?? null, ctx.session.samplerFor(entry?.info.sysId ?? null), s.terrain === 'world', s.airspace, s.national, typeof rtl === 'number' ? rtl / 100 : null);
    // 건물·지형 자료에 없는 것: 송전선·철탑·굴뚝 (높이가 없어 막지는 않고 알린다)
    const home = entry?.info.home;
    if (home) {
      const obstacles = await obstaclesAround(home);
      const legs = flightLegs(mission, home).flatMap((l, i) => (i ? [l.b] : [l.a, l.b]));
      if (!obstacles.have) result.notes.push('송전선·철탑 자료가 없음. 직접 확인');
      else result.notes.push(...routeHazards(legs, obstacles));
    }
    if (home) {
      const w = await weatherAround(home);
      if (!w) result.notes.push('기상 예보를 받지 못함. 바람·비 직접 확인');
      else result.notes.push(`${weatherLevel(w) === 'ok' ? '기상' : '기상 주의'}: ${weatherLine(w)}`);
    }
    if (roofsUnknown(missionPath(mission))) result.notes.push('실사 건물 모형을 받지 못한 구간이 있음. 건물 대장 높이로 계산함 (옥탑·난간은 빠질 수 있음)');
    if (nationalUnknown(missionPath(mission), ctx.store.state.nationalCells)) result.notes.push('국가 공역 자료를 받지 못한 구간이 있음. 비행금지·관제권인지 직접 확인');
    return result;
  }

  async function runCheck(): Promise<void> {
    const draft = ctx.store.state.draftMission;
    const entry = draftOwner();
    if (!draft || !entry) {
      check = null;
      return;
    }
    const key = draftKey();
    checkedFor = key;
    check = null;
    const result = await checkOne(draft, entry);
    if (draftKey() !== key) return; // 그사이 경로나 공역이 바뀌었다
    check = result;
    render();
  }

  async function runFleetCheck(): Promise<void> {
    const fleet = ctx.store.state.fleetDraft;
    if (!fleet) return;
    const key = fleetKey(fleet);
    fleetCheckedFor = key;
    const state = ctx.store.state;
    const results = await Promise.all(fleet.map((item) => checkOne(item.mission, state.vehicles[item.sysId])));
    if (fleetKey(ctx.store.state.fleetDraft) !== key) return; // 그사이 다시 만들었다
    fleetChecks = new Map(fleet.map((item, i) => [item.sysId, results[i]]));
    render();
  }

  /** 만든 임무를 작성 중인 임무로 놓는다: 한 대면 한 대짜리, 여러 대면 군집 */
  function place(items: FleetDraftItem[], keepCandidates = false): void {
    if (!keepCandidates) candidates = [];
    working = false;
    message = limits?.detoured ? `높은 건물은 돌아감${limits.detoured.dropped ? ` · ${limits.detoured.dropped}점 뺌` : ''}` : '';
    limits = null;
    check = null;
    fleetChecks = new Map();
    uploaded = [];
    if (items.length === 1) {
      // 지도는 선택한 기체의 이륙 지점을 기준으로 경로를 그리므로, 대상 기체를 선택해 둔다
      if (ctx.store.state.selectedSysId !== items[0].sysId) ctx.session.select(items[0].sysId);
      ctx.session.setDraft(items[0].mission, items[0].sysId);
    } else ctx.session.setFleetDraft(items);
    // 결과가 바로 보이게 그 자리로 내린다
    window.requestAnimationFrame(() => { el.scrollTop = Math.max(0, report.offsetTop - header.offsetHeight - 4); });
  }

  /** 후보 길: 같은 목적지로 가는 서로 다른 길. 운용자가 견주어 보고 고른다 */
  interface Candidate { label: string; note: string; mission: Mission | null; why: string; lengthM: number; timeS: number; topM: number; clearM: number | null; ok: boolean }
  let candidates: Candidate[] = [];
  let candidateSysId = -1;
  let candidateAt = 0;
  const simOf = (v: VehicleEntry, mission: Mission): FlightSim | null => {
    const home = v.info.home;
    if (!home) return null;
    const p = profileOf(v);
    const rtl = v.tuned?.RTL_ALT;
    return simulateFlight(mission, home, { cruiseMs: p.cruiseMs, returnMs: p.returnSpeedMs, climbMs: 2.5, descentMs: p.descentMs, rtlAltM: typeof rtl === 'number' ? rtl / 100 : null });
  };
  async function offer(entry: VehicleEntry, home: GeoPoint, hgt: number, stops: GeoPoint[], make: (limits: RouteLimits, heightM: number) => Promise<Mission>): Promise<void> {
    // 돌아가는 길의 기준 높이: 들러야 하는 곳들에 닿는 데 어차피 필요한 높이. 그보다 높은 산·건물만 돌아간다
    // (이륙 지점 기준 높이만 쓰면, 목적지가 조금만 높은 땅에 있어도 "갈 수 없음"이 된다)
    const homeMsl = entry.info.home?.altMslM ?? 0;
    const grounds = await ctx.session.samplerFor(entry.info.sysId)(stops).catch(() => [] as Array<number | null>);
    const low = Math.max(hgt, ...grounds.map((g) => (g === null || g === undefined ? hgt : Math.ceil(g - homeMsl + hgt))));
    const fenceNow = ctx.store.state.airspace.fence;
    const high = Math.min(hgt + 30, MAX_HEIGHT_M, fenceNow.enabled ? fenceNow.maxAltM - 10 : MAX_HEIGHT_M);
    const kinds: Array<{ label: string; note: string; extra: Partial<RouteLimits>; heightM?: number }> = [
      { label: '빠른 길', note: '넘을 수 있는 건물은 넘어간다', extra: {} },
      { label: '낮게 도는 길', note: `${low} m 넘게 올라가지 않고, 그보다 높은 산·건물은 돌아간다`, extra: { avoidAboveM: low } },
      { label: '멀리 도는 길', note: '높은 산·건물에서 40 m 넘게 떨어져 돌아간다', extra: { avoidAboveM: low, marginM: 40 } },
      ...(high >= hgt + 10 ? [{ label: '높게 가는 길', note: `${high} m 로 올라가 건물·나무와 여유를 더 둔다 (오르내리는 시간이 더 든다)`, extra: {}, heightM: high }] : []),
    ];
    const made: Candidate[] = [];
    for (const k of kinds) {
      const c: Candidate = { label: k.label, note: k.note, mission: null, why: '', lengthM: 0, timeS: 0, topM: 0, clearM: null, ok: false };
      try {
        const mission = await make({ ...limitsFrom(home), ...k.extra }, k.heightM ?? hgt);
        const sim = simOf(entry, mission);
        const result = await checkOne(mission, entry);
        Object.assign(c, { mission, lengthM: sim?.lengthM ?? result.totalDistanceM, timeS: sim?.totalS ?? 0, topM: Math.max(...mission.items.map((it) => it.altRelM)), clearM: result.minClearanceM, ok: result.ok, why: result.ok ? '' : (result.problems[0] ?? '올릴 수 없음') });
      } catch (err) {
        c.why = err instanceof Error ? err.message : String(err);
      }
      // 앞의 것과 같은 길이면 보여 주지 않는다 (돌아갈 것이 없으면 세 길이 같다)
      if (c.mission && made.some((m) => m.mission && Math.abs(m.lengthM - c.lengthM) < 5 && Math.abs(m.topM - c.topM) < 1)) continue;
      made.push(c);
    }
    const first = made.findIndex((c) => c.ok);
    const at = first >= 0 ? first : made.findIndex((c) => c.mission);
    if (at < 0) return fail(`경로를 만들지 못했습니다: ${made[0]?.why ?? ''}`);
    limits = null;
    place([{ sysId: entry.info.sysId, mission: made[at].mission!, label: '', lengthM: 0, timeS: 0 }]);
    candidates = made;
    candidateSysId = entry.info.sysId;
    candidateAt = at;
    render();
  }
  const clockOf = (s: number): string => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  function showCandidates(): void {
    const s = ctx.store.state;
    const on = candidates.length > 1 && !!s.draftMission && s.draftSysId === candidateSysId;
    candBox.hidden = !on;
    if (!on) return;
    const key = candidates.map((c, i) => `${c.label}${c.lengthM.toFixed(0)}${c.ok}${i === candidateAt}`).join('|');
    if (candBox.dataset.key === key) return;
    candBox.dataset.key = key;
    candBox.textContent = '';
    candBox.append(h('div', 'mission-cands-title', '길 고르기 · 눌러서 견주어 보세요'));
    candidates.forEach((c, i) => {
      const b = h('button', `mission-cand${i === candidateAt ? ' on' : ''}${c.mission ? '' : ' none'}`);
      b.disabled = !c.mission;
      b.title = c.note;
      const head = h('b', '', c.label);
      const body = h('span', '', c.mission
        ? `${formatDistance(c.lengthM)} · ${clockOf(c.timeS)} · 최고 ${Math.round(c.topM)} m${c.clearM === null ? '' : ` · 여유 ${Math.round(c.clearM)} m`}${c.ok ? '' : ' · 점검 걸림'}`
        : `만들 수 없음 · ${c.why}`);
      b.append(head, body);
      b.addEventListener('click', () => {
        if (!c.mission || i === candidateAt) return;
        candidateAt = i;
        check = null;
        uploaded = [];
        ctx.session.setDraft(c.mission, candidateSysId);
        render();
      });
      candBox.append(b);
    });
  }

  /** 마지막으로 만든 경로의 종류와 자리: 그 종류에 쓰는 값만 보여 주고, 값을 고치면 같은 자리에 다시 만든다 */
  let lastPick: { kind: ReconKind | 'road' | 'delivery'; point: GeoPoint } | null = null;
  const FIELDS: Record<ReconKind | 'road' | 'delivery', HTMLInputElement[]> = {
    grid: [reconWidth, reconLength], orbit: [reconRadius, reconLaps], perimeter: [reconWidth, reconLength, reconLaps], spiral: [reconWidth, reconLength],
    road: [reconRoadLen], delivery: [],
  };
  const showFields = (): void => {
    const s = ctx.store.state;
    const kind = s.pickingRecon ?? (s.draftMission || s.fleetDraft ? lastPick?.kind : null) ?? null;
    const shown = new Set<HTMLInputElement>(kind ? FIELDS[kind] : []);
    for (const input of [reconWidth, reconLength, reconRadius, reconLaps, reconRoadLen]) if (input.parentElement) input.parentElement.hidden = !shown.has(input);
  };
  const again = (): void => {
    const s = ctx.store.state;
    if (!lastPick || working || !(s.draftMission || s.fleetDraft)) return;
    const { kind, point } = lastPick;
    emit(ctx.bus, kind === 'road' ? 'recon-road-picked' : kind === 'delivery' ? 'delivery-picked' : 'recon-picked', kind === 'road' || kind === 'delivery' ? { point } : { kind, point });
  };
  for (const input of [height, reconWidth, reconLength, reconRadius, reconLaps, reconRoadLen]) input.addEventListener('change', again);

  on<{ kind: ReconKind; point: GeoPoint; size?: { w?: number; l?: number; r?: number } }>(ctx.bus, 'recon-picked', ({ kind, point, size: dragged }) => {
    lastPick = { kind, point };
    // 지도에서 끌어 정한 크기를 칸에 넣는다 (그 뒤로는 칸에서 고쳐도 된다)
    if (dragged?.w) reconWidth.value = String(dragged.w);
    if (dragged?.l) reconLength.value = String(dragged.l);
    if (dragged?.r) reconRadius.value = String(dragged.r);
    if (!open) toggle();
    const list = targets();
    const missing = list.filter((v) => !v.info.home);
    if (!list.length) return fail('대상 기체가 없습니다. 위에서 기체를 고르세요.');
    if (missing.length) return fail(`이륙 지점(홈)을 아직 받지 못했습니다: ${missing.map((v) => vehicleName(v.info.sysId)).join(', ')}. GPS 고정 후 다시 시도하세요.`);
    const hgt = Number(height.value);
    let w = Number(reconWidth.value);
    const l = Number(reconLength.value);
    const r = Number(reconRadius.value);
    const laps = Math.round(Number(reconLaps.value));
    // 군집 격자 수색: 한 대가 맡는 띠가 25 m 보다 좁으면 기체끼리 붙는다 → 구역 가로를 대수에 맞게 넓힌다
    if (kind === 'grid' && list.length > 1 && w < list.length * 25) {
      w = Math.min(2000, list.length * 25);
      reconWidth.value = String(w);
    }
    const bad = heightProblem(list.length);
    if (bad) return fail(bad);
    if (!(w >= 60 && w <= 2000) || !(l >= 60 && l <= 2000) || !(r >= 30 && r <= 1000) || !(laps >= 0 && laps <= 50)) {
      return fail('정찰 값을 확인하세요: 수색 60~2000 m, 선회 반지름 30~1000 m, 횟수 0~50.');
    }
    const size = Math.max(w, l); // 확대 수색의 한 변
    // 지오펜스 밖을 고른 것은 지면을 읽기 전에 바로 알린다 (먼 곳일수록 읽는 데 오래 걸린다)
    const fence = ctx.store.state.airspace.fence;
    if (fence.enabled) {
      const reach = kind === 'orbit' ? r : kind === 'spiral' ? (size * Math.SQRT2) / 2 : Math.hypot(w, l) / 2;
      const far = list.map((v) => ({ v, d: distanceM(v.info.home!, point) })).filter(({ d }) => d - reach > fence.radiusM);
      if (far.length) {
        return fail(`고른 지점이 지오펜스 밖입니다: ${far.map(({ v, d }) => `${vehicleName(v.info.sysId)} 이륙 지점에서 ${formatDistance(d)}`).join(', ')} (허용 반경 ${fence.radiusM} m). 더 가까운 곳을 고르거나 「공역 · 펜스」에서 반경을 확인하세요.`);
      }
    }
    working = true;
    workingSince = Date.now();
    message = list.length > 1 ? `${list.length}대 경로 계산 중` : '경로 계산 중';
    render();
    // 지형 자료와 기체의 높이 기준 차이는 기체마다 다르다 → 저마다의 기준으로 읽는다
    const sampleOf = (v: VehicleEntry): TerrainSampler => ctx.session.samplerFor(v.info.sysId);
    const job = async (): Promise<FleetDraftItem[]> => {
      if (list.length === 1) {
        const entry = list[0];
        const home = entry.info.home!;
        const cruise = profileOf(entry).cruiseMs;
        const sample = sampleOf(entry);
        const mission = kind === 'grid' ? await buildGridSearch(home, point, { widthM: w, lengthM: l, heightM: hgt }, cruise, sample, limitsFrom(home))
          : kind === 'orbit' ? await buildOrbit(home, point, { radiusM: r, heightM: hgt, laps }, cruise, sample)
            : kind === 'perimeter' ? await buildPerimeter(home, point, { widthM: w, lengthM: l, heightM: hgt, laps }, cruise, sample)
              : await buildSpiral(home, point, { sizeM: size, heightM: hgt }, cruise, sample, limitsFrom(home));
        return [{ sysId: entry.info.sysId, mission, label: '', lengthM: 0, timeS: 0 }];
      }
      const members: SwarmMember[] = list.map((v) => ({
        sysId: v.info.sysId,
        // 날고 있으면 지금 위치에서, 땅에 있으면 이륙 지점에서 출발한다
        position: v.frame && isFlying(v.frame) ? { latDeg: v.frame.latDeg, lonDeg: v.frame.lonDeg } : v.info.home!,
        cruiseMs: profileOf(v).cruiseMs,
      }));
      const once = kind === 'grid' ? planSwarmGrid(point, { widthM: w, lengthM: l, heightM: hgt }, members)
        : kind === 'orbit' ? planSwarmOrbit(point, r, members)
          : kind === 'perimeter' ? planSwarmPerimeter(point, w, l, members)
            : planSwarmSpiral(point, size, hgt, members);
      const shares = isLoopKind(kind) ? once.map((s, i) => withLaps(s, laps, members[i].cruiseMs)) : once;
      const missions = await Promise.all(shares.map((share, i) => buildSwarmMission(list[i].info.home!, share, { kind, heightM: hgt, laps, cruiseMs: members[i].cruiseMs }, sampleOf(list[i]))));
      return shares.map((share, i) => ({ sysId: share.sysId, mission: missions[i], label: share.label, lengthM: share.lengthM, timeS: share.timeS }));
    };
    void job().then(place, (err: unknown) => fail(`경로를 만들지 못했습니다: ${err instanceof Error ? err.message : String(err)}`));
  });

  // 도로 정찰: 고른 지점에서 가장 가까운 실제 도로의 선형을 받아 그 위를 따라가는 경로
  on<{ point: GeoPoint }>(ctx.bus, 'recon-road-picked', ({ point }) => {
    lastPick = { kind: 'road', point };
    if (!open) toggle();
    const list = targets();
    if (list.length !== 1) return fail('도로 정찰은 한 대씩 만듭니다. 위에서 기체를 한 대만 고르세요.');
    const entry = list[0];
    const home = entry.info.home;
    if (!home) return fail(`이륙 지점(홈)을 아직 받지 못했습니다: ${vehicleName(entry.info.sysId)}. GPS 고정 후 다시 시도하세요.`);
    const hgt = Number(height.value);
    const len = Number(reconRoadLen.value);
    const bad = heightProblem(1);
    if (bad) return fail(bad);
    if (!(len >= 100 && len <= 6000)) return fail('도로 정찰 길이는 100~6000 m 로 넣으세요.');
    working = true;
    workingSince = Date.now();
    message = '도로 정찰: 도로 선형을 받고 지면·건물 높이를 읽는 중';
    render();
    const cruise = profileOf(entry).cruiseMs;
    void fetch(`/twin/road-path?lon=${point.lonDeg.toFixed(7)}&lat=${point.latDeg.toFixed(7)}&len=${len}`)
      .then((r) => { if (!r.ok) throw new Error(`도로 자료 응답 ${r.status}`); return r.json() as Promise<{ name: string; line: number[] }>; })
      .then((road) => {
        if (road.line.length < 4) throw new Error('고른 지점 60 m 안에 도로명 도로가 없습니다. 도로 위를 눌러 주세요');
        const points: GeoPoint[] = [];
        for (let i = 0; i + 1 < road.line.length; i += 2) points.push({ lonDeg: road.line[i], latDeg: road.line[i + 1] });
        return buildRoadRecon(home, { name: road.name, points }, { heightM: hgt, roundTrip: true }, cruise, ctx.session.samplerFor(entry.info.sysId), limitsFrom(home));
      })
      .then((mission) => place([{ sysId: entry.info.sysId, mission, label: '', lengthM: 0, timeS: 0 }]), (err: unknown) => fail(`도로 정찰 경로를 만들지 못했습니다: ${err instanceof Error ? err.message : String(err)}`));
  });

  // 수송: 목적지만 고르면 안전한 길 → 내려놓기 → 복귀
  on<{ point: GeoPoint }>(ctx.bus, 'delivery-picked', ({ point }) => {
    lastPick = { kind: 'delivery', point };
    if (!open) toggle();
    const list = targets();
    if (!list.length) return fail('대상 기체가 없습니다. 위에서 기체를 고르세요.');
    if (list.length > 1) {
      // 여러 대를 한꺼번에: 기체마다 제 길을 따로 내고, 내려놓는 자리는 12 m 씩 떨어뜨리고, 나는 높이는 층을 나눈다
      const missing = list.filter((v) => !v.info.home);
      if (missing.length) return fail(`이륙 지점을 아직 못 받음: ${missing.map((v) => vehicleName(v.info.sysId)).join(', ')}`);
      const badMany = heightProblem(list.length);
      if (badMany) return fail(badMany);
      working = true;
      workingSince = Date.now();
      message = `수송 ${list.length}대: 안전한 길을 찾는 중`;
      render();
      const hgt = Number(height.value);
      const cols = Math.ceil(Math.sqrt(list.length));
      void Promise.all(list.map(async (v, i): Promise<FleetDraftItem> => {
        const home = v.info.home!;
        const spot = offsetM(point, (Math.floor(i / cols) - (Math.ceil(list.length / cols) - 1) / 2) * DROP_GAP_M, ((i % cols) - (cols - 1) / 2) * DROP_GAP_M);
        const layer = i % SWARM_LAYERS;
        const cruise = profileOf(v).cruiseMs;
        const mission = await buildDelivery(home, spot, { heightM: hgt + layer * SWARM_ALT_STEP_M }, cruise, ctx.session.samplerFor(v.info.sysId), limitsFrom(home));
        const lengthM = distanceM(home, spot) * 2;
        return { sysId: v.info.sysId, mission, label: `수송 · ${hgt + layer * SWARM_ALT_STEP_M} m`, lengthM, timeS: lengthM / cruise };
      })).then((items) => place(items), (err: unknown) => fail(`수송 경로를 만들지 못했습니다: ${err instanceof Error ? err.message : String(err)}`));
      return;
    }
    const entry = list[0];
    const home = entry.info.home;
    if (!home) return fail('이륙 지점을 아직 못 받음 · GPS 고정 후 다시');
    const bad = heightProblem(1);
    if (bad) return fail(bad);
    working = true;
    workingSince = Date.now();
    message = '수송: 길 후보를 찾는 중';
    render();
    const hgt = Number(height.value);
    void offer(entry, home, hgt, [point], (lim, heightM) => buildDelivery(home, point, { heightM }, profileOf(entry).cruiseMs, ctx.session.samplerFor(entry.info.sysId), lim));
  });

  build.addEventListener('click', () => {
    const list = targets();
    const missing = list.filter((v) => !v.info.home);
    if (!list.length) return fail('대상 기체가 없습니다. 위에서 기체를 고르세요.');
    if (missing.length) return fail(`이륙 지점(홈)을 아직 받지 못했습니다: ${missing.map((v) => vehicleName(v.info.sysId)).join(', ')}. GPS 고정 후 다시 시도하세요.`);
    const r = Number(radius.value);
    const hgt = Number(height.value);
    const bad = heightProblem(list.length);
    if (bad) return fail(bad);
    if (!(r >= 30 && r <= 1000)) return fail('반지름은 30~1000 m 사이로 넣으세요.');
    working = true;
    workingSince = Date.now();
    message = '지면·건물 높이를 읽는 중';
    render();
    // 기체마다 자기 이륙 지점을 중심으로 돌고, 높이를 한 층씩 벌린다
    void Promise.all(list.map((v) => buildFigureEight(v.info.home!, { radiusM: r, heightM: hgt, loop: loop.checked }, ctx.session.samplerFor(v.info.sysId))))
      .then((missions) => place(missions.map((mission, i) => ({
        sysId: list[i].info.sysId, mission: raised(mission, (i % SWARM_LAYERS) * SWARM_ALT_STEP_M), label: `+${(i % SWARM_LAYERS) * SWARM_ALT_STEP_M} m`, lengthM: 0, timeS: 0,
      }))), (err: unknown) => fail(`경로를 만들지 못했습니다: ${err instanceof Error ? err.message : String(err)}`));
  });

  fileOpen.addEventListener('click', () => {
    const list = targets();
    if (list.length !== 1) return fail('임무 파일은 한 대에 불러옵니다. 위에서 기체를 한 대만 고르세요.');
    const entry = list[0];
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.plan,.waypoints,.kml,.txt,.json';
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return;
      void file.text().then((text) => {
        const kind = detectMissionFile(file.name, text);
        if (!kind) return fail(`${file.name}: 알 수 없는 형식입니다 (.plan · .waypoints · .kml 만 읽습니다).`);
        const got = kind === 'plan' ? fromQgcPlan(text) : kind === 'waypoints' ? fromWaypoints(text) : fromKml(text, Number(height.value) || 50);
        if (!got.mission.items.length) return fail(`${file.name}: 비행 항목이 없습니다.${got.warnings.length ? ` (${got.warnings.join(' / ')})` : ''}`);
        place([{ sysId: entry.info.sysId, mission: got.mission, label: '', lengthM: 0, timeS: 0 }]);
        message = `${file.name} 에서 ${got.mission.items.length}개 항목을 읽었습니다.${got.warnings.length ? ` 바뀌거나 빠진 것: ${got.warnings.join(' / ')}` : ''}`;
        render();
      }, (err: unknown) => fail(`파일을 읽지 못했습니다: ${err instanceof Error ? err.message : String(err)}`));
    });
    input.click();
  });
  const saveAs = (ext: 'plan' | 'waypoints'): void => {
    const draft = ctx.store.state.draftMission;
    if (!draft) return fail('저장할 임무가 없습니다. 먼저 경로를 만들거나 파일을 불러오세요 (여러 대 임무는 한 대씩 만들어 저장합니다).');
    const home = draftOwner()?.info.home ?? null;
    const text = ext === 'plan' ? toQgcPlan(draft, home) : toWaypoints(draft, home);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    a.download = `mission_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${ext}`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  savePlan.addEventListener('click', () => saveAs('plan'));
  saveWp.addEventListener('click', () => saveAs('waypoints'));

  discard.addEventListener('click', () => {
    uploaded = [];
    clearDrafts();
    render();
  });

  upload.addEventListener('click', () => { autoStart = true; uploadJob(); });
  /** 지금 고른 기체가 작성 중인 임무의 주인인가 */
  const draftMine = (): boolean => targets().some((v) => v === draftOwner());
  function uploadJob(): void {
    const state = ctx.store.state;
    const draft = state.draftMission;
    const fleet = state.fleetDraft;
    let jobs: Array<{ sysId: number; mission: Mission }> = [];
    if (fleet) {
      if (fleetCheckedFor !== fleetKey(fleet) || !fleet.every((it) => fleetChecks.get(it.sysId)?.ok)) return;
      jobs = fleet.map((it) => ({ sysId: it.sysId, mission: it.mission }));
    } else if (draft) {
      const entry = draftOwner();
      if (!entry || !check?.ok || checkedFor !== draftKey() || !draftMine()) return;
      jobs = [{ sysId: entry.info.sysId, mission: draft }];
    }
    if (!jobs.length) return;
    document.body.dataset.uploading = '1'; // 올리는 동안에는 지도에서 경로를 고치지 못한다 (올린 것과 화면이 달라진다)
    working = true;
    workingSince = Date.now();
    void (async () => {
      const done: number[] = [];
      const failed: string[] = [];
      for (let i = 0; i < jobs.length; i += 1) {
        const name = vehicleName(jobs[i].sysId);
        message = `올리는 중 ${i + 1}/${jobs.length}`;
        render();
        const result = await ctx.session.upload(jobs[i].sysId, jobs[i].mission);
        if (result.ok) done.push(jobs[i].sysId);
        else failed.push(`${name}: ${result.message ?? '사유 없음'}`);
      }
      working = false;
      delete document.body.dataset.uploading;
      uploaded = done;
      if (!failed.length) {
        message = `${done.length}대 올림 ✓`;
        clearDraftsKeepMessage();
      } else {
        message = `올리기 실패 — ${failed.join(' / ')}.${done.length ? ` 성공: ${done.map(vehicleName).join(', ')}.` : ''} 다시 올리세요. 기체에 남은 임무는 ⋯ 에서 볼 수 있습니다.`;
      }
      render();
      // 올리고 시작: 기체가 임무를 받은 것이 확인되면 바로 시작한다 (최대 4초 기다린다)
      if (autoStart && !failed.length) {
        for (let i = 0; i < 16 && !startable().length; i += 1) await new Promise((r) => setTimeout(r, 250));
        if (startable().length) { startArmed = true; start.click(); }
      }
    })();
  }

  function clearDraftsKeepMessage(): void {
    const keep = message;
    clearDrafts();
    message = keep;
  }

  /** 방금 올린 기체 가운데 지금 시작할 수 있는 것 */
  function startable(): VehicleEntry[] {
    const state = ctx.store.state;
    const now = new Set(targets()); // 올린 뒤 다른 기체를 골랐으면 그 기체만 본다
    return uploaded.map((id) => state.vehicles[id]).filter((v): v is VehicleEntry => now.has(v) && !!v?.frame && !!v.mission?.items.length && v.frame.mode !== 'AUTO');
  }

  startCancel.addEventListener('click', () => { startArmed = false; window.clearTimeout(startTimer); render(); });
  start.addEventListener('click', () => {
    const list = startable();
    if (!list.length || working) return;
    if (!startArmed) {
      // 실수로 누르지 않게 한 번 더 묻는다
      startArmed = true;
      window.clearTimeout(startTimer);
      startTimer = window.setTimeout(() => { startArmed = false; render(); }, 8000);
      render();
      return;
    }
    startArmed = false;
    window.clearTimeout(startTimer);
    working = true;
    workingSince = Date.now();
    message = '시작 중';
    render();
    void Promise.all(list.map((v) => ctx.session.command(v.info.sysId, { type: 'START_MISSION' }))).then((results) => {
      working = false;
      const refused = results.map((r, i) => (r.ok ? null : `${vehicleName(list[i].info.sysId)}: ${r.message ?? '사유 없음'}`)).filter((x): x is string => x !== null);
      message = refused.length ? `시작 거부 — ${refused.join(' / ')}` : `${list.length}대 시작 ✓`;
      if (!refused.length) uploaded = [];
      render();
    });
  });

  /** 같은 사유가 구간마다 되풀이되면 한 줄로 묶는다 ("항목 3→4 구간: 사유" → "4개 구간: 사유") */
  const grouped = (problems: string[]): string[] => {
    const count = new Map<string, number>();
    for (const p of problems) {
      const reason = /구간: (.+)$/.exec(p)?.[1] ?? p;
      count.set(reason, (count.get(reason) ?? 0) + 1);
    }
    return [...count].map(([reason, n]) => (n > 1 ? `${n}개 구간 — ${reason}` : problems.find((p) => p.endsWith(reason)) ?? reason));
  };
  /** 막힌 사유를 보고 다음에 할 일을 알려 준다 */
  const advice = (problems: string[]): string => {
    if (problems.some((p) => p.includes('높이 상한'))) return '높이 상한 초과 · 구역을 줄이거나 낮은 곳으로';
    if (problems.some((p) => p.includes('지오펜스') || p.includes('반경'))) return '펜스 밖 · 더 가까운 곳으로';
    if (problems.some((p) => p.includes('여유'))) return '지면 여유 부족 · 높이를 올리세요';
    return '';
  };
  const checkLines = (c: MissionCheck): string =>
    (c.ok ? '<div class="check ok">점검 통과: 올릴 수 있음</div>' : '')
    + grouped(c.problems).map((p) => `<div class="check fail">올릴 수 없음: ${escapeHtml(p)}</div>`).join('')
    + c.notes.map((n) => `<div class="check note">참고: ${escapeHtml(n)}</div>`).join('');

  let sims: Array<{ sysId: number; sim: FlightSim }> = [];
  let simKey = '';
  let simT = 0;
  let simTimer = 0;
  const clock = (s: number): string => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const simLongest = (): number => sims.reduce((m, it) => Math.max(m, it.sim.totalS), 0);
  function showPreview(shown: boolean): void {
    const total = simLongest();
    const first = sims[0];
    if (!first) return;
    const at = simAt(first.sim, simT);
    previewBar.value = String(total > 0 ? Math.round((simT / total) * 1000) : 0);
    setText(previewPlay, simTimer ? '❚❚ 멈춤' : '▷ 미리 날려 보기');
    setText(previewText, `${clock(simT)} / ${clock(total)}${sims.length === 1 ? ` · 높이 ${Math.round(at.altRelM)} m · ${at.item + 1}번 항목` : ` · ${sims.length}대`}`);
    emit(ctx.bus, 'route-preview', shown ? sims.map((it) => ({ sysId: it.sysId, ...simAt(it.sim, simT) })) : null);
  }
  function stopPreview(hide: boolean): void {
    if (simTimer) window.cancelAnimationFrame(simTimer);
    simTimer = 0;
    if (hide) { simT = 0; emit(ctx.bus, 'route-preview', null); setText(previewPlay, '▷ 미리 날려 보기'); previewBar.value = '0'; }
  }
  function refreshPreview(): void {
    const s = ctx.store.state;
    const list = s.draftMission && s.draftSysId != null ? [{ sysId: s.draftSysId, mission: s.draftMission }] : s.fleetDraft ?? [];
    const key = list.map((it) => `${it.sysId}:${it.mission.createdAtMs}:${it.mission.items.length}:${it.mission.items.reduce((sum, x) => sum + x.altRelM + x.latDeg + x.lonDeg + (x.raw?.params[0] ?? 0), 0).toFixed(6)}:${homeKey(s.vehicles[it.sysId])}`).join(',');
    if (key === simKey) return;
    simKey = key;
    stopPreview(true);
    sims = list.flatMap((it) => {
      const v = s.vehicles[it.sysId];
      const home = v?.info.home;
      if (!v || !home) return [];
      const p = profileOf(v);
      const rtl = v.tuned?.RTL_ALT;
      return [{ sysId: it.sysId, sim: simulateFlight(it.mission, home, { cruiseMs: p.cruiseMs, returnMs: p.returnSpeedMs, climbMs: 2.5, descentMs: p.descentMs, rtlAltM: typeof rtl === 'number' ? rtl / 100 : null }) }];
    });
    preview.hidden = !sims.length;
    if (sims.length) { const total = simLongest(); setText(previewText, `예상 ${clock(total)}`); }
  }
  previewPlay.addEventListener('click', () => {
    if (simTimer) { stopPreview(false); showPreview(true); return; }
    const total = simLongest();
    if (!(total > 0)) return;
    if (simT >= total) simT = 0;
    // 길이가 얼마든 25초쯤에 끝나게 빨리 돌린다
    const rate = Math.max(1, total / 25);
    let last = performance.now();
    const tick = (now: number): void => {
      simT = Math.min(total, simT + ((now - last) / 1000) * rate);
      last = now;
      simTimer = simT < total ? window.requestAnimationFrame(tick) : 0;
      showPreview(true);
    };
    simTimer = window.requestAnimationFrame(tick);
  });
  previewBar.addEventListener('input', () => {
    stopPreview(false);
    simT = (Number(previewBar.value) / 1000) * simLongest();
    showPreview(true);
  });

  function render(): void {
    if (!open) return;
    refreshPreview();
    showFields();
    showCandidates();
    sendTitle.hidden = !(ctx.store.state.draftMission || ctx.store.state.fleetDraft);
    const state = ctx.store.state;
    const list = targets();
    const draft = state.draftMission;
    const fleet = state.fleetDraft;
    setText(title, list.length > 1 ? `임무 · ${list.length}대` : list.length ? `임무 · ${vehicleName(list[0].info.sysId)}` : '임무');
    renderTargets();
    table.render();

    el.classList.toggle('picking', state.pickingRecon !== null || !!state.pickingPath);
    pathButton.classList.toggle('active', !!state.pickingPath);
    pathButton.disabled = working;
    pathDone.style.display = state.pickingPath ? '' : 'none';
    pathDone.disabled = (state.pickingPath?.length ?? 0) < 2;
    setText(pathDone, `완료 · ${state.pickingPath?.length ?? 0}점`);
    el.classList.toggle('has-draft', !!draft || !!fleet);
    report.classList.toggle('stale', working && (!!draft || !!fleet));
    for (const [kind, b] of pickButtons) {
      b.classList.toggle('active', state.pickingRecon === kind);
      deliveryButton.classList.toggle('active', state.pickingRecon === 'delivery');
      b.disabled = working;
    }
    setText(pickNote, '');

    const draftChecked = checkedFor === draftKey();
    if (draft && !draftChecked) void runCheck();
    if (fleet && fleetKey(fleet) !== fleetCheckedFor) void runFleetCheck();
    let html = '';
    const messageHtml = message ? `<div class="mission-message${working ? ' working' : /실패|못했|못 |없습니다|없음/.test(message) ? ' fail' : /✓/.test(message) ? ' ok' : ''}" role="status">${escapeHtml(message)}${working ? ` · ${Math.round((Date.now() - workingSince) / 1000)}초` : ''}</div>` : '';
    // 다시 만드는 동안에는 진행 문구를 맨 위에 두고 이전 결과는 흐리게 한다 (새 결과로 착각하지 않게)
    if (draft) {
      html += `<div class="mission-subtitle"><span class="step-no">3</span>점검 (올리기 전 초안)</div><div>${escapeHtml(draft.name)} · ${draft.items.length}개 항목 <span class="legend draft">지도의 주황 점선</span></div>`;
      if (!check) {
        html += '<div class="muted">올리기 전 점검 중…</div>';
      } else {
        html += `<div>총 거리 ${formatDistance(check.totalDistanceM)}${check.minClearanceM === null ? '' : ` · 가장 낮은 지면 여유 ${Math.round(check.minClearanceM)} m`}</div>`;
        html += checkLines(check);
        const tip = advice(check.problems);
        if (tip) html += `<div class="muted">${escapeHtml(tip)}</div>`;
      }
    } else if (fleet) {
      const checked = fleetCheckedFor === fleetKey(fleet);
      const longest = Math.max(...fleet.map((it) => it.timeS));
      html += `<div class="mission-subtitle"><span class="step-no">3</span>군집 배정·점검 (올리기 전 초안)</div>`;
      const blocked = checked ? fleet.filter((it) => fleetChecks.has(it.sysId) && !fleetChecks.get(it.sysId)?.ok) : [];
      if (blocked.length) {
        html += `<div class="fleet-summary fail">${fleet.length}대 중 ${blocked.length}대 올릴 수 없음 (${escapeHtml(blocked.map((it) => vehicleName(it.sysId)).join(', '))})</div>`;
        const tip = advice(blocked.flatMap((it) => fleetChecks.get(it.sysId)?.problems ?? []));
        if (tip) html += `<div class="muted">${escapeHtml(tip)}</div>`;
      } else if (longest > 0) html += `<div class="fleet-summary">${fleet.length}대 · 모두 끝나는 데 약 ${Math.max(1, Math.round(longest / 60))}분 (이착륙 시간 제외)</div>`;
      fleet.forEach((item) => {
        const v = state.vehicles[item.sysId];
        const c = checked ? fleetChecks.get(item.sysId) : undefined;
        const battery = v && item.timeS > 0 ? batteryNote(v, item.timeS) : null;
        const color = fleetColor(state.vehicles, item.sysId);
        html += `<div class="fleet-row"><div class="fleet-head"><span class="fleet-swatch" style="background:${color}"></span><b>${escapeHtml(vehicleName(item.sysId))}</b>`
          + `<span class="muted">${escapeHtml(item.label)}</span></div>`
          + `<div class="fleet-meta">${item.lengthM > 0 ? `${formatDistance(item.lengthM)} · 약 ${Math.max(1, Math.round(item.timeS / 60))}분${v ? ` (${profileOf(v).cruiseMs} m/s)` : ''} · ` : ''}경유점 ${item.mission.items.filter((it) => it.kind === 'WAYPOINT').length}`
          + `${c && c.minClearanceM !== null ? ` · 지면·건물 여유 ${Math.round(c.minClearanceM)} m` : ''}</div>`
          + (c ? checkLines(c) : '<div class="muted">올리기 전 점검 중…</div>')
          + (battery ? `<div class="check note">주의: ${escapeHtml(battery)}</div>` : '')
          + '</div>';
      });
    }
    // 한 줄 요약을 맨 위에, 기체별 내역은 접어 둔다
    let line = '';
    if (draft && check) {
      line = check.ok ? `<div class="msum ok">✓ <b>${formatDistance(check.totalDistanceM)}</b> · 경유점 ${draft.items.filter((it) => it.kind === 'WAYPOINT').length}</div>`
        : `<div class="msum fail">✕ ${escapeHtml(advice(check.problems) || grouped(check.problems)[0] || '올릴 수 없음')}</div>`;
    } else if (fleet && fleetCheckedFor === fleetKey(fleet) && fleet.every((it) => fleetChecks.has(it.sysId))) {
      const blockedNow = fleet.filter((it) => !fleetChecks.get(it.sysId)?.ok);
      const longestS = Math.max(...fleet.map((it) => it.timeS));
      line = blockedNow.length ? `<div class="msum fail">✕ ${blockedNow.length}/${fleet.length}대 — ${escapeHtml(advice(blockedNow.flatMap((it) => fleetChecks.get(it.sysId)?.problems ?? [])) || '올릴 수 없음')}</div>`
        : `<div class="msum ok">✓ <b>${fleet.length}대</b>${longestS > 0 ? ` · ${Math.max(1, Math.round(longestS / 60))}분` : ''}</div>`;
    } else if ((draft || fleet) && !working) line = '<div class="msum">점검 중…</div>';
    const detailHtml = html.replace(messageHtml, '');
    setHtml(report, (working ? messageHtml : '') + line + (!working ? messageHtml : '') + (detailHtml ? `<details class="mission-detail"><summary>자세히</summary>${detailHtml}</details>` : ''));

    const onboard = list.map((v) => {
      const m = v.mission;
      return `<div><span class="fleet-swatch" style="display:inline-block;vertical-align:middle;margin-right:6px;background:${Object.keys(state.vehicles).length > 1 ? fleetColor(state.vehicles, v.info.sysId) : 'var(--accent)'}"></span>${escapeHtml(vehicleName(v.info.sysId))}: ${m && m.items.length ? `${escapeHtml(m.name)} · ${m.items.length}개 항목` : '<span class="muted">없음</span>'}</div>`;
    }).join('');
    setHtml(onVehicle, `<div class="mission-subtitle plain">기체에 올라가 있는 임무 <span class="legend live">지도의 실선</span></div>${onboard || '<div class="muted">없음</div>'}`);

    const owner = draftOwner();
    const subjects = fleet ? fleet.map((it) => state.vehicles[it.sysId]).filter((v): v is VehicleEntry => !!v) : owner ? [owner] : list.slice(0, 1);
    const flying = subjects.some((v) => v.frame?.mode === 'AUTO' && v.frame.armed);
    const ready = fleet
      ? fleetCheckedFor === fleetKey(fleet) && fleet.every((it) => fleetChecks.get(it.sysId)?.ok)
      : !!draft && !!check?.ok && draftMine();
    upload.disabled = working || !ready || flying;
    upload.title = flying ? '임무 수행 중에는 올릴 수 없습니다. 먼저 일시 정지하세요' : '';
    setText(upload, fleet ? `▶ ${fleet.length}대 올리고 시작` : Object.keys(state.vehicles).length > 1 && state.draftSysId ? `▶ ${vehicleName(state.draftSysId)} 올리고 시작` : '▶ 올리고 시작');
    uploadOnly.disabled = upload.disabled;
    uploadOnly.style.display = draft || fleet ? '' : 'none';
    upload.style.display = draft || fleet ? '' : 'none';
    discard.style.display = draft || fleet ? '' : 'none';
    setText(why, working || (!draft && !fleet) ? ''
      : draft && !draftMine() ? `이 경로는 ${owner ? vehicleName(owner.info.sysId) : '연결되지 않은 기체'}의 것입니다. 그 기체를 고르면 올릴 수 있습니다.`
      : flying ? '임무 수행 중인 기체가 있어 올릴 수 없습니다. 먼저 일시 정지하세요.'
        : !ready && fleet && fleetCheckedFor === fleetKey(fleet) ? '점검을 통과하지 못한 기체가 있어 올릴 수 없습니다.'
          : !ready && draft && check && !check.ok ? '점검을 통과하지 못해 올릴 수 없습니다.' : '');
    discard.disabled = working || (!draft && !fleet);
    build.disabled = working;

    const go = startable();
    start.style.display = go.length ? '' : 'none';
    start.disabled = working;
    start.classList.toggle('armed', startArmed);
    const whoStarts = go.length > 1 ? `${go.length}대` : go[0] ? vehicleName(go[0].info.sysId) : '';
    setText(start, startArmed ? '▶ 시작' : `▶ 시작${go.length > 1 ? ` ${go.length}대` : ''}`);
    const asking = startArmed && go.length > 0 && !working;
    startAsk.hidden = !asking;
    startCancel.hidden = !asking;
    footer.classList.toggle('asking', asking);
    if (asking) setText(startAsk, `${whoStarts} · 시동을 걸고 이륙해 임무를 시작합니다`);
  }
  ctx.store.subscribe(render);
  close.addEventListener('click', () => toggle());

  function toggle(): void {
    open = !open;
    // 명령 창에서 「전체」를 골라 둔 채 열면 여기서도 전체가 대상이다
    if (open && ctx.store.state.groupAll && !picked.size) {
      for (const v of Object.values(ctx.store.state.vehicles)) if (v.frame) picked.add(v.info.sysId);
    }
    el.classList.toggle('open', open);
    document.body.classList.toggle('mission-open', open);
    if (!open) stopPreview(true);
    if (!open && (ctx.store.state.pickingRecon || ctx.store.state.pickingPath)) ctx.store.update((s) => { s.pickingRecon = null; s.pickingPath = null; });
    render();
  }
  return { el, toggle, isOpen: () => open };
}
