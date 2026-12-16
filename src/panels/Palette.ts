/**
 * 명령 입력창 (Ctrl+K 또는 /): 버튼을 찾아 누르는 대신 치고 Enter.
 *   "이륙"            고른 기체 이륙 (확인 창이 뜬다)
 *   "3 복귀"          기체 3 을 고르고 복귀
 *   "전체 착륙"       전체에 착륙
 *   "37.37, 128.39"   그 좌표를 지도에서 보기 · 기체 보내기 (MGRS · UTM · 도분초도 된다)
 *   "관악산" "영중로 15"  지명 · 고지 · 도로 · 주소를 찾아 지도를 옮긴다. 임무 경유점 · 표적 · 랠리 같은 확인점도 이름으로 찾는다
 * 실제 동작은 명령 창(CommandPanel)의 버튼이 맡는다: 그 버튼이 꺼져 있으면 여기서도 못 고른다. 확인이 필요한 명령은 그대로 확인을 거친다.
 */
import { parseCoordinate } from '../core/coords';
import { vehicleName } from '../core/store';
import type { GeoPoint } from '../core/types';
import { distanceM } from '../core/geo';
import { emit, formatDistance, h, type PanelContext } from './Panel';

interface Found extends GeoPoint { name: string; where: string; kind: string; heightM?: number | null; farM?: number }
const KIND: Record<string, string> = { place: '지명', road: '도로', parcel: '지번', check: '확인점' };

interface Item {
  label: string;
  hint: string;
  /** 이름 옆의 작은 글 (주소) */
  sub?: string;
  keys: string;
  enabled: () => boolean;
  run: () => void;
}

