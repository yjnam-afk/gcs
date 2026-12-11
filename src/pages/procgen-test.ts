/**
 * 건물 생성 시험 페이지 (1단계).
 * 외곽선 두 개(직사각형, ㄱ자)를 넣으면 판상형 아파트가 Cesium 지형 위에 선다.
 * GCS 본 화면과는 따로 도는 페이지이고, 텔레메트리·명령 기능을 건드리지 않는다.
 *
 * 주소 옵션: ?lat=..&lon=.. (세울 곳), ?plain=1 (효과를 모두 끈 상태로 시작)
 */
import { Cartesian3, HeadingPitchRange, Math as CesiumMath, Matrix4, type Model, type Viewer } from 'cesium';
import { createViewer, getWorldTerrain, terrainSourceLabel } from '../cesium/setup';
import { DEFAULT_PROCGEN_CONFIG, generateBuilding, type BuildingMesh, type GroundFloor, type ProcgenConfig, type RailingStyle, type Vec2 } from '../procgen';
import { createBuildingModel, localToCartographic, sampleGroundRange } from '../render/buildingPrimitive';
import {
  applyRenderSettings,
  currentKstHour,
  DEFAULT_RENDER_SETTINGS,
  loadRenderSettings,
  PLAIN_RENDER_SETTINGS,
  type RenderSettings,
} from '../render/lighting';

const query = new URLSearchParams(window.location.search);
/** 기본 위치: 남양주 다산동 근처의 비탈 */
const SITE = {
  latDeg: Number(query.get('lat')) || 37.6262,
  lonDeg: Number(query.get('lon')) || 127.14259,
};

interface Lot {
  name: string;
  /** 시험 위치에서 동·북으로 떨어진 거리 m */
  offset: Vec2;
  footprint: Vec2[];
  floors: number;
}

const LOTS: Lot[] = [
  { name: '직사각형', offset: [-45, 0], footprint: [[0, 0], [62, 0], [62, 12.5], [0, 12.5]], floors: 20 },
  { name: 'ㄱ자', offset: [50, -10], footprint: [[0, 0], [52, 0], [52, 13], [13, 13], [13, 42], [0, 42]], floors: 15 },
];

interface Options {
  shape: 'apartmentSlab' | 'box';
  floors: number; // 0 = 외곽선마다 정해 둔 층수
  groundFloor: GroundFloor;
  railing: RailingStyle;
  seed: string;
}

const options: Options = { shape: 'apartmentSlab', floors: 0, groundFloor: 'auto', railing: 'glass', seed: 'B-0001' };
// 시험 페이지는 건물 형상을 보기 좋게 오후 3시 해로 시작한다 (본 화면 설정과는 따로 둔다)
let settings: RenderSettings = query.get('plain') ? { ...PLAIN_RENDER_SETTINGS } : { ...loadRenderSettings(), sunMode: 'manual', hourKst: 15 };

const viewer: Viewer = createViewer(document.getElementById('map') as HTMLElement, { interactive: true, city: false, adaptive: false, look: false });
const panel = document.getElementById('panel') as HTMLElement;

interface Built {
  lot: Lot;
  mesh: BuildingMesh;
  model: Model;
  origin: { lonDeg: number; latDeg: number };
  ground: { minM: number; maxM: number; samples: number };
  uploadMs: number;
}
let built: Built[] = [];
let buildToken = 0;
const groundCache = new Map<string, Promise<{ minM: number; maxM: number; samples: number }>>();

function lotOrigin(lot: Lot): { lonDeg: number; latDeg: number } {
  const [c] = localToCartographic(SITE.lonDeg, SITE.latDeg, [lot.offset]);
  return { lonDeg: CesiumMath.toDegrees(c.longitude), latDeg: CesiumMath.toDegrees(c.latitude) };
}

