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

/** 패널은 자기가 어느 창·어느 자리에 놓이는지 모른다. 놓는 일은 LayoutManager 가 한다 */
export interface Panel {
  el: HTMLElement;
  /** 작은 자리(PIP)에 들어가면 true */
  setCompact?(compact: boolean): void;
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
