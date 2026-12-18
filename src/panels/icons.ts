/** 도크·드론 메뉴·임무 창이 함께 쓰는 선 아이콘 */
import type { ReconKind } from '../mission/recon';

const ICON: Record<string, string> = {
  box: '<path d="M4 9l8-4 8 4v8l-8 4-8-4z"/><path d="M4 9l8 4 8-4M12 13v8"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  alt: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  speed: '<path d="M4 12h14M13 6l6 6-6 6"/>',
  batt: '<rect x="3" y="8" width="16" height="9" rx="2"/><path d="M21 11v3"/>',
  home: '<path d="M4 11l8-7 8 7M6 10v9h12v-9"/>',
  link: '<path d="M4 18v-2M9 18v-5M14 18v-9M19 18V5"/>',
  vibe: '<path d="M3 12h3l2-6 4 12 3-9 2 3h4"/>',
  wind: '<path d="M3 9h11a3 3 0 1 0-3-3M3 14h15a3 3 0 1 1-3 3M3 19h7"/>',
  gps: '<circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>',
  takeoff: '<path d="M12 20V6M6 12l6-6 6 6M5 22h14"/>',
  hold: '<path d="M9 5v14M15 5v14"/>',
  rtl: '<path d="M4 11l8-7 8 7M6 10v9h12v-9M10 19v-5h4v5"/>',
  land: '<path d="M12 3v13M6 10l6 6 6-6M5 21h14"/>',
  goto: '<path d="M12 21s7-6.2 7-11.5A7 7 0 0 0 5 9.5C5 14.800 12 21 12 21z"/><circle cx="12" cy="9.500" r="2.500"/>',
  start: '<path d="M7 4l12 8-12 8z"/>',
  plan: '<path d="M5 18l4-10 5 7 5-11"/><circle cx="5" cy="18" r="1.500"/><circle cx="19" cy="4" r="1.500"/>',
  disarm: '<path d="M12 3v8M6.300 7.200a8 8 0 1 0 11.400 0"/>',
  detail: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M14 4v16"/>',
  follow: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  check: '<path d="M12 3l8 3v6c0 4.500-3.200 7.800-8 9-4.800-1.200-8-4.500-8-9V6z"/><path d="M8.500 12l2.500 2.500 4.500-5"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.900 4.900l2.100 2.100M17 17l2.100 2.100M4.900 19.100L7 17M17 7l2.100-2.100"/>',
  kill: '<path d="M7.900 3h8.200L21 7.900v8.200L16.100 21H7.900L3 16.100V7.900z"/><path d="M9 9l6 6M15 9l-6 6"/>',
  pop: '<rect x="3" y="5" width="13" height="10" rx="2"/><path d="M19 9v10H8"/>',
  twin: '<path d="M12 3l8 4.500v9L12 21l-8-4.500v-9z"/><path d="M4 7.500l8 4.500 8-4.500M12 12v9"/>',
  search: '<circle cx="11" cy="11" r="6.500"/><path d="M16 16l5 5"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/>',
  undo: '<path d="M9 7L4 12l5 5M4 12h10a5 5 0 0 1 0 10h-2"/>',
  all: '<circle cx="7" cy="8" r="2.500"/><circle cx="17" cy="8" r="2.500"/><circle cx="12" cy="16" r="2.500"/>',
};

const RECON: Record<ReconKind | 'path' | 'delivery', string> = {
  delivery: '<path d="M4 9l8-4 8 4v8l-8 4-8-4z"/><path d="M4 9l8 4 8-4M12 13v8"/>',
  path: '<path d="M5 18l4-9 6 5 4-9"/><circle cx="5" cy="18" r="1.600"/><circle cx="9" cy="9" r="1.600"/><circle cx="15" cy="14" r="1.600"/><circle cx="19" cy="5" r="1.600"/>',
  grid: '<path d="M4 5h16M20 5v5H4v5h16v5H4"/>',
  orbit: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="1.500"/>',
  perimeter: '<rect x="4" y="6" width="16" height="12" rx="1"/><path d="M9 6l3-2 M9 6l3 2"/>',
  spiral: '<path d="M12 12h2v3H9V9h8v9H6V6h14"/>',
};

const draw = (path: string, size: number): string => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
export const svg = (name: string, size = 20): string => draw(ICON[name], size);
export const reconSvg = (kind: ReconKind | 'path' | 'delivery', size = 20): string => draw(RECON[kind], size);