async function rebuild(): Promise<void> {
  const token = (buildToken += 1);
  setStatus('만드는 중…');
  const provider = await getWorldTerrain();
  const config: ProcgenConfig = {
    ...DEFAULT_PROCGEN_CONFIG,
    apartmentSlab: { ...DEFAULT_PROCGEN_CONFIG.apartmentSlab, groundFloor: options.groundFloor, railingStyle: options.railing },
  };
  const next: Built[] = [];
  for (const [i, lot] of LOTS.entries()) {
    const origin = lotOrigin(lot);
    const key = `${origin.lonDeg},${origin.latDeg}`;
    let groundPromise = groundCache.get(key);
    if (!groundPromise) {
      groundPromise = sampleGroundRange(provider, origin.lonDeg, origin.latDeg, lot.footprint);
      groundCache.set(key, groundPromise);
    }
    const ground = await groundPromise;
    const floors = options.floors || lot.floors;
    const mesh = generateBuilding(
      {
        id: `${options.seed}-${i}`,
        footprint: lot.footprint,
        heightM: floors * 2.9 + 1.65,
        floors,
        use: 'apartment',
        type: options.shape,
        groundMinM: ground.minM,
        groundMaxM: ground.maxM,
        heightSource: 'data',
      },
      config,
    );
    const started = performance.now();
    const model = await createBuildingModel(mesh, { ...origin, groundMaxM: ground.maxM }, { textures: settings.textures, normalMaps: settings.normalMaps, skyReflection: settings.skyReflection });
    next.push({ lot, mesh, model, origin, ground, uploadMs: performance.now() - started });
  }
  if (token !== buildToken) return; // 그 사이 다시 눌렀다
  for (const b of built) viewer.scene.primitives.remove(b.model);
  for (const b of next) viewer.scene.primitives.add(b.model);
  built = next;
  renderStats();
  setStatus(provider ? '' : '지형 자료가 없어 평평한 땅 위에 세웠습니다 (Cesium ion 토큰 또는 사내 지형 주소 필요)');
}

type ViewName = 'front' | 'back' | 'roof' | 'close' | 'ground' | 'wide';
const VIEWS: Record<ViewName, { label: string; lot: number; at: [number, number, number]; heading: number; pitch: number; range: number }> = {
  wide: { label: '전체', lot: -1, at: [20, 10, 25], heading: 330, pitch: -18, range: 250 },
  front: { label: '정면', lot: 0, at: [31, 6, 28], heading: 345, pitch: -8, range: 110 },
  back: { label: '배면', lot: 0, at: [31, 6, 28], heading: 165, pitch: -8, range: 110 },
  close: { label: '발코니 근접', lot: 0, at: [20, -1, 30], heading: 320, pitch: -6, range: 22 },
  roof: { label: '옥상', lot: 0, at: [31, 6, 58], heading: 200, pitch: -32, range: 60 },
  ground: { label: '1층·기단', lot: 0, at: [31, 6, 4], heading: 335, pitch: -5, range: 75 },
};

let viewPicked = false;

function view(name: ViewName, picked = true): void {
  if (picked) viewPicked = true;
  const v = VIEWS[name];
  const lot = LOTS[Math.max(v.lot, 0)];
  const b = built.find((x) => x.lot === lot);
  const base = b ? b.ground.maxM : 0;
  const offset: Vec2 = v.lot < 0 ? [v.at[0], v.at[1]] : [lot.offset[0] + v.at[0], lot.offset[1] + v.at[1]];
  const [c] = localToCartographic(SITE.lonDeg, SITE.latDeg, [offset]);
  const center = Cartesian3.fromRadians(c.longitude, c.latitude, base + v.at[2]);
  viewer.camera.lookAt(center, new HeadingPitchRange(CesiumMath.toRadians(v.heading), CesiumMath.toRadians(v.pitch), v.range));
  viewer.camera.lookAtTransform(Matrix4.IDENTITY); // 시점만 옮기고 마우스 조작은 그대로
}

// ---------------------------------------------------------------- 화면

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...children);
  return node;
}

const status = el('div', { id: 'status' });
const stats = el('div');
function setStatus(text: string): void {
  status.textContent = text;
}

function toggle(label: string, key: keyof RenderSettings, rebuildAfter = false): HTMLElement {
  const input = el('input', { type: 'checkbox', 'data-key': key });
  input.checked = settings[key] === true;
  input.addEventListener('change', () => {
    (settings as unknown as Record<string, unknown>)[key] = input.checked;
    commit(rebuildAfter);
  });
  return el('label', { class: 'row' }, input, label);
}

function commit(rebuildAfter: boolean): void {
  applyRenderSettings(viewer, settings);
  if (rebuildAfter) void rebuild();
}

const hourText = (h: number): string => `${String(Math.floor(h)).padStart(2, '0')}:${String(Math.round((h % 1) * 60)).padStart(2, '0')}`;

