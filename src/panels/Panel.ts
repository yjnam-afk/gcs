import type { Session } from '../app/session';
import type { Store } from '../core/store';

export interface PanelContext {
  store: Store;
  session: Session;
  /** 패널끼리 주고받는 화면 내 신호 (지도에서 고른 지점, 기록 창 열기 등) */
  bus: EventTarget;
  layoutName: string;
  windowId: number;
}

/** 지도 카메라 자세 (지도 ↔ 디지털 트윈이 같은 자리를 보게 맞출 때 주고받는다). 방위는 북쪽 기준 시계 방향, 피치는 아래가 음수 */
export interface MapPose {
  lonDeg: number;
  latDeg: number;
  heightM: number;
  headingDeg: number;
  pitchDeg: number;
  /** 세로 화각 (도). 모르면 0 */
  fovYDeg: number;
}

/** 패널은 자기가 어느 창·어느 자리에 놓이는지 모른다. 놓는 일은 LayoutManager 가 한다 */
export interface Panel {
  el: HTMLElement;
  /** 작은 자리(PIP)에 들어가면 true */
  setCompact?(compact: boolean): void;
}

/** 군집 임무에서 기체마다 맡은 몫을 구분하는 색 (지도·임무 창·디지털 트윈이 같은 색을 쓴다) */
export const FLEET_COLORS = ['#ffb347', '#7ee787', '#c58bff', '#ff7eb6', '#5ce1e6', '#ffe066', '#ff9b71', '#9db4ff', '#b7f171', '#f5a3ff'];

/** 그 기체의 군집 색. 기체 번호 순서로 정해, 작성 중일 때와 올린 뒤에도 같은 기체는 같은 색이다 */
export function fleetColor(vehicles: Record<number, unknown>, sysId: number): string {
  const index = Math.max(0, Object.keys(vehicles).map(Number).sort((a, b) => a - b).indexOf(sysId));
  return FLEET_COLORS[index % FLEET_COLORS.length];
}

export type PanelFactory = (ctx: PanelContext, variant?: string) => Panel;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text = '',
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

/** 바뀐 경우에만 다시 쓴다 (초당 여러 번 부르는 갱신에서 DOM 을 건드리지 않기 위해) */
export function setText(el: HTMLElement, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}

export function setHtml(el: HTMLElement, html: string): void {
  const cache = el as HTMLElement & { __html?: string };
  if (cache.__html !== html) {
    cache.__html = html;
    el.innerHTML = html;
  }
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

/** 글을 쓰는 칸에 초점이 있는가 (단축키를 먹지 않게) */
export function isTyping(target: EventTarget | null): boolean {
  const t = target as HTMLElement | null;
  if (!t?.tagName) return false;
  if (t.tagName === 'INPUT') return !['checkbox', 'radio', 'button', 'range', 'file', 'color'].includes((t as HTMLInputElement).type);
  return t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable;
}

/**
 * 떠 있는 작은 창: 바깥 아무 데나 누르면 닫힌다.
 * 지도 엔진이 pointerdown 의 기본 동작을 막아 지도 위에서는 mousedown 이 생기지 않는다 → pointerdown 을 잡는 단계에서 본다
 */
export function closeOnPressOutside(inside: HTMLElement, isOpen: () => boolean, close: () => void): void {
  window.addEventListener('pointerdown', (e) => { if (isOpen() && !inside.contains(e.target as Node)) close(); }, true);
}

export function emit<T>(bus: EventTarget, type: string, detail?: T): void {
  bus.dispatchEvent(new CustomEvent(type, { detail }));
}

export function on<T>(bus: EventTarget, type: string, handler: (detail: T) => void): void {
  bus.addEventListener(type, (e) => handler((e as CustomEvent<T>).detail));
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function formatDistance(m: number): string {
  return m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`;
}
