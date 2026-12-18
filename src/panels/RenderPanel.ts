/**
 * 화면 효과 창. 지도의 조명·대기·그림자·후처리를 하나씩 켜고 끈다 (이 브라우저에 저장, 열린 지도에 바로 적용).
 * 표현만 바꾸며 기체·명령·경고에는 영향이 없다.
 */
import { currentKstHour, DEFAULT_RENDER_SETTINGS, loadRenderSettings, publishRenderSettings, type RenderSettings } from '../render/lighting';
import { emit, h, on, setText, type PanelContext } from './Panel';

type Flag = { [K in keyof RenderSettings]: RenderSettings[K] extends boolean ? K : never }[keyof RenderSettings];

const TOGGLES: Array<[Flag, string]> = [
  ['shadows', '그림자'],
  ['softShadows', '부드러운 그림자'],
  ['sunLight', '땅의 햇빛 명암'],
  ['atmosphere', '대기 산란 (하늘·먼 땅)'],
  ['fog', '거리 안개'],
  ['hdr', 'HDR · 톤매핑'],
  ['ssao', '구석 그늘 (SSAO, 무거움)'],
  ['fxaa', '계단 현상 줄이기 (FXAA)'],
  ['imageryBoost', '위성 사진 또렷하게'],
  ['hillshade', '지형 음영 (산 굴곡)'],
  ['mapNames', '도로명 · 지명'],
  ['paintGround', '바닥: 재질 · 실측 도로 (항공사진 대신)'],
  ['roadUse', '차로 · 보도 (실측 폭)'],
  ['coverage', '본 구역 (카메라가 훑은 띠)'],
  ['showFps', '초당 프레임 수 표시'],
];

const hourText = (hour: number): string => `${String(Math.floor(hour)).padStart(2, '0')}:${String(Math.round((hour % 1) * 60)).padStart(2, '0')}`;

export function mountRenderPanel(ctx: PanelContext, parent: HTMLElement): void {
  const el = h('div', 'render-panel');
  const toggle = h('button', 'tool-button render-toggle', '화면 효과');
  const body = h('div', 'render-body');
  el.append(toggle, body);
  parent.append(el);
  let settings = loadRenderSettings();

  const commit = (): void => publishRenderSettings(settings);
  const check = (label: string, get: () => boolean, set: (v: boolean) => void): HTMLInputElement => {
    const input = h('input');
    input.type = 'checkbox';
    input.checked = get();
    input.addEventListener('change', () => {
      set(input.checked);
      commit();
      sync();
    });
    const row = h('label', 'render-row');
    row.append(input, h('span', '', label));
    body.append(row);
    return input;
  };

  body.append(h('div', 'render-title', '해 (한국 표준시)'));
  const nowBox = check('지금 시각의 해 위치', () => settings.sunMode === 'now', (v) => { settings.sunMode = v ? 'now' : 'manual'; });
  const nightBox = check('밤에도 지도가 보이게 (끄면 실제처럼 깜깜)', () => settings.nightAsDay, (v) => { settings.nightAsDay = v; });
  const hourRow = h('label', 'render-row render-slider');
  const hour = h('input');
  hour.type = 'range';
  hour.min = '0';
  hour.max = '24';
  hour.step = '0.25';
  const hourOut = h('span', 'render-value');
  hourRow.append(h('span', '', '시각'), hour, hourOut);
  body.append(hourRow);
  hour.addEventListener('input', () => {
    settings.hourKst = Number(hour.value);
    commit();
    sync();
  });

  // 숲의 계절 색 (임상도). 화면 효과 설정과 따로 이 기기에 기억한다: 0 = 오늘 날짜
  body.append(h('div', 'render-title', '숲 계절 (임상도)'));
  const seasonRow = h('label', 'render-row render-slider');
  const season = h('input');
  season.type = 'range';
  season.min = '0';
  season.max = '12';
  season.step = '1';
  const seasonOut = h('span', 'render-value');
  seasonRow.append(h('span', '', '달'), season, seasonOut);
  body.append(seasonRow);
  const showSeason = (): void => { seasonOut.textContent = season.value === '0' ? '오늘' : `${season.value}월`; };
  try { season.value = window.localStorage.getItem('gcs-season') ?? '0'; } catch { season.value = '0'; }
  showSeason();
  season.addEventListener('change', () => {
    try {
      if (season.value === '0') window.localStorage.removeItem('gcs-season');
      else window.localStorage.setItem('gcs-season', season.value);
    } catch { /* 저장 못 해도 동작은 한다 */ }
    window.dispatchEvent(new Event('gcs-season'));
  });
  season.addEventListener('input', showSeason);

  body.append(h('div', 'render-title', '효과'));
  const boxes = TOGGLES.map(([key, label]) => ({ key, box: check(label, () => settings[key], (v) => { settings[key] = v; }) }));

  const exposureRow = h('label', 'render-row render-slider');
  const exposure = h('input');
  exposure.type = 'range';
  exposure.min = '0.5';
  exposure.max = '1.8';
  exposure.step = '0.05';
  const exposureOut = h('span', 'render-value');
  exposureRow.append(h('span', '', '노출'), exposure, exposureOut);
  body.append(exposureRow);
  exposure.addEventListener('input', () => {
    settings.exposure = Number(exposure.value);
    commit();
    sync();
  });

  const reset = h('button', 'tool-button', '기본값으로');
  reset.addEventListener('click', () => {
    settings = { ...DEFAULT_RENDER_SETTINGS };
    commit();
    sync();
  });
  const light = h('button', 'tool-button', '가볍게 (느린 장비)');
  light.title = '그림자·구석 그늘·HDR 을 꺼서 화면을 가볍게 합니다';
  light.addEventListener('click', () => {
    settings = { ...settings, shadows: false, softShadows: false, ssao: false, hdr: false, fog: false };
    commit();
    sync();
  });
  const buttons = h('div', 'render-buttons');
  buttons.append(reset, light);
  body.append(buttons, h('div', 'render-note', '표현만 바꿉니다. 기체·명령·경고에는 영향이 없습니다.'));

  function sync(): void {
    nowBox.checked = settings.sunMode === 'now';
    nightBox.checked = settings.nightAsDay;
    nightBox.disabled = settings.sunMode !== 'now';
    hour.disabled = settings.sunMode === 'now';
    hour.value = String(settings.sunMode === 'now' ? currentKstHour() : settings.hourKst);
    setText(hourOut, hourText(settings.sunMode === 'now' ? currentKstHour() : settings.hourKst));
    for (const { key, box } of boxes) box.checked = settings[key];
    exposure.value = String(settings.exposure);
    exposure.disabled = !settings.hdr;
    setText(exposureOut, settings.exposure.toFixed(2));
  }
  sync();

  toggle.addEventListener('click', () => {
    el.classList.toggle('open');
    if (el.classList.contains('open')) {
      settings = loadRenderSettings();
      sync();
      emit(ctx.bus, 'left-panel', 'render'); // 다른 왼쪽 창은 닫는다
    }
  });
  on<string>(ctx.bus, 'left-panel', (name) => { if (name !== 'render') el.classList.remove('open'); });
}