function buildPanel(): void {
  panel.replaceChildren();
  const fold = el('button', {}, '접기');
  fold.addEventListener('click', () => {
    panel.classList.toggle('collapsed');
    fold.textContent = panel.classList.contains('collapsed') ? '펴기' : '접기';
  });
  panel.append(el('h1', {}, '건물 생성 시험', fold), el('p', { class: 'note' }, `외곽선 → 판상형 아파트 · 지형: ${terrainSourceLabel}`), status);

  // 시점
  panel.append(el('h2', {}, '시점'));
  const views = el('div', { class: 'buttons' });
  for (const name of Object.keys(VIEWS) as ViewName[]) {
    const b = el('button', {}, VIEWS[name].label);
    b.addEventListener('click', () => view(name));
    views.append(b);
  }
  panel.append(views);

  // 건물
  panel.append(el('h2', {}, '건물'));
  const select = <T extends string>(label: string, items: [T, string][], value: T, onChange: (v: T) => void): HTMLElement => {
    const s = el('select');
    for (const [v, text] of items) s.append(el('option', { value: v }, text));
    s.value = value;
    s.addEventListener('change', () => onChange(s.value as T));
    return el('label', { class: 'field' }, label, s);
  };
  panel.append(
    select('형태', [['apartmentSlab', '판상형 아파트 (생성)'], ['box', '단순 상자 (비교)']], options.shape, (v) => {
      options.shape = v;
      void rebuild();
    }),
    select('1층', [['auto', '자동 (건물 번호로 정함)'], ['pilotis', '필로티'], ['entrance', '출입구']], options.groundFloor, (v) => {
      options.groundFloor = v;
      void rebuild();
    }),
    select('난간', [['glass', '유리 난간'], ['bars', '살 난간'], ['solid', '막힌 난간']], options.railing, (v) => {
      options.railing = v;
      void rebuild();
    }),
  );
  const floors = el('input', { type: 'range', min: '0', max: '35', step: '1', value: String(options.floors) });
  const floorsOut = el('output', {}, options.floors ? `${options.floors}층` : '기본');
  floors.addEventListener('input', () => {
    floorsOut.textContent = Number(floors.value) ? `${floors.value}층` : '기본';
  });
  floors.addEventListener('change', () => {
    options.floors = Number(floors.value);
    void rebuild();
  });
  const seed = el('input', { type: 'text', value: options.seed });
  seed.addEventListener('change', () => {
    options.seed = seed.value.trim() || 'B-0001';
    void rebuild();
  });
  panel.append(el('label', { class: 'field' }, '층수', floors, floorsOut), el('label', { class: 'field' }, '건물 번호', seed));

  // 해
  panel.append(el('h2', {}, '해 (한국 표준시)'));
  const nowBox = el('input', { type: 'checkbox' });
  nowBox.checked = settings.sunMode === 'now';
  const hour = el('input', { type: 'range', min: '0', max: '24', step: '0.25', value: String(settings.hourKst) });
  const hourOut = el('output', {}, hourText(settings.sunMode === 'now' ? currentKstHour() : settings.hourKst));
  hour.disabled = nowBox.checked;
  nowBox.addEventListener('change', () => {
    settings.sunMode = nowBox.checked ? 'now' : 'manual';
    hour.disabled = nowBox.checked;
    hourOut.textContent = hourText(nowBox.checked ? currentKstHour() : settings.hourKst);
    commit(false);
  });
  hour.addEventListener('input', () => {
    settings.hourKst = Number(hour.value);
    hourOut.textContent = hourText(settings.hourKst);
    commit(false);
  });
  panel.append(el('label', { class: 'row' }, nowBox, '지금 시각의 해 위치'), el('label', { class: 'field' }, '시각', hour, hourOut));

  // 효과
  panel.append(el('h2', {}, '효과 (하나씩 켜고 끔)'));
  panel.append(
    toggle('햇빛 방향 명암', 'sunLight'),
    toggle('그림자', 'shadows'),
    toggle('부드러운 그림자', 'softShadows'),
    toggle('대기 산란 (하늘·먼 땅)', 'atmosphere'),
    toggle('거리 안개', 'fog'),
    toggle('HDR · 톤매핑', 'hdr'),
    toggle('SSAO (구석 그늘)', 'ssao'),
    toggle('FXAA (계단 현상 줄이기)', 'fxaa'),
    toggle('건물 텍스처', 'textures', true),
    toggle('요철 (노멀맵)', 'normalMaps', true),
    toggle('주변 하늘빛 반사 (동적 환경맵)', 'skyReflection', true),
  );
  const tone = select('톤매핑', [['PBR_NEUTRAL', 'PBR Neutral'], ['ACES', 'ACES'], ['FILMIC', 'Filmic'], ['REINHARD', 'Reinhard']], settings.tonemapper, (v) => {
    settings.tonemapper = v;
    commit(false);
  });
  const exposure = el('input', { type: 'range', min: '0.4', max: '2', step: '0.05', value: String(settings.exposure) });
  const exposureOut = el('output', {}, settings.exposure.toFixed(2));
  exposure.addEventListener('input', () => {
    settings.exposure = Number(exposure.value);
    exposureOut.textContent = settings.exposure.toFixed(2);
    commit(false);
  });
  panel.append(tone, el('label', { class: 'field' }, '노출', exposure, exposureOut));
  const presets = el('div', { class: 'buttons' });
  const allOn = el('button', { class: 'primary' }, '모두 켜기');
  allOn.addEventListener('click', () => preset({ ...DEFAULT_RENDER_SETTINGS }));
  const allOff = el('button', {}, '모두 끄기');
  allOff.addEventListener('click', () => preset({ ...PLAIN_RENDER_SETTINGS }));
  presets.append(allOn, allOff);
  panel.append(presets);

  panel.append(el('h2', {}, '측정'), stats);
}

