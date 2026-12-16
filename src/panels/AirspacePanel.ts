/**
 * 공역 창: 지오펜스 · 금지/제한 구역 · 랠리 포인트.
 * 여기서 정한 값은 GCS 가 감시한다(경고, 임무·이동 전 점검). 기체에 올리는 펜스가 아니다.
 */
import {
  nearestRally, ZONE_KIND_LABEL, type AirspaceConfig, type RallyPoint, type Zone, type ZoneKind,
} from '../core/airspace';
import { isFlying } from '../core/flight';
import { distanceM } from '../core/geo';
import { contactName, identify, IDENTITY_LABEL } from '../core/traffic';
import { vehicleName } from '../core/store';
import type { GeoPoint } from '../core/types';
import { emit, escapeHtml, h, on, setText, type PanelContext } from './Panel';

export interface AirspacePick {
  kind: 'rally' | 'zone';
  point: GeoPoint;
}

function numberInput(value: number, min: number, max: number, step: number): HTMLInputElement {
  const input = h('input') as HTMLInputElement;
  input.type = 'number';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  return input;
}

function field(label: string, control: HTMLElement, unit = ''): HTMLElement {
  const wrap = h('label', 'airspace-field');
  wrap.append(h('span', 'airspace-field-label', label), control);
  if (unit) wrap.append(h('span', 'airspace-unit', unit));
  return wrap;
}

