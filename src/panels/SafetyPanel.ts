/**
 * 안전 창: 비행 전 점검 + 페일세이프(기체 설정).
 * 페일세이프는 GCS 가 아니라 기체가 스스로 하는 동작이다. 여기서는 기체에 들어 있는 값을 읽어 보여 주고 바꾼다.
 * 지금은 ArduPilot 계열의 설정 이름만 안다.
 */
import { preflight, type CheckItem, type ParamValues } from '../core/preflight';
import { profileOf } from '../core/profiles';
import { vehicleName } from '../core/store';
import { emit, escapeHtml, h, on, setHtml, setText, type PanelContext } from './Panel';

interface ParamSpec {
  name: string;
  label: string;
  /** 선택지가 있으면 고르기, 없으면 숫자 입력 */
  options?: Record<number, string>;
  unit?: string;
  /** 화면 값 = 기체 값 × scale */
  scale?: number;
  step?: number;
  /** 이 값으로 바꾸면 보호가 꺼진다 → 한 번 더 묻는다 */
  dangerous?: number[];
}

const SPECS: Array<{ title: string; params: ParamSpec[] }> = [
  {
    title: '링크가 끊겼을 때',
    params: [
      { name: 'FS_GCS_ENABLE', label: 'GCS 링크 두절', dangerous: [0],
        options: { 0: '동작 없음', 1: '복귀', 2: '임무 중이면 계속, 아니면 복귀', 3: '온 길로 복귀 (안 되면 복귀)', 4: '온 길로 복귀 (안 되면 착륙)', 5: '착륙' } },
      { name: 'FS_THR_ENABLE', label: '조종기 신호 두절', dangerous: [0],
        options: { 0: '동작 없음', 1: '복귀', 2: '임무 중이면 계속, 아니면 복귀', 3: '착륙', 4: '온 길로 복귀 (안 되면 복귀)', 5: '온 길로 복귀 (안 되면 착륙)' } },
    ],
  },
  {
    title: '배터리',
    params: [
      { name: 'BATT_LOW_VOLT', label: '낮음 기준 전압', unit: 'V', step: 0.1 },
      { name: 'BATT_FS_LOW_ACT', label: '낮음일 때', dangerous: [0], options: { 0: '알리기만', 1: '착륙', 2: '복귀', 3: '온 길로 복귀 (안 되면 복귀)', 4: '온 길로 복귀 (안 되면 착륙)' } },
      { name: 'BATT_CRT_VOLT', label: '위험 기준 전압', unit: 'V', step: 0.1 },
      { name: 'BATT_FS_CRT_ACT', label: '위험일 때', dangerous: [0], options: { 0: '알리기만', 1: '착륙', 2: '복귀', 3: '온 길로 복귀 (안 되면 복귀)', 4: '온 길로 복귀 (안 되면 착륙)' } },
    ],
  },
  {
    title: '복귀 · 기체 쪽 지오펜스',
    params: [
      { name: 'RTL_ALT', label: '복귀 높이', unit: 'm', scale: 0.01, step: 5 },
      { name: 'FENCE_ENABLE', label: '기체 쪽 지오펜스', options: { 0: '꺼짐', 1: '켜짐' } },
      { name: 'FENCE_ACTION', label: '펜스를 벗어나면', options: { 0: '알리기만', 1: '복귀 (안 되면 착륙)', 2: '착륙', 3: '온 길로 복귀 (안 되면 복귀)', 4: '멈춤 (안 되면 착륙)' } },
      { name: 'FENCE_RADIUS', label: '펜스 반경', unit: 'm', step: 10 },
      { name: 'FENCE_ALT_MAX', label: '펜스 높이 상한', unit: 'm', step: 5 },
    ],
  },
];
const ICON: Record<string, string> = {
  link: '<path d="M4 12a11 11 0 0 1 16 0M7 15a7 7 0 0 1 10 0"/><circle cx="12" cy="18.500" r="1.200"/>',
  gps: '<circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>',
  home: '<path d="M4 11l8-7 8 7M6 10v9h12v-9"/>',
  batt: '<rect x="3" y="8" width="16" height="9" rx="2"/><path d="M21 11v3"/>',
  terrain: '<path d="M3 19l6-10 4 6 3-4 5 8z"/>',
  fence: '<circle cx="12" cy="12" r="9" stroke-dasharray="3 3"/><circle cx="12" cy="12" r="1.500"/>',
  law: '<path d="M6 3h9l4 4v14H6z"/><path d="M9 14l2 2 4-5"/>',
  safe: '<path d="M12 3l8 3v6c0 4.500-3.200 7.800-8 9-4.800-1.200-8-4.500-8-9V6z"/>',
  alert: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17v.5"/>',
};
const svg = (name: string): string => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name]}</svg>`;
const ALL = SPECS.flatMap((g) => g.params);
const NAMES = ALL.map((p) => p.name);

export function mountSafetyPanel(ctx: PanelContext, parent: HTMLElement): void {
  const el = h('div', 'safety-panel');
  const toggle = h('button', 'tool-button safety-toggle', '점검');
  const body = h('div', 'safety-body');
  const profileBox = h('div', 'safety-profile');
  const checkList = h('div', 'safety-checks');
  const status = h('div', 'safety-status');
  const reload = h('button', 'tool-button', '기체 설정 다시 읽기');
  const pushFence = h('button', 'tool-button', '지오펜스를 기체에 올리기');
  pushFence.title = '공역 창에서 정한 지오펜스(반경 · 높이)를 기체에 올린다';
  const table = h('div', 'safety-params');
  const actions = h('div', 'airspace-row safety-actions');
  actions.append(reload, pushFence);
  const section = (title: string, ...children: HTMLElement[]): HTMLElement => {
    const s = h('section', 'airspace-section');
    s.append(h('div', 'airspace-title', title), ...children);
    return s;
  };
  // 먼저 보이는 것은 결론 한 줄과 점검표뿐. 기종 설명과 페일세이프 설정은 「자세히」 안에
  const head = h('div', 'safety-head');
  const moreBox = h('details', 'safety-more');
  moreBox.append(h('summary', '', '기종 · 페일세이프 설정'), section('기종', profileBox), section('페일세이프 (기체에 들어 있는 설정)', status, table, actions), h('div', 'airspace-note', '페일세이프는 기체가 스스로 하는 동작이라 링크가 끊겨도 작동합니다. 값을 바꾸면 기체가 돌려준 값으로 확인합니다.'));
  body.append(head, checkList, moreBox);
  el.append(toggle, body);
  parent.append(el);

  /** 기체별로 읽어 둔 설정 */
  const cache = new Map<number, Record<string, number | null>>();
  const loading = new Set<number>();
  let message: { text: string; kind: 'ok' | 'fail' | 'wait' } | null = null;
  let tableKey = '';
  let headKey = '';

  const params = (): ParamValues => {
    const id = ctx.store.state.selectedSysId;
    return id === null ? null : cache.get(id) ?? null;
  };

  async function load(sysId: number): Promise<void> {
    if (loading.has(sysId)) return;
    loading.add(sysId);
    render();
    const result = await ctx.session.getParams(sysId, NAMES);
    loading.delete(sysId);
    if (result.ok && result.values) cache.set(sysId, result.values);
    else message = { text: `설정을 읽지 못함: ${result.message ?? '응답 없음'}`, kind: 'fail' };
    render();
  }

  async function apply(sysId: number, spec: ParamSpec, shown: number): Promise<void> {
    const value = shown / (spec.scale ?? 1);
    if (spec.dangerous?.includes(value)
      && !window.confirm(`${vehicleName(sysId)} · ${spec.label} 을(를) "${spec.options?.[value] ?? value}" 로 바꾸면 이 보호 동작이 꺼집니다. 계속할까요?`)) {
      tableKey = '';
      render();
      return;
    }
    message = { text: `${spec.label} 바꾸는 중…`, kind: 'wait' };
    render();
    const result = await ctx.session.setParam(sysId, spec.name, value);
    const now = result.values?.[spec.name];
    if (now !== undefined) cache.set(sysId, { ...(cache.get(sysId) ?? {}), [spec.name]: now });
    message = result.ok
      ? { text: `${spec.label} 변경을 기체가 확인함`, kind: 'ok' }
      : { text: `바꾸지 못함: ${result.message ?? '사유 없음'}`, kind: 'fail' };
    tableKey = '';
    render();
  }

  table.addEventListener('change', (e) => {
    const target = e.target as HTMLInputElement | HTMLSelectElement;
    const spec = ALL.find((p) => p.name === target.dataset.param);
    const id = ctx.store.state.selectedSysId;
    const value = Number(target.value);
    if (!spec || id === null || !Number.isFinite(value)) return;
    void apply(id, spec, value);
  });

  reload.addEventListener('click', () => {
    const id = ctx.store.state.selectedSysId;
    if (id === null) return;
    cache.delete(id);
    message = null;
    void load(id);
  });

  pushFence.addEventListener('click', () => {
    const id = ctx.store.state.selectedSysId;
    if (id === null) return;
    const { fence } = ctx.store.state.airspace;
    void (async () => {
      message = { text: '지오펜스를 기체에 올리는 중…', kind: 'wait' };
      render();
      // 켜는 것은 맨 마지막에: 범위가 다 들어간 뒤에 작동하도록
      const steps: Array<[string, number]> = fence.enabled
        ? [['FENCE_TYPE', 3], ['FENCE_RADIUS', fence.radiusM], ['FENCE_ALT_MAX', fence.maxAltM], ['FENCE_ENABLE', 1]]
        : [['FENCE_ENABLE', 0]];
      for (const [name, value] of steps) {
        const r = await ctx.session.setParam(id, name, value);
        if (!r.ok && name !== 'FENCE_TYPE') {
          message = { text: `올리지 못함: ${r.message ?? name}`, kind: 'fail' };
          cache.delete(id);
          void load(id);
          return;
        }
      }
      message = { text: fence.enabled ? `기체가 확인함: 반경 ${fence.radiusM} m · 상한 ${fence.maxAltM} m. 이제 링크가 끊겨도 기체가 지킴` : '기체 쪽 지오펜스를 껐음', kind: 'ok' };
      cache.delete(id);
      void load(id);
    })();
  });

  // 고칠 것 카드의 단추: 그 자리에서 해결한다
  checkList.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-fix]');
    const id = ctx.store.state.selectedSysId;
    if (!b || id === null) return;
    if (b.dataset.fix === 'push-fence') pushFence.click();
    else if (b.dataset.fix === 'approve-zone') void ctx.session.approveZone(id, b.dataset.zone ?? '', b.dataset.name ?? '');
    else if (b.dataset.fix === 'failsafe') { moreBox.open = true; moreBox.scrollIntoView({ block: 'start' }); }
    else if (b.dataset.fix === 'airspace') { const a = ctx.store.state.airspace; ctx.session.setAirspace({ ...a, fence: { ...a.fence, enabled: true } }); }
  });
  let checkKey = '';

  toggle.addEventListener('click', () => {
    el.classList.toggle('open');
    if (el.classList.contains('open')) emit(ctx.bus, 'left-panel', 'safety'); // 다른 왼쪽 창은 닫는다
    render();
  });

  on<string>(ctx.bus, 'left-panel', (name) => { if (name !== 'safety') el.classList.remove('open'); });

  function render(): void {
    const state = ctx.store.state;
    const entry = ctx.store.selected;
    const open = el.classList.contains('open');
    const id = state.selectedSysId;
    const values = params();

    // 접혀 있어도 버튼에 점검 결과를 보여 준다
    const items = entry ? preflight(entry, state, values) : [];
    const fails = items.filter((i) => i.status === 'fail').length;
    const warns = items.filter((i) => i.status === 'warn').length;
    setText(toggle, !entry ? '점검' : fails ? `점검 ✕${fails}` : warns ? `점검 !${warns}` : '점검 · 통과');
    toggle.classList.toggle('fail', fails > 0);
    toggle.classList.toggle('warn', !fails && warns > 0);
    if (!open) return;
    const headHtml = !entry ? '<b>기체 없음</b>'
      : `<span class="safety-sign"><em>${fails ? '✕' : warns ? '!' : '✓'}</em></span><b>${fails ? '이륙하면 안 됨' : warns ? '확인하고 이륙' : '이륙 준비 됨'}</b>${fails + warns ? `<i>${fails + warns}</i>` : ''}`;
    if (headKey !== headHtml) { headKey = headHtml; head.innerHTML = headHtml; }
    head.className = `safety-head ${!entry ? '' : fails ? 'fail' : warns ? 'warn' : 'ok'}`;

    if (!entry || id === null) {
      setText(status, '선택한 기체 없음');
      checkList.innerHTML = '';
      checkKey = '';
      table.innerHTML = '';
      setHtml(profileBox, '');
      return;
    }
    const profile = profileOf(entry);
    setHtml(profileBox, `<div class="safety-profile-name">${escapeHtml(vehicleName(id))} · ${escapeHtml(profile.label)} <span>${escapeHtml(entry.info.autopilot)}</span></div>
      <div class="safety-profile-grid"><span><b>${profile.cruiseMs} m/s</b>순항</span><span><b>${profile.returnSpeedMs} m/s</b>복귀</span><span><b>약 ${profile.enduranceMin}분</b>체공</span><span><b>${escapeHtml(profile.holdText)}</b>일시 정지</span></div>
      <div class="airspace-note">${escapeHtml(profile.note)}</div>`);
    // 문제만 크게 (왜 문제인지 + 그 자리에서 할 일), 통과한 것은 값만 작은 타일로.
    // 누르는 사이에 다시 그려 단추가 바뀌지 않게, 내용이 달라질 때만 그린다
    const bad = items.filter((i) => i.status !== 'ok').sort((a, b) => Number(b.status === 'fail') - Number(a.status === 'fail'));
    const good = items.filter((i) => i.status === 'ok');
    const busyNow = message?.kind === 'wait';
    const button = (i: CheckItem): string => {
      if (!i.fix) return '';
      const wait = busyNow && i.fix.kind === 'push-fence';
      return `<button data-fix="${i.fix.kind}" data-zone="${escapeHtml(i.fix.zoneId ?? '')}" data-name="${escapeHtml(i.fix.zoneName ?? '')}"${wait ? ' disabled' : ''}>${wait ? '넣는 중' : escapeHtml(i.fix.label)}</button>`;
    };
    const html = bad.map((i) => `<div class="safety-issue ${i.status}"><span class="safety-ico">${svg(i.icon)}</span><div><b>${escapeHtml(i.label)}</b><span>${escapeHtml(i.detail)}</span></div>${button(i)}</div>`).join('')
      + (message?.kind === 'fail' ? `<div class="safety-failed">${escapeHtml(message.text)}</div>` : '')
      + `<div class="safety-tiles">${good.map((i) => `<div class="safety-tile" title="${escapeHtml(i.detail)}">${svg(i.icon)}<b>${escapeHtml(i.short)}</b><span>${escapeHtml(i.label)}</span></div>`).join('')}</div>`;
    if (html !== checkKey) { checkKey = html; checkList.innerHTML = html; }

    const ardupilot = entry.info.autopilot === 'ArduPilot';
    reload.disabled = !ardupilot || loading.has(id);
    pushFence.disabled = !ardupilot || loading.has(id) || entry.link !== 'ok';
    if (!ardupilot) {
      setText(status, `${entry.info.autopilot} 기체의 설정 이름은 아직 지원하지 않음 (ArduPilot 만 지원)`);
      status.className = 'safety-status fail';
      table.innerHTML = '';
      return;
    }
    if (!values && !loading.has(id) && entry.link === 'ok' && !message) void load(id);
    status.className = `safety-status ${message?.kind ?? (loading.has(id) ? 'wait' : '')}`;
    setText(status, loading.has(id) ? '기체에서 설정을 읽는 중…' : message?.text ?? (values ? '기체에서 읽은 값' : '아직 읽지 않음'));

    // 입력 중에 다시 그리면 선택이 풀리므로 값이 바뀔 때만 그린다
    const key = JSON.stringify([id, values]);
    if (key === tableKey) return;
    tableKey = key;
    table.innerHTML = !values ? '' : SPECS.map((group) => `<div class="safety-card"><div class="safety-group">${escapeHtml(group.title)}</div>${group.params.map((p) => {
      const raw = values[p.name];
      if (raw === null || raw === undefined) return `<div class="safety-param"><span>${escapeHtml(p.label)}</span><span class="safety-missing">기체에 없음</span></div>`;
      const shown = Math.round(raw * (p.scale ?? 1) * 100) / 100;
      const control = p.options
        ? `<select data-param="${p.name}">${Object.entries(p.options).map(([v, text]) => `<option value="${v}"${Number(v) === raw ? ' selected' : ''}>${escapeHtml(text)}</option>`).join('')}${p.options[raw] === undefined ? `<option value="${raw}" selected>값 ${raw}</option>` : ''}</select>`
        : `<span><input type="number" data-param="${p.name}" value="${shown}" step="${p.step ?? 1}"> ${p.unit ?? ''}</span>`;
      const off = p.dangerous?.includes(raw) ? ' off' : '';
      return `<div class="safety-param${off}"><span>${escapeHtml(p.label)}</span>${control}</div>`;
    }).join('')}</div>`).join('');
  }
  ctx.store.subscribe(render);
  render();
}
