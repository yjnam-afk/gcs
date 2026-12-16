/**
 * 명령 창(CommandPanel)의 단추를 다른 곳(도크·드론 메뉴·명령 입력창)에서 대신 누를 때 쓰는 이름.
 * 동작과 확인·점검은 명령 창 한 곳에만 둔다. 단추의 글자는 상황에 따라 바뀌므로 글자로 찾지 않는다.
 */
export type CommandKey = 'takeoff' | 'hold' | 'rtl' | 'land' | 'start' | 'goto' | 'plan' | 'disarm';

const found = new Map<CommandKey, HTMLButtonElement>();

export function commandButton(key: CommandKey): HTMLButtonElement | null {
  let b = found.get(key) ?? null;
  if (!b?.isConnected) {
    b = document.querySelector<HTMLButtonElement>(`.command-panel [data-cmd="${key}"]`);
    if (b) found.set(key, b);
  }
  return b;
}

/** 누를 수 있으면 누르고 true */
export function pressCommand(key: CommandKey): boolean {
  const b = commandButton(key);
  if (!b || b.disabled) return false;
  b.click();
  return true;
}