export function mountPalette(ctx: PanelContext, root: HTMLElement): { open: () => void } {
  const shade = h('div', 'palette-shade');
  const box = h('div', 'palette');
  const input = document.createElement('input');
  input.className = 'palette-input';
  input.type = 'text';
  input.placeholder = '지명 · 고지 · 도로 · 좌표 · 명령';
  input.setAttribute('aria-label', '명령 입력');
  const listEl = h('div', 'palette-list');
  box.append(input, listEl);
  shade.append(box);
  root.append(shade);

  const realByClass = (c: string) => document.querySelector<HTMLButtonElement>(`.command-panel .command.${c}`);
  const realByText = (t: string) => [...document.querySelectorAll<HTMLButtonElement>('.command-panel .command-row .command')].find((b) => (b.textContent ?? '').includes(t)) ?? null;
  const proxy = (label: string, keys: string, hint: string, find: () => HTMLButtonElement | null): Item => ({
    label, keys, hint,
    enabled: () => { const b = find(); return !!b && !b.disabled; },
    run: () => find()?.click(),
  });
  const base: Item[] = [
    proxy('이륙', '이륙 takeoff 띄워 올라', '시동 걸고 올라감', () => realByClass('c-takeoff')),
    proxy('일시 정지', '정지 멈춰 hold stop 일시', '지금 자리에서 멈춤', () => realByClass('c-hold')),
    proxy('복귀', '복귀 돌아와 rtl home 귀환', '이륙 지점으로', () => realByClass('c-rtl')),
    proxy('착륙', '착륙 land 내려', '지금 위치에', () => realByClass('c-land')),
    proxy('임무 시작', '임무 시작 start mission 출발', '올린 임무 실행', () => realByText('임무 시작')),
    proxy('지점 이동', '이동 goto 가 여기', '지도에서 찍기', () => realByText('지점 이동')),
    proxy('임무 만들기', '임무 계획 만들기 plan 수색 정찰', '경로 만들고 올리기', () => realByText('임무 계획')),
    proxy('시동 끄기', '시동 끄기 disarm', '지상에서만', () => realByText('시동 끄기')),
    { label: '자세히', keys: '자세히 계기 기록 detail 패널', hint: '계기 · 기록 열기/닫기', enabled: () => !!document.querySelector('.dock-detail'), run: () => document.querySelector<HTMLButtonElement>('.dock-detail')?.click() },
    { label: '설정', keys: '설정 settings 환경', hint: '', enabled: () => !!document.querySelector('.settings-opener'), run: () => document.querySelector<HTMLButtonElement>('.settings-opener')?.click() },
  ];

  let shown: Item[] = [];
  let cursor = 0;

  /** 앞머리의 대상 (번호 · 전체) 을 떼어 낸다 */
  function target(text: string): { rest: string; sysId: number | null; all: boolean } {
    const m = /^\s*(전체|모두|all)\s*/i.exec(text);
    if (m) return { rest: text.slice(m[0].length), sysId: null, all: true };
    const n = /^\s*(\d{1,2})(?:번|호|대)?\s+(?=\D)/.exec(text) ?? /^\s*(\d{1,2})(?:번|호)?\s*$/.exec(text);
    if (n && ctx.store.state.vehicles[Number(n[1])]) return { rest: text.slice(n[0].length), sysId: Number(n[1]), all: false };
    return { rest: text, sysId: null, all: false };
  }

  /** 지금 화면에 있는 확인점: 임무 경유점 · 표적 · 랠리 · 그려 둔 구역 · 이륙 지점 */
  function checkpoints(q: string): Found[] {
    const s = ctx.store.state;
    const out: Found[] = [];
    const push = (name: string, p: GeoPoint): void => { out.push({ name, where: '', kind: 'check', latDeg: p.latDeg, lonDeg: p.lonDeg }); };
    for (const v of Object.values(s.vehicles)) if (v.info.home) push(`${vehicleName(v.info.sysId)} 이륙 지점`, v.info.home);
    const mission = s.draftMission ?? ctx.store.selected?.mission;
    mission?.items.forEach((it, i) => {
      const p = it as Partial<GeoPoint>;
      if (Number.isFinite(p.latDeg) && Number.isFinite(p.lonDeg)) push(`경유점 ${i + 1}`, p as GeoPoint);
    });
    for (const t of s.targets) push(`표적 ${t.id}`, t);
    for (const r of s.airspace.rally) push(r.name, r);
    for (const z of s.airspace.zones) push(z.name, z.center);
    const flat = (x: string): string => x.toLowerCase().replace(/\s/g, '');
    return out.filter((p) => flat(p.name).includes(flat(q))).slice(0, 6);
  }
  const view = (p: GeoPoint, name: string): void => emit(ctx.bus, 'map-focus', { latDeg: p.latDeg, lonDeg: p.lonDeg, name });

  let found: Found[] = [];
  let note = '';
  let asked = '';
  let timer = 0;
  function search(text: string): void {
    const q = text.trim();
    if (q === asked) return;
    window.clearTimeout(timer);
    found = [];
    note = '';
    asked = q;
    // 숫자 · 좌표 · 명령어만 친 것은 밖으로 내보내지 않는다
    const t = target(q);
    if (q.length < 2 || !/[가-힣A-Za-z]/.test(q) || parseCoordinate(q) || t.sysId !== null || t.all || base.some((b) => b.label === q || b.keys.split(' ').includes(q))) return;
    note = '찾는 중…';
    timer = window.setTimeout(() => {
      void fetch(`/twin/search?q=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(9000) })
        .then((r) => r.json() as Promise<{ places: Found[]; error?: string }>)
        .then(async (r) => {
          if (asked !== q) return;
          // 같은 이름이 전국에 여럿이다: 이름이 꼭 맞는 것부터, 그다음은 고른 기체에서 가까운 순으로
          const same = (n: string): boolean => n.split(/[/,]/)[0].trim() === q; // "타임스퀘어/○○호텔" 처럼 여러 이름을 이어 적은 곳도 같은 이름으로 본다
          const me = ctx.store.selected?.frame ?? ctx.store.selected?.info.home ?? null;
          found = r.places.map((p) => ({ ...p, farM: me ? distanceM(me, p) : undefined }))
            .sort((a, b) => Number(same(b.name)) - Number(same(a.name)) || Number(b.name.startsWith(q)) - Number(a.name.startsWith(q)) || (a.farM ?? 0) - (b.farM ?? 0));
          note = r.error ?? (found.length ? '' : '찾은 곳 없음');
          build();
          const heights = await ctx.session.terrain.sample(found).catch(() => [] as Array<number | null>);
          if (asked !== q) return;
          found.forEach((p, i) => { p.heightM = heights[i] ?? null; });
          build(true);
        })
        .catch(() => { if (asked === q) { note = '지역 검색 서비스에 연결하지 못함'; build(); } });
    }, 300);
  }

  function build(keep = false): void {
    const at = cursor;
    const text = input.value;
    const items: Item[] = [];
    const point = parseCoordinate(text.trim());
    if (point && /[\d]/.test(text) && /[,\s]/.test(text.trim())) {
      const coord = `${point.latDeg.toFixed(5)}, ${point.lonDeg.toFixed(5)}`;
      items.push({ label: coord, keys: '', hint: '지도에서 보기', enabled: () => true, run: () => view(point, coord) });
      items.push({
        label: '기체 보내기', keys: '', hint: coord,
        enabled: () => { const b = realByText('지점 이동'); return !!b && !b.disabled; },
        run: () => emit<GeoPoint>(ctx.bus, 'goto-picked', point),
      });
    } else {
      const t = target(text);
      const q = t.rest.trim().toLowerCase();
      const pick = (): void => {
        if (t.all) ctx.store.update((s) => { s.groupAll = true; });
        else if (t.sysId !== null) { ctx.store.update((s) => { s.groupAll = false; }); ctx.session.select(t.sysId); }
      };
      const who = t.all ? '전체 ' : t.sysId !== null ? `${vehicleName(t.sysId)} ` : '';
      if (!q && (t.all || t.sysId !== null)) items.push({ label: `${who}고르기`, keys: '', hint: '', enabled: () => true, run: pick });
      for (const it of base) {
        if (q && !it.keys.split(' ').some((k) => k.startsWith(q) || q.startsWith(k)) && !it.label.includes(q)) continue;
        items.push({
          ...it, label: who + it.label,
          // 대상을 바꾸면 켜짐/꺼짐이 달라진다 → 먼저 고르고 다음 박자에 누른다
          enabled: () => (who ? true : it.enabled()),
          run: () => { pick(); window.setTimeout(() => it.run(), who ? 120 : 0); },
        });
      }
    }
    const q = text.trim();
    if (q && !point) {
      for (const p of [...checkpoints(q), ...found]) {
        items.push({
          label: p.name, sub: p.where, keys: '', hint: `${KIND[p.kind] ?? ''}${p.farM !== undefined ? ` · ${formatDistance(p.farM)}` : ''}${p.heightM !== null && p.heightM !== undefined ? ` · 해발 ${Math.round(p.heightM)} m` : ''}`,
          enabled: () => true, run: () => view(p, p.name),
        });
      }
    }
    shown = items;
    cursor = keep ? Math.min(at, Math.max(0, shown.length - 1)) : Math.max(0, shown.findIndex((it) => it.enabled()));
    paint();
  }

  function paint(): void {
    listEl.replaceChildren(...shown.map((it, i) => {
      const row = h('button', `palette-row${i === cursor ? ' on' : ''}`);
      row.disabled = !it.enabled();
      const label = h('span', 'palette-label', it.label);
      if (it.sub) label.append(h('small', '', it.sub));
      row.append(label, h('span', 'palette-hint', it.hint));
      row.addEventListener('click', () => run(i));
      return row;
    }));
    if (note) listEl.append(h('div', 'palette-note', note));
    listEl.querySelector('.palette-row.on')?.scrollIntoView({ block: 'nearest' });
  }

  function run(i: number): void {
    const it = shown[i];
    if (!it || !it.enabled()) return;
    close();
    it.run();
  }
  function open(): void {
    shade.classList.add('open');
    input.value = '';
    search('');
    build();
    input.focus();
  }
  function close(): void {
    shade.classList.remove('open');
    input.blur();
  }

  input.addEventListener('input', () => { search(input.value); build(); });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return; // 한글을 조합하는 중의 Enter 는 글자를 맺는 것이다
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (shown.length) cursor = (cursor + (e.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length;
      paint();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      run(cursor);
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  });
  window.addEventListener('gcs-search', open);
  shade.addEventListener('mousedown', (e) => { if (e.target === shade) close(); });
  window.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement | null;
    const typing = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); if (shade.classList.contains('open')) close(); else open(); }
    else if (e.key === '/' && !typing && !e.ctrlKey && !e.altKey && !e.metaKey) { e.preventDefault(); open(); }
  }, true);

  return { open };
}
