/**
 * 레이아웃 프리셋(JSON)을 읽어 패널을 자리에 놓는다.
 * 새 화면 구성은 presets/ 에 JSON 을 하나 더 두고 아래 PRESETS 에 등록하면 된다. 패널 코드는 건드리지 않는다.
 */
import { h, type Panel, type PanelContext, type PanelFactory } from '../panels/Panel';
import dual from './presets/dual.json';
import single from './presets/single.json';

export interface PanelRef {
  panel: string;
  variant?: string;
}

export interface WindowLayout {
  /** ① 상태 바 */
  top?: PanelRef;
  /** ② 가장 넓은 자리 (지도) */
  main: PanelRef;
  /** ⑦ main 위 왼쪽 아래에 겹쳐 뜨는 작은 창. 누르면 main 과 자리를 바꾼다 */
  pip?: PanelRef;
  /** ③~⑥ 오른쪽 고정 열. 위에서부터 순서대로 놓인다 */
  right?: PanelRef[];
}

export interface LayoutPreset {
  name: string;
  description: string;
  windows: Record<string, WindowLayout>;
}

export const PRESETS: Record<string, LayoutPreset> = { single, dual };

export function resolveLayout(search: string): { preset: LayoutPreset; windowId: number; note: string } {
  const params = new URLSearchParams(search);
  const name = params.get('layout') ?? 'single';
  const preset = PRESETS[name] ?? PRESETS.single;
  const requested = Number(params.get('window') ?? '1');
  const windowId = preset.windows[String(requested)] ? requested : 1;
  let note = '';
  if (!PRESETS[name]) note = `레이아웃 '${name}' 이 없어 single 로 열었습니다`;
  else if (windowId !== requested) note = `${name} 레이아웃에 창 ${requested} 이 없어 창 1 로 열었습니다`;
  return { preset, windowId, note };
}

export function mountLayout(
  root: HTMLElement,
  layout: WindowLayout,
  ctx: PanelContext,
  registry: Record<string, PanelFactory>,
): void {
  const make = (ref: PanelRef): Panel => {
    const factory = registry[ref.panel];
    if (!factory) throw new Error(`레이아웃이 모르는 패널을 가리킵니다: ${ref.panel}`);
    return factory(ctx, ref.variant);
  };
  const grid = h('div', `layout${layout.right?.length ? ' has-right' : ''}`);
  root.append(grid);

  if (layout.top) {
    const slot = h('div', 'slot slot-top');
    slot.append(make(layout.top).el);
    grid.append(slot);
  }
  if (layout.right?.length) {
    const slot = h('div', 'slot slot-right');
    for (const ref of layout.right) slot.append(make(ref).el);
    grid.append(slot);
  }

  const mainSlot = h('div', 'slot slot-main');
  grid.append(mainSlot);
  let mainPanel = make(layout.main);
  mainSlot.append(mainPanel.el);

  if (layout.pip) {
    const pipSlot = h('div', 'slot-pip');
    const swap = h('button', 'pip-swap', '⤢');
    swap.title = '눌러서 큰 화면과 바꾸기';
    swap.setAttribute('aria-label', '작은 화면과 큰 화면 바꾸기');
    let pipPanel = make(layout.pip);
    pipPanel.setCompact?.(true);
    pipSlot.append(pipPanel.el, swap);
    mainSlot.append(pipSlot);
    swap.addEventListener('click', () => {
      [mainPanel, pipPanel] = [pipPanel, mainPanel];
      mainSlot.insertBefore(mainPanel.el, mainSlot.firstChild);
      pipSlot.insertBefore(pipPanel.el, swap);
      mainPanel.setCompact?.(false);
      pipPanel.setCompact?.(true);
    });
  }

}
