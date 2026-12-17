/**
 * 지도 위에서 경로를 바로 고친다.
 *  - 경유점을 끌면 옮겨지고, 두 점 사이의 작은 점을 끌면 새 경유점이 생긴다
 *  - 경유점을 누르면 그 옆에 높이 · 머무는 시간 · 지우기가 뜬다
 *  - 만드는 중인 경로가 없으면 기체에 올라가 있는 임무를 고친다 (고친 것은 초안이 되고, 다시 올려야 기체에 들어간다)
 * 옮긴 점의 높이는 그 자리의 땅·건물에 맞추고(mission/edit.ts), 올리기 전 점검은 똑같이 거친다.
 */
import { Cartesian2, Cartesian3, Cartographic, Color, Ellipsoid, IntersectionTests, Math as CesiumMath, PointPrimitiveCollection, PolylineCollection, Material, Ray, type Viewer } from 'cesium';
import type { GeoPoint, Mission, MissionItem } from '../core/types';
import { distanceM } from '../core/geo';
import { canMove, canRemove, gaps, holdOf, insertAfter, moveItem, removeItem, setItemAlt, setItemHold, settleAlt } from '../mission/edit';
import { svg } from './icons';
import { emit, formatDistance, h, isTyping, on, setText, type PanelContext } from './Panel';
import { pathSubject, type PathSubject } from './pathSubject';

export interface PathEditor {
  /** 방금 누른 것을 경로 편집이 가져갔는가 (지도의 다른 누르기를 막는다) */
  took(): boolean;
  isOpen(): boolean;
  close(): void;
}

type Subject = PathSubject;
interface Grip { index: number; insert: boolean; x: number; y: number }

const GRAB_PX = 13;
const ALT_STEP_M = 5;
const HOLD_STEP_S = 5;

