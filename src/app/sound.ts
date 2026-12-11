/** 경고음. 브라우저는 사용자 조작 전에는 소리를 막으므로 첫 클릭·키 입력 때 풀어 둔다 */
let context: AudioContext | null = null;

function ensureContext(): AudioContext | null {
  try {
    context ??= new AudioContext();
    if (context.state === 'suspended') void context.resume();
    return context;
  } catch {
    return null;
  }
}

export function unlockSoundOnFirstGesture(): void {
  const unlock = (): void => {
    ensureContext();
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('keydown', unlock);
  };
  window.addEventListener('pointerdown', unlock);
  window.addEventListener('keydown', unlock);
}

function tone(frequency: number, startS: number, durationS: number): void {
  const ctx = ensureContext();
  if (!ctx || ctx.state !== 'running') return;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.frequency.value = frequency;
  osc.type = 'square';
  const t = ctx.currentTime + startS;
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(0.12, t + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + durationS);
  osc.connect(gain).connect(ctx.destination);
  osc.start(t);
  osc.stop(t + durationS + 0.02);
}

/** 경고: 한 번 */
export function playWarning(): void {
  tone(660, 0, 0.18);
}

/** 비상: 세 번 연속 (확인할 때까지 주기적으로 다시 호출됨) */
export function playEmergency(): void {
  tone(988, 0, 0.14);
  tone(988, 0.2, 0.14);
  tone(988, 0.4, 0.14);
}

/** 경고를 말로 읽어 준다. 브라우저에 음성 기능이 없으면 조용히 넘어간다 */
export function speak(text: string): void {
  try {
    const synth = window.speechSynthesis;
    if (!synth || typeof SpeechSynthesisUtterance === 'undefined') return;
    if (synth.speaking) synth.cancel(); // 밀린 안내보다 새 경고가 먼저
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'ko-KR';
    u.rate = 1.1;
    synth.speak(u);
  } catch {
    // 음성은 보조 수단이다
  }
}