export function mountAirspacePanel(ctx: PanelContext, parent: HTMLElement): void {
  const el = h('div', 'airspace-panel');
  const toggle = h('button', 'tool-button airspace-toggle', '공역');
  const body = h('div', 'airspace-body');
  el.append(toggle, body);
  parent.append(el);

  const config = (): AirspaceConfig => ctx.store.state.airspace;
  const save = (next: AirspaceConfig): void => ctx.session.setAirspace(next);
  const clamp = (input: HTMLInputElement, fallback: number): number => {
    const v = Number(input.value);
    if (!Number.isFinite(v)) return fallback;
    return Math.min(Number(input.max), Math.max(Number(input.min), v));
  };

  // ----- 지오펜스 -----
  const fenceOn = h('input') as HTMLInputElement;
  fenceOn.type = 'checkbox';
  const fenceRadius = numberInput(500, 50, 20000, 10);
  const fenceAlt = numberInput(120, 10, 1000, 5);
  const fenceTitle = h('label', 'airspace-title');
  fenceTitle.append(fenceOn, h('span', '', '지오펜스 (이륙 지점 중심)'));
  const fenceRow = h('div', 'airspace-row');
  fenceRow.append(field('반경', fenceRadius, 'm'), field('높이 상한', fenceAlt, 'm'));
  const saveFence = (): void => {
    const c = config();
    save({
      ...c,
      fence: { enabled: fenceOn.checked, radiusM: clamp(fenceRadius, c.fence.radiusM), maxAltM: clamp(fenceAlt, c.fence.maxAltM) },
    });
  };
  for (const input of [fenceOn, fenceRadius, fenceAlt]) input.addEventListener('change', saveFence);

  // ----- 구역 -----
  const zoneList = h('div', 'airspace-list');
  const zoneName = h('input') as HTMLInputElement;
  zoneName.type = 'text';
  zoneName.placeholder = '구역 이름';
  zoneName.maxLength = 20;
  const zoneKind = h('select') as HTMLSelectElement;
  for (const kind of ['prohibited', 'restricted'] as ZoneKind[]) {
    const option = h('option', '', ZONE_KIND_LABEL[kind]) as HTMLOptionElement;
    option.value = kind;
    zoneKind.append(option);
  }
  const zoneRadius = numberInput(80, 10, 5000, 10);
  const zoneFloor = numberInput(0, 0, 1000, 5);
  const zoneCeiling = numberInput(150, 5, 2000, 5);
  const zoneAdd = h('button', 'tool-button', '지도에서 중심 찍어 추가');
  const zoneForm = h('div', 'airspace-form');
  const zoneRow1 = h('div', 'airspace-row');
  zoneRow1.append(zoneName, zoneKind);
  const zoneRow2 = h('div', 'airspace-row');
  zoneRow2.append(field('반경', zoneRadius, 'm'), field('높이', zoneFloor, '–'), field('', zoneCeiling, 'm'));
  zoneForm.append(zoneRow1, zoneRow2, zoneAdd);

  // ----- 랠리 포인트 -----
  const rallyList = h('div', 'airspace-list');
  const rallyAdd = h('button', 'tool-button', '지도에서 찍어 추가');
  const rallyGo = h('button', 'tool-button', '가까운 랠리 포인트로 보내기');
  const rallyRow = h('div', 'airspace-row');
  rallyRow.append(rallyAdd, rallyGo);
  const result = h('div', 'airspace-result');

  // ----- 주변 비행체 · 피아 식별 -----
  const trafficList = h('div', 'airspace-list');
  const trafficNote = h('div', 'airspace-note',
    'ADS-B 같은 신호를 보내는 비행체와 외부 탐지 장비가 알려 준 것만 보입니다. 호출부호가 없으면 미확인으로 봅니다.');

  // ----- 공간분석 서버: 드론 가시권 -----
  const spatialStatus = h('div', 'airspace-result');
  const viewRadius = numberInput(1000, 100, 5000, 100);
  const viewMode = h('select') as HTMLSelectElement;
  for (const [value, text] of [['360', '전방위'], ['90', '기수 방향 90°'], ['60', '기수 방향 60°']]) {
    const option = h('option', '', text) as HTMLOptionElement;
    option.value = value;
    viewMode.append(option);
  }
  const viewRun = h('button', 'tool-button', '선택한 기체의 가시권 계산');
  const viewClear = h('button', 'tool-button', '지우기');
  const viewRow1 = h('div', 'airspace-row');
  viewRow1.append(field('반경', viewRadius, 'm'), viewMode);
  const viewRow2 = h('div', 'airspace-row');
  viewRow2.append(viewRun, viewClear);
  let spatialOk = false;
  let spatialBusy = false;
  const refreshSpatial = (): void => {
    void ctx.session.spatialStatus().then((s) => {
      spatialOk = s.ok;
      spatialStatus.className = `airspace-result ${s.ok ? 'ok' : 'fail'}`;
      setText(spatialStatus, s.ok ? `공간분석 서버 연결됨 · 지역 ${s.region ?? ''}` : s.message ?? '공간분석 서버를 쓸 수 없음');
      render();
    });
  };
  viewClear.addEventListener('click', () => emit(ctx.bus, 'viewshed', null));
  viewRun.addEventListener('click', () => {
    const f = ctx.store.selected?.frame;
    if (!f || spatialBusy) return;
    spatialBusy = true;
    spatialStatus.className = 'airspace-result wait';
    setText(spatialStatus, '가시권 계산 중…');
    render();
    const fov = Number(viewMode.value);
    void ctx.session.viewshed({
      lng: f.lonDeg, lat: f.latDeg, altitude_m: Math.max(1, f.altAglM ?? f.altRelM), altitude_ref: 'AGL',
      radius_m: clamp(viewRadius, 1000), fov_deg: fov, ...(fov < 360 ? { heading_deg: f.yawDeg } : {}),
    }).then((r) => {
      spatialBusy = false;
      spatialStatus.className = `airspace-result ${r.ok ? 'ok' : 'fail'}`;
      setText(spatialStatus, r.ok ? '가시권을 지도에 표시함 (초록 = 기체에서 보이는 곳)' : r.message ?? '계산 실패');
      if (r.ok) emit(ctx.bus, 'viewshed', r.geojson);
      render();
    });
  });

  const note = h('div', 'airspace-note',
    'GCS 가 감시하는 값입니다. 기체에 올리는 펜스가 아니어서 링크가 끊긴 동안에는 지켜지지 않습니다.');
  const section = (title: string | HTMLElement, ...children: HTMLElement[]): HTMLElement => {
    const s = h('section', 'airspace-section');
    s.append(typeof title === 'string' ? h('div', 'airspace-title', title) : title, ...children);
    return s;
  };
  body.append(
    section(fenceTitle, fenceRow),
    section('금지 · 제한 구역', zoneList, zoneForm),
    section('랠리 포인트 (대체 복귀 · 착륙 지점)', rallyList, rallyRow, result),
    section('주변 비행체 · 피아 식별', trafficList, trafficNote),
    section('공간분석 · 드론 가시권', spatialStatus, viewRow1, viewRow2),
    note,
  );

  const pick = (kind: 'rally' | 'zone'): void => {
    const now = ctx.store.state.pickingPoint;
    ctx.store.update((s) => { s.pickingPoint = now === kind ? null : kind; s.pickingGoto = false; });
  };
  zoneAdd.addEventListener('click', () => pick('zone'));
  rallyAdd.addEventListener('click', () => pick('rally'));

  on<AirspacePick>(ctx.bus, 'airspace-picked', ({ kind, point }) => {
    ctx.store.update((s) => { s.pickingPoint = null; });
    const c = config();
    const id = `${kind}-${Date.now().toString(36)}`;
    if (kind === 'rally') {
      const rally: RallyPoint = { id, name: `R${c.rally.length + 1}`, ...point };
      save({ ...c, rally: [...c.rally, rally] });
      return;
    }
    const floorM = clamp(zoneFloor, 0);
    const zone: Zone = {
      id, kind: zoneKind.value as ZoneKind, center: point,
      name: zoneName.value.trim() || `${ZONE_KIND_LABEL[zoneKind.value as ZoneKind]} ${c.zones.length + 1}`,
      radiusM: clamp(zoneRadius, 80), floorM, ceilingM: Math.max(floorM + 5, clamp(zoneCeiling, 150)),
    };
    save({ ...c, zones: [...c.zones, zone] });
    zoneName.value = '';
  });

  rallyGo.addEventListener('click', () => {
    const id = ctx.store.state.selectedSysId;
    if (id === null) return;
    result.className = 'airspace-result wait';
    setText(result, '가는 길의 지형·건물 높이를 읽는 중…');
    void ctx.session.divertToRally(id).then((r) => {
      result.className = `airspace-result ${r.ok ? 'ok' : 'fail'}`;
      setText(result, r.ok ? `${vehicleName(id)} 이동 명령 수락. 도착하면 제자리 비행 — 착륙은 직접 누르세요` : `보내지 않음: ${r.message ?? '사유 없음'}`);
    });
  });

  body.addEventListener('click', (e) => {
    const friend = (e.target as HTMLElement).closest<HTMLElement>('[data-friend]');
    if (friend?.dataset.friend) {
      const c0 = config();
      const name = friend.dataset.friend;
      const has = c0.friends.includes(name);
      save({ ...c0, friends: has ? c0.friends.filter((x) => x !== name) : [...c0.friends, name] });
      return;
    }
    const target = (e.target as HTMLElement).closest<HTMLElement>('[data-remove]');
    if (!target) return;
    const id = target.dataset.remove;
    const c = config();
    save({ ...c, zones: c.zones.filter((z) => z.id !== id), rally: c.rally.filter((r) => r.id !== id) });
  });

  toggle.addEventListener('click', () => {
    el.classList.toggle('open');
    if (el.classList.contains('open')) {
      refreshSpatial();
      emit(ctx.bus, 'left-panel', 'airspace'); // 다른 왼쪽 창은 닫는다
    }
    if (!el.classList.contains('open') && ctx.store.state.pickingPoint) ctx.store.update((s) => { s.pickingPoint = null; });
  });

  on<string>(ctx.bus, 'left-panel', (name) => {
    if (name === 'airspace' || !el.classList.contains('open')) return;
    el.classList.remove('open');
    if (ctx.store.state.pickingPoint) ctx.store.update((s) => { s.pickingPoint = null; });
  });

  let listZones: unknown = null;
  let listRally: unknown = null;
  let listKey = '';
  let lastTrafficKey = '';
  const render = (): void => {
    const state = ctx.store.state;
    const c = state.airspace;
    const entry = ctx.store.selected;
    const f = entry?.frame ?? null;
    const active = document.activeElement;
    if (active !== fenceRadius) fenceRadius.value = String(c.fence.radiusM);
    if (active !== fenceAlt) fenceAlt.value = String(c.fence.maxAltM);
    fenceOn.checked = c.fence.enabled;
    fenceRow.classList.toggle('disabled', !c.fence.enabled);

    // 주변 비행체: 가까운 순서
    const contacts = Object.values(state.traffic).map((t) => ({ t, identity: identify(t, c.friends), d: f ? distanceM(f, t) : null }))
      .sort((a, b) => (a.d ?? 0) - (b.d ?? 0));
    const trafficKey = JSON.stringify(contacts.map((x) => [x.t.id, x.identity, x.d === null ? null : Math.round(x.d / 50), Math.round(x.t.altMslM / 10)]));
    if (trafficKey !== lastTrafficKey) {
      lastTrafficKey = trafficKey;
      trafficList.innerHTML = contacts.length
        ? contacts.map(({ t, identity, d }) => `<div class="airspace-item traffic ${identity}"><span class="airspace-dot"></span>
            <span class="airspace-item-name">${IDENTITY_LABEL[identity]} · ${escapeHtml(contactName(t))}</span>
            <span class="airspace-item-meta">${escapeHtml(t.emitter)} · 해발 ${Math.round(t.altMslM)} m${d === null ? '' : ` · ${d >= 1000 ? `${(d / 1000).toFixed(1)} km` : `${Math.round(d / 10) * 10} m`}`}</span>
            <button class="airspace-remove" data-friend="${escapeHtml(contactName(t))}" title="${identity === 'friendly' ? '아군 등록 해제' : '아군으로 등록'}">${identity === 'friendly' ? '−' : '+'}</button></div>`).join('')
        : '<div class="airspace-empty">수신한 비행체 없음</div>';
    }

    const unknown = contacts.filter((x) => x.identity === 'unknown').length;
    const count = c.zones.length + c.rally.length;
    setText(toggle, `공역${c.fence.enabled ? ' · 펜스' : ''}${count ? ` · ${count}` : ''}${contacts.length ? ` · 비행체 ${contacts.length}${unknown ? ` (미확인 ${unknown})` : ''}` : ''}`);
    toggle.classList.toggle('fail', unknown > 0);
    zoneAdd.classList.toggle('active', state.pickingPoint === 'zone');
    rallyAdd.classList.toggle('active', state.pickingPoint === 'rally');

    const flying = isFlying(f) && entry?.link !== 'lost';
    rallyGo.disabled = !flying || !c.rally.length;
    viewRun.disabled = !spatialOk || spatialBusy || !f;
    const nearest = f && c.rally.length ? nearestRally(f, null, c.rally) : null;
    setText(rallyGo, nearest ? `가까운 랠리 "${nearest.name}" 로 보내기 (${Math.round(nearest.distanceM)} m)` : '가까운 랠리 포인트로 보내기');

    // 목록은 내용이 바뀔 때만 다시 그린다 (거리 표시는 10 m 단위)
    const distances = f ? c.rally.map((r) => Math.round(distanceM(f, r) / 10)).join(',') : '';
    if (listZones === c.zones && listRally === c.rally && distances === listKey) return;
    listZones = c.zones;
    listRally = c.rally;
    listKey = distances;
    zoneList.innerHTML = c.zones.length
      ? c.zones.map((z) => `<div class="airspace-item ${z.kind}"><span class="airspace-dot"></span>
          <span class="airspace-item-name">${escapeHtml(z.name)}</span>
          <span class="airspace-item-meta">${ZONE_KIND_LABEL[z.kind]} · 반경 ${z.radiusM} m · ${z.floorM}–${z.ceilingM} m</span>
          <button class="airspace-remove" data-remove="${escapeHtml(z.id)}" title="지우기">×</button></div>`).join('')
      : '<div class="airspace-empty">등록한 구역 없음</div>';
    rallyList.innerHTML = c.rally.length
      ? c.rally.map((r) => `<div class="airspace-item rally"><span class="airspace-dot"></span>
          <span class="airspace-item-name">${escapeHtml(r.name)}</span>
          <span class="airspace-item-meta">${f ? `기체에서 ${Math.round(distanceM(f, r) / 10) * 10} m` : `${r.latDeg.toFixed(5)}, ${r.lonDeg.toFixed(5)}`}</span>
          <button class="airspace-remove" data-remove="${escapeHtml(r.id)}" title="지우기">×</button></div>`).join('')
      : '<div class="airspace-empty">등록한 지점 없음 · 복귀는 이륙 지점으로만 감</div>';
  };
  ctx.store.subscribe(render);
  render();
}