export function createPathEditor(ctx: PanelContext, viewer: Viewer, host: HTMLElement, canvasHost: HTMLElement, opts: { blocked: () => boolean; vehicleNear: (x: number, y: number, withinPx: number) => number | null }): PathEditor {
  const scene = viewer.scene;
  // ----- 고칠 대상 -----
  const subject = (): Subject | null => pathSubject(ctx);
  const heightOf = (s: Subject, it: MissionItem): number => s.home.altMslM + s.offset + it.altRelM;
  const worldOf = (s: Subject, it: MissionItem): Cartesian3 => Cartesian3.fromDegrees(it.lonDeg, it.latDeg, heightOf(s, it));
  const between = (s: Subject, a: MissionItem, b: MissionItem): Cartesian3 => Cartesian3.midpoint(worldOf(s, a), worldOf(s, b), new Cartesian3());
  const toCamera = new Cartesian3();
  function screen(p: Cartesian3): { x: number; y: number } | null {
    const cam = viewer.camera;
    if (Cartesian3.dot(Cartesian3.subtract(p, cam.positionWC, toCamera), cam.directionWC) <= 0) return null;
    const c = scene.cartesianToCanvasCoordinates(p);
    return c ? { x: c.x, y: c.y } : null;
  }

  // ----- 끼워 넣는 점 · 고른 점의 내림선 -----
  const dots = scene.primitives.add(new PointPrimitiveCollection()) as PointPrimitiveCollection;
  const drops = scene.primitives.add(new PolylineCollection()) as PolylineCollection;
  let drawnKey = '';
  let picked: number | null = null;
  function draw(): void {
    const s = opts.blocked() ? null : subject();
    // 올라가 있는 임무는 누르기 전까지 손대지 않은 모습 그대로 둔다
    const live = s && (s.from !== 'onboard' || picked !== null) ? s : null;
    const key = live ? `${live.sysId}|${live.mission.createdAtMs}|${live.home.altMslM}|${live.offset.toFixed(1)}|${picked}` : '';
    if (key === drawnKey) return;
    drawnKey = key;
    dots.removeAll();
    drops.removeAll();
    if (!live) return;
    for (const g of gaps(live.mission, live.home)) {
      if (distanceM(g.a, g.b) < 12) continue;
      dots.add({ position: between(live, g.a, g.b), pixelSize: 7, color: Color.WHITE.withAlpha(0.55), outlineColor: Color.BLACK.withAlpha(0.6), outlineWidth: 1, disableDepthTestDistance: Number.POSITIVE_INFINITY });
    }
    const it = picked === null ? undefined : live.mission.items[picked];
    if (it) {
      const top = worldOf(live, it);
      dots.add({ position: top, pixelSize: 17, color: Color.TRANSPARENT, outlineColor: Color.WHITE, outlineWidth: 3, disableDepthTestDistance: Number.POSITIVE_INFINITY });
      drops.add({ positions: [top, Cartesian3.fromDegrees(it.lonDeg, it.latDeg, live.home.altMslM + live.offset - 30)], width: 1.5, material: Material.fromType('Color', { color: Color.WHITE.withAlpha(0.7) }) });
    }
    scene.requestRender();
  }

  /** 누른 자리의 경유점이나 끼워 넣는 점 */
  function gripAt(x: number, y: number): Grip | null {
    if (opts.blocked() || document.body.dataset.uploading === '1') return null;
    const s = subject();
    if (!s) return null;
    let best: Grip | null = null;
    let far = GRAB_PX;
    const near = (p: Cartesian3, index: number, insert: boolean, bonus: number): void => {
      const c = screen(p);
      const d = c ? Math.hypot(c.x - x, c.y - y) - bonus : Infinity;
      if (c && d < far) { far = d; best = { index, insert, x: c.x, y: c.y }; }
    };
    s.mission.items.forEach((it, i) => { if (it.kind === 'TAKEOFF' || canMove(it)) near(worldOf(s, it), i, false, 2); });
    if (s.from !== 'onboard' || picked !== null) for (const g of gaps(s.mission, s.home)) if (distanceM(g.a, g.b) >= 12) near(between(s, g.a, g.b), g.after, true, 0);
    // 기체가 더 가까우면 기체를 고르려는 것이다
    if (best && opts.vehicleNear(x, y, Math.max(6, far)) !== null) return null;
    return best;
  }

  // ----- 고치기 -----
  const undo: Array<{ sysId: number; made: Mission; before: Mission }> = [];
  function put(s: Subject, next: Mission): void {
    if (s.from === 'fleet') {
      const list = ctx.store.state.fleetDraft ?? [];
      const len = (m: Mission): number => gaps(m, s.home).reduce((a, g) => a + distanceM(g.a, g.b), 0) || 1;
      ctx.session.setFleetDraft(list.map((it) => {
        if (it.sysId !== s.sysId) return it;
        const k = len(next) / len(it.mission);
        return { ...it, mission: next, lengthM: it.lengthM * k, timeS: it.timeS * k };
      }));
    } else ctx.session.setDraft(next, s.sysId);
    emit(ctx.bus, 'draft-edited', null);
  }
  function apply(s: Subject, next: Mission, settle?: { index: number; was: GeoPoint | null }): void {
    if (next === s.mission) return;
    undo.push({ sysId: s.sysId, made: next, before: s.mission });
    if (undo.length > 50) undo.shift();
    const mine = undo[undo.length - 1];
    put(s, next);
    if (!settle) return;
    void settleAlt(next, settle.index, s.home, ctx.session.samplerFor(s.sysId), settle.was).then((done) => {
      const now = subject();
      if (now?.mission !== next) return; // 그사이 또 고쳤거나 버렸다
      mine.made = done;
      put(now, done);
    }, () => undefined);
  }
  function undoOne(): boolean {
    const last = undo[undo.length - 1];
    const s = subject();
    if (!last || !s || s.sysId !== last.sysId || s.mission !== last.made) { undo.length = 0; return false; }
    undo.pop();
    const before = { ...last.before, createdAtMs: Math.max(Date.now(), s.mission.createdAtMs + 1) };
    const prev = undo[undo.length - 1];
    if (prev?.made === last.before) prev.made = before;
    put(s, before);
    if (picked !== null && !before.items[picked]) picked = null;
    refresh();
    return true;
  }

  // ----- 끌기 -----
  const line = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  line.setAttribute('class', 'path-line');
  line.innerHTML = '<polyline/><circle r="9"/>';
  const tip = h('div', 'send-tip');
  host.append(line, tip);
  interface Drag { s: Subject; grip: Grip; start: { x: number; y: number }; moved: boolean; at: GeoPoint | null; ends: MissionItem[]; plane: Ellipsoid }
  let drag: Drag | null = null;
  let tookAt = -1;
  const local = (e: PointerEvent): { x: number; y: number } => { const r = viewer.canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  /** 그 점이 떠 있는 높이의 수평면에서 마우스가 가리키는 자리: 점이 마우스를 그대로 따라온다 */
  function onPlane(x: number, y: number, plane: Ellipsoid): GeoPoint | null {
    const ray = viewer.camera.getPickRay(new Cartesian2(x, y), new Ray());
    const hit = ray ? IntersectionTests.rayEllipsoid(ray, plane) : undefined;
    if (!ray || !hit || hit.start > 20_000) return null;
    const c = Cartographic.fromCartesian(Ray.getPoint(ray, hit.start));
    return { latDeg: CesiumMath.toDegrees(c.latitude), lonDeg: CesiumMath.toDegrees(c.longitude) };
  }
  function endDrag(): void {
    if (!drag) return;
    drag = null;
    chip.classList.remove('drag');
    line.classList.remove('on');
    tip.classList.remove('on');
    scene.screenSpaceCameraController.enableInputs = true;
  }
  canvasHost.addEventListener('pointerdown', (e) => {
    tookAt = -1;
    if (e.button !== 0 || e.shiftKey || e.ctrlKey) return;
    const at = local(e);
    const grip = gripAt(at.x, at.y);
    if (!grip) { if (picked !== null) close(); return; }
    const s = subject()!;
    const list = gaps(s.mission, s.home);
    const ends = grip.insert ? list.filter((g) => g.after === grip.index).flatMap((g) => [g.a, g.b])
      : [...list.filter((g) => g.b === s.mission.items[grip.index]).map((g) => g.a), ...list.filter((g) => g.after === grip.index).map((g) => g.b)];
    const own = grip.insert ? (heightOf(s, ends[0]) + heightOf(s, ends[1])) / 2 : heightOf(s, s.mission.items[grip.index]);
    const r = Ellipsoid.WGS84.radii;
    drag = { s, grip, start: at, moved: false, at: null, ends, plane: new Ellipsoid(r.x + own, r.y + own, r.z + own) };
    tookAt = performance.now();
    scene.screenSpaceCameraController.enableInputs = false;
    e.stopImmediatePropagation(); // 기체 끌기가 같은 누름을 가져가지 않게
  }, true);
  window.addEventListener('pointermove', (e) => {
    if (!drag) {
      if (e.buttons === 0 && e.target === viewer.canvas) { const at = local(e); canvasHost.classList.toggle('on-grip', gripAt(at.x, at.y) !== null); }
      return;
    }
    const at = local(e);
    if (!drag.moved && Math.hypot(at.x - drag.start.x, at.y - drag.start.y) < 5) return;
    if (!drag.grip.insert && !canMove(drag.s.mission.items[drag.grip.index])) return; // 이륙 지점은 옮기지 않는다
    drag.moved = true;
    chip.classList.add('drag'); // 놓을 자리를 가리지 않게
    drag.at = onPlane(at.x, at.y, drag.plane);
    const ends = drag.ends.map((it) => screen(worldOf(drag!.s, it)));
    const pts = [ends[0], at, ends[1]].filter((p): p is { x: number; y: number } => !!p);
    line.querySelector('polyline')!.setAttribute('points', pts.map((p) => `${p.x.toFixed(0)},${p.y.toFixed(0)}`).join(' '));
    const c = line.querySelector('circle')!;
    c.setAttribute('cx', String(at.x));
    c.setAttribute('cy', String(at.y));
    line.classList.add('on');
    setText(tip, drag.at ? drag.ends.map((it) => formatDistance(distanceM(it, drag!.at!))).join(' · ') : '놓을 수 없음');
    tip.style.transform = `translate(${at.x + 18}px, ${at.y - 14}px)`;
    tip.classList.add('on');
  });
  window.addEventListener('pointerup', (e) => {
    const d = drag;
    if (!d) return;
    const onMap = document.elementFromPoint(e.clientX, e.clientY) === viewer.canvas; // 값 창이 다시 나타나기 전에 본다
    endDrag();
    const now = subject();
    if (!now || now.mission !== d.s.mission) return; // 끄는 사이에 경로가 바뀌었다
    if (!d.moved) {
      // 눌렀다 뗐다: 경유점이면 옆에 값을 연다. 사이 점이면 그 자리에 하나 끼운다
      if (d.grip.insert) {
        const [a, b] = d.ends;
        apply(now, insertAfter(now.mission, d.grip.index, { latDeg: (a.latDeg + b.latDeg) / 2, lonDeg: (a.lonDeg + b.lonDeg) / 2 }), { index: d.grip.index + 1, was: null });
        open(d.grip.index + 1);
      } else open(d.grip.index);
      return;
    }
    // 단추·창 위에 놓으면 취소로 본다
    if (!d.at || !onMap) return;
    if (d.grip.insert) {
      apply(now, insertAfter(now.mission, d.grip.index, d.at), { index: d.grip.index + 1, was: null });
      open(d.grip.index + 1);
    } else {
      const was = now.mission.items[d.grip.index];
      apply(now, moveItem(now.mission, d.grip.index, d.at), { index: d.grip.index, was: { latDeg: was.latDeg, lonDeg: was.lonDeg } });
      if (picked !== null) open(d.grip.index);
    }
  });
  window.addEventListener('pointercancel', endDrag);
  window.addEventListener('blur', endDrag);

  // ----- 고른 점 옆의 값 -----
  const chip = h('div', 'wp-chip');
  const no = h('b', 'wp-no');
  const stepper = (icon: string, unit: string, title: string, step: number, set: (v: number) => void): { el: HTMLElement; input: HTMLInputElement } => {
    const box = h('span', 'wp-step');
    box.title = title;
    const less = h('button', '', '−');
    const more = h('button', '', '+');
    const input = h('input');
    input.type = 'number';
    input.step = String(step);
    input.setAttribute('aria-label', title);
    const by = (d: number): void => set(Number(input.value) + d);
    less.setAttribute('aria-label', `${title} 줄이기`);
    more.setAttribute('aria-label', `${title} 늘리기`);
    less.addEventListener('click', () => by(-step));
    more.addEventListener('click', () => by(step));
    input.addEventListener('change', () => set(Number(input.value)));
    const sign = h('i');
    sign.innerHTML = icon;
    box.append(sign, less, input, h('span', 'wp-unit', unit), more);
    return { el: box, input };
  };
  const edit = (make: (m: Mission, i: number) => Mission): void => {
    const s = subject();
    if (!s || picked === null || document.body.dataset.uploading === '1') return;
    apply(s, make(s.mission, picked));
    refresh();
  };
  const alt = stepper(svg('alt', 16), 'm', '이륙 지점 위 높이', ALT_STEP_M, (v) => edit((m, i) => setItemAlt(m, i, v)));
  const wait = stepper(svg('hold', 16), '초', '이 자리에 머무는 시간', HOLD_STEP_S, (v) => edit((m, i) => setItemHold(m, i, v)));
  const del = h('button', 'wp-del');
  del.innerHTML = svg('trash', 18);
  del.title = '경유점 지우기 (Delete)';
  const back = h('button', 'wp-undo');
  back.innerHTML = svg('undo', 18);
  back.title = '되돌리기 (Ctrl+Z)';
  const remove = (): void => {
    const s = subject();
    if (!s || picked === null || !canRemove(s.mission, picked)) return;
    const i = picked;
    const next = removeItem(s.mission, i);
    picked = null;
    // 지운 자리를 곧장 잇는 길에 건물이 있을 수 있다: 뒤따르는 점의 높이를 다시 맞춘다
    const after = next.items[i]?.kind === 'WAYPOINT' ? i : i - 1;
    apply(s, next, { index: after, was: next.items[after] });
    refresh();
  };
  del.addEventListener('click', remove);
  back.addEventListener('click', () => undoOne());
  chip.append(no, alt.el, wait.el, del, back);
  host.append(chip);
  for (const ev of ['pointerdown', 'wheel'] as const) chip.addEventListener(ev, (e) => e.stopPropagation());

  function place(): void {
    if (picked === null) return;
    const s = subject();
    const it = s?.mission.items[picked];
    const p = s && it ? screen(worldOf(s, it)) : null;
    const ok = !!p && p.x > 0 && p.y > 0 && p.x < host.clientWidth && p.y < host.clientHeight;
    chip.classList.toggle('away', !ok);
    if (!p || !ok) return;
    const w = chip.offsetWidth;
    const t = chip.offsetHeight;
    const y = p.y - t - 26 > 70 ? p.y - t - 26 : p.y + 26;
    chip.style.transform = `translate(${Math.round(Math.max(8, Math.min(host.clientWidth - w - 8, p.x - w / 2)))}px, ${Math.round(Math.max(8, Math.min(host.clientHeight - t - 8, y)))}px)`;
  }
  function refresh(): void {
    const s = opts.blocked() ? null : subject();
    const it = s && picked !== null ? s.mission.items[picked] : undefined;
    if (!s || !it || (it.kind !== 'TAKEOFF' && !canMove(it))) picked = null;
    emit(ctx.bus, 'path-picked', picked);
    chip.classList.toggle('open', picked !== null);
    if (it && picked !== null) {
      setText(no, it.kind === 'TAKEOFF' ? '이륙' : it.kind === 'LAND' ? '착륙' : String(picked + 1));
      if (document.activeElement !== alt.input) alt.input.value = String(Math.round(it.altRelM));
      if (document.activeElement !== wait.input) wait.input.value = String(holdOf(it));
      alt.el.hidden = it.kind === 'LAND';
      wait.el.hidden = it.kind !== 'WAYPOINT' || (it.raw?.command ?? 16) !== 16;
      del.hidden = !canRemove(s!.mission, picked);
      back.hidden = !undo.length;
    }
    draw();
    place();
  }
  function open(index: number): void {
    picked = index;
    refresh();
  }
  function close(): void {
    if (picked === null) return;
    picked = null;
    refresh();
  }
  // 다른 기체를 고르거나 초안을 버리면 고른 점도 놓는다
  let whose = '';
  ctx.store.subscribe(() => {
    const s = subject();
    const key = s ? `${s.sysId}` : '';
    if (key !== whose) { whose = key; picked = null; undo.length = 0; }
    refresh();
  });
  // 임무 창의 표에서 고친 것도 같은 길로 간다 (되돌리기 · 높이 맞추기)
  on<number>(ctx.bus, 'path-pick', (i) => {
    const s = subject();
    const it = s?.mission.items[i];
    if (!s || !it || opts.blocked()) return;
    open(i);
    const p = screen(worldOf(s, it));
    if (!p || p.x < 0 || p.y < 0 || p.x > host.clientWidth || p.y > host.clientHeight) emit<GeoPoint>(ctx.bus, 'map-focus', it.kind === 'TAKEOFF' ? s.home : { latDeg: it.latDeg, lonDeg: it.lonDeg });
  });
  on<{ make: (m: Mission) => Mission; removed?: number }>(ctx.bus, 'path-edit', ({ make, removed }) => {
    const s = subject();
    if (!s || document.body.dataset.uploading === '1') return;
    const next = make(s.mission);
    if (next === s.mission) return;
    if (removed === undefined) apply(s, next);
    else {
      picked = null;
      const after = next.items[removed]?.kind === 'WAYPOINT' ? removed : removed - 1;
      apply(s, next, { index: after, was: next.items[after] });
    }
    refresh();
  });
  scene.postRender.addEventListener(place);
  window.addEventListener('keydown', (e) => {
    if (isTyping(e.target)) return;
    if (e.key === 'Escape' && (drag || picked !== null)) { endDrag(); close(); e.stopImmediatePropagation(); return; }
    if (opts.blocked()) return;
    if (e.key === 'Delete' && picked !== null) { e.preventDefault(); remove(); }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ' && undo.length) { e.preventDefault(); undoOne(); }
  }, true);

  return { took: () => tookAt >= 0 && performance.now() - tookAt < 60_000, isOpen: () => picked !== null, close };
}
