import { expect, it } from 'vitest';
import { controllerCommand, defaults, parseBindings, rebind, shortcutKey, speedStep } from '../src/core/controllerKeys';
import { initialSessionState, sessionReducer } from '../src/core/session';

function key(code: string, props: Partial<KeyboardEvent> = {}) {
  return shortcutKey({ code, ...props } as KeyboardEvent);
}

it('normalizes remotes that expose only key/keyCode while reserving browser and IME events', () => {
  expect(key('', { key: 'PageDown' })).toBe('PageDown');
  expect(key('', { keyCode: 32 })).toBe('Space');
  expect(key('Unidentified', { key: 'p' })).toBe('KeyP');
  expect(key('MediaTrackNext')).toBe('MediaTrackNext');
  expect(key('ArrowLeft', { shiftKey: true })).toBe('Shift+ArrowLeft');
  for (const code of ['Escape', 'Tab', 'KeyF', 'F5', 'AltLeft', 'BrowserBack', 'ShiftLeft']) expect(key(code)).toBeNull();
  for (const props of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { isComposing: true }, { keyCode: 229 }]) {
    expect(key('KeyP', props)).toBeNull();
  }
});

it('moves one conflicting key only after replacement, retains other functions and round-trips', () => {
  const next = rebind(defaults, 'next', 'ArrowLeft');
  expect(next.ArrowLeft).toBe('next');
  expect(next.PageUp).toBe('previous');
  expect(next.ArrowRight).toBeUndefined();
  expect(defaults.ArrowLeft).toBe('previous');
  expect(parseBindings(JSON.stringify(next))).toEqual(next);
  for (const raw of ['{}', '{', '{"Tab":"toggle"}', '{"KeyM":"oops"}', '{"KeyM":"__proto__"}']) {
    expect(parseBindings(raw)).toBe(defaults);
  }
});

it('scales increments with line height rather than current speed while preserving paused nudge and clamping', () => {
  expect([30, 100, 200, 240].map(fontSize => speedStep({ fontSize, lineHeight: 2 }))).toEqual([20, 50, 100, 100]);
  const state = { ...initialSessionState(), scrollSpeedPxPerSecond: 500 };
  expect(controllerCommand('up', state)).toEqual({ type: 'scrollStep', deltaPx: -60 });
  expect(controllerCommand('up', { ...state, isPlaying: true })).toEqual({ type: 'adjustSpeed', delta: 20 });
  expect(sessionReducer({ ...state, scrollSpeedPxPerSecond: 1990 }, controllerCommand('faster', state)).scrollSpeedPxPerSecond).toBe(2000);
});

it('slides only page turns, not subsequent corrections, dragging or continuous playback', () => {
  const state = sessionReducer(initialSessionState(), { type: 'navigatePage', direction: 1 });
  expect(state.pageTransition).toBe(true);
  expect(sessionReducer(state, { type: 'setPlaying', playing: false, scrollOffsetPx: state.scrollOffsetPx }).pageTransition).toBe(true);
  expect(sessionReducer(state, { type: 'setPlaying', playing: false, scrollOffsetPx: state.scrollOffsetPx + 5 }).pageTransition).toBe(false);
  expect(sessionReducer(state, { type: 'scrollStep', deltaPx: 9 }).pageTransition).toBe(false);
  expect(sessionReducer(state, { type: 'togglePlay' }).pageTransition).toBe(false);
});