function preset(next: RenderSettings): void {
  const texturesChanged = next.textures !== settings.textures || next.normalMaps !== settings.normalMaps || next.skyReflection !== settings.skyReflection;
  settings = next;
  buildPanel();
  renderStats();
  commit(texturesChanged);
}

function renderStats(): void {
  stats.replaceChildren();
  if (built.length === 0) return;
  const table = el('table');
  table.append(el('thead', {}, el('tr', {}, el('th', {}, ''), ...built.map((b) => el('th', {}, b.lot.name)))));
  const body = el('tbody');
  const row = (label: string, value: (b: Built) => string): void => {
    body.append(el('tr', {}, el('td', {}, label), ...built.map((b) => el('td', {}, value(b)))));
  };
  row('꼭짓점', (b) => b.mesh.stats.vertices.toLocaleString());
  row('삼각형', (b) => b.mesh.stats.triangles.toLocaleString());
  row('생성 시간', (b) => `${b.mesh.stats.generateMs.toFixed(1)} ms`);
  row('화면에 올림', (b) => `${b.uploadMs.toFixed(0)} ms`);
  row('층수 · 층고', (b) => (b.mesh.type === 'box' ? '-' : `${b.mesh.info['층수']} · ${b.mesh.info['층고']} m`));
  row('1층', (b) => String(b.mesh.info['1층'] ?? '-'));
  row('계단실 · 물탱크', (b) => (b.mesh.type === 'box' ? '-' : `${b.mesh.info['계단실']} · ${b.mesh.info['물탱크']}`));
  row('땅 높이 (낮은~높은)', (b) => `${b.ground.minM.toFixed(1)}~${b.ground.maxM.toFixed(1)} m`);
  row('땅 높이 차', (b) => `${(b.ground.maxM - b.ground.minM).toFixed(1)} m`);
  row('기단 바닥', (b) => `${b.mesh.bounds.minZ.toFixed(1)} m`);
  row('최고 높이', (b) => `${b.mesh.bounds.maxZ.toFixed(1)} m`);
  table.append(body);
  stats.append(table, el('p', { class: 'note' }, '기단 바닥·최고 높이는 땅의 가장 높은 곳 기준. 기단이 땅의 가장 낮은 곳보다 아래까지 내려가 있어 비탈에서도 뜨지 않습니다.'));
}

buildPanel();
applyRenderSettings(viewer, settings);
view('wide', false);
// 땅 높이를 알고 난 뒤 한 번 더 맞춘다 (그 사이 사용자가 시점을 골랐으면 그대로 둔다)
void rebuild().then(() => {
  if (!viewPicked) view('wide', false);
});

if (import.meta.env.DEV) {
  // 자동 확인용
  Object.assign(window, {
    __procgen: {
      viewer,
      view,
      rebuild,
      options,
      site: SITE,
      built: () => built,
      groundAt: async (lonDeg: number, latDeg: number, footprint: Vec2[]) => sampleGroundRange(await getWorldTerrain(), lonDeg, latDeg, footprint),
      generate: generateBuilding,
      setSettings: (patch: Partial<RenderSettings>) => preset({ ...settings, ...patch }),
    },
  });
}
