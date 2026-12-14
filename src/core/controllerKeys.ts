import type { SessionCommand, SessionState } from '../types/session';
import { anchorAt } from './session';

export const actions = {
  toggle: '播放 / 暂停',
  previous: '上一页', next: '下一页',
  previousParagraph: '上一段', nextParagraph: '下一段',
  faster: '加速', slower: '减速',
  up: '上滚 / 播放时加速', down: '下滚 / 播放时减速',
  start: '回到开头',
};
export type Action = keyof typeof actions;
export type Bindings = Readonly<Record<string, Action>>;
export const defaults: Bindings = {
  Space: 'toggle', Enter: 'toggle', ArrowLeft: 'previous', PageUp: 'previous',
  ArrowRight: 'next', PageDown: 'next', 'Shift+ArrowLeft': 'previousParagraph',
  'Shift+PageUp': 'previousParagraph', 'Shift+ArrowRight': 'nextParagraph',
  'Shift+PageDown': 'nextParagraph', ArrowUp: 'up', ArrowDown: 'down',
  BracketLeft: 'slower', Minus: 'slower', BracketRight: 'faster', Equal: 'faster',
  'Shift+Equal': 'faster', Home: 'start',
};

const aliases = new Map(Object.entries({
  ' ': 'Space', Spacebar: 'Space', Left: 'ArrowLeft', Right: 'ArrowRight', Up: 'ArrowUp', Down: 'ArrowDown',
  '[': 'BracketLeft', '【': 'BracketLeft', ']': 'BracketRight', '】': 'BracketRight',
  '-': 'Minus', '=': 'Equal', '+': 'Equal',
}));
const legacy: Record<number, string> = { 13: 'Enter', 32: 'Space', 33: 'PageUp', 34: 'PageDown', 36: 'Home', 37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown' };
const reserved = /^(?:(?:Shift\+)?(?:Alt|Control|Shift|Meta|OS|Fn|Hyper|Super|CapsLock|NumLock|ScrollLock|ContextMenu|Tab|Escape|Delete|Backspace|Dead|Process|Unidentified|Power|PrintScreen|Pause|KeyF|F[1-9]|F1[0-2])(?:Left|Right)?|(?:Shift\+)?Browser.*)$/;
function valid(key: string) {
  return /^(Shift\+)?[A-Za-z][A-Za-z0-9]{0,47}$/.test(key) && !reserved.test(key);
}

export function shortcutKey(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229 || e.metaKey || e.ctrlKey || e.altKey || e.key === 'Dead') return null;
  let code = e.code;
  if (!code || code === 'Unidentified') {
    code = aliases.get(e.key) ?? (/^[a-z]$/i.test(e.key) ? 'Key' + e.key.toUpperCase()
      : /^\d$/.test(e.key) ? 'Digit' + e.key : e.key && e.key !== 'Unidentified' ? e.key : legacy[e.keyCode]);
  }
  if (!code) return null;
  const key = (e.shiftKey ? 'Shift+' : '') + code;
  return valid(key) ? key : null;
}

export function parseBindings(raw: string | null): Bindings {
  if (!raw) return defaults;
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return defaults;
    const entries = Object.entries(data);
    if (entries.length && entries.length <= Object.keys(defaults).length && entries.every(([key, action]) =>
      valid(key) && typeof action === 'string' && Object.hasOwn(actions, action))) return data;
  } catch { /* Ignore invalid preferences. */ }
  return defaults;
}

export function rebind(bindings: Bindings, action: Action, key: string): Bindings {
  if (!valid(key) || bindings[key] === action) return bindings;
  const next = Object.fromEntries(Object.entries(bindings).filter(([, value]) => value !== action));
  return { ...next, [key]: action };
}

// Approximately one quarter of a rendered line per second; remote deltas cap at 100.
export function speedStep({ fontSize, lineHeight }: Pick<SessionState['typography'], 'fontSize' | 'lineHeight'>) {
  return Math.min(100, Math.max(20, 5 * Math.round(fontSize * lineHeight / 20)));
}

export function controllerCommand(action: Action, state: Pick<SessionState, 'isPlaying' | 'document' | 'typography'>): SessionCommand {
  const step = speedStep(state.typography);
  switch (action) {
    case 'toggle': return { type: 'togglePlay' };
    case 'previous': case 'next': return { type: 'navigatePage', direction: action === 'next' ? 1 : -1 };
    case 'previousParagraph': case 'nextParagraph': return { type: 'navigateParagraph', direction: action === 'nextParagraph' ? 1 : -1 };
    case 'faster': case 'slower': return { type: 'adjustSpeed', delta: action === 'faster' ? step : -step };
    case 'up': case 'down': return state.isPlaying
      ? { type: 'adjustSpeed', delta: action === 'up' ? step : -step }
      : { type: 'scrollStep', deltaPx: action === 'up' ? -60 : 60 };
    case 'start': return { type: 'seek', anchor: anchorAt(state.document, 0) };
  }
}
