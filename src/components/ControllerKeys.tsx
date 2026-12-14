import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { actions, controllerCommand, defaults, parseBindings, rebind, shortcutKey, type Action, type Bindings } from '../core/controllerKeys';
import type { SessionCommand, SessionState } from '../types/session';

const storageKey = 'teleprompter.controller.v1';
let current: Bindings;
function snapshot() {
  if (!current) {
    try { current = parseBindings(localStorage.getItem(storageKey)); }
    catch { current = defaults; }
  }
  return current;
}
function subscribe(update: () => void) {
  function onStorage(e: StorageEvent) {
    if (e.key === storageKey || e.key === null) {
      current = parseBindings(e.newValue);
      update();
    }
  }
  window.addEventListener('storage', onStorage);
  window.addEventListener(storageKey, update);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(storageKey, update);
  };
}

export function useControllerKeys(state: SessionState, command: (next: SessionCommand) => void,
  display?: { fullscreen: () => void; reveal: () => void }) {
  const { isPlaying, document: script, typography } = state;
  const fullscreen = display?.fullscreen;
  const reveal = display?.reveal;
  const bindings = useSyncExternalStore(subscribe, snapshot);
  useEffect(() => {
    const keydown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.metaKey || e.ctrlKey || e.altKey) return;
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
      const target = e.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [role="textbox"]'))) return;
      if (target instanceof Element && target.closest('button, a, summary, [role="button"]') &&
          (e.key === 'Enter' || e.key === ' ')) return;
      const key = shortcutKey(e);
      const action = key && Object.hasOwn(bindings, key) ? bindings[key] : null;
      let execute: (() => void) | undefined;
      if (action) execute = () => command(controllerCommand(action, { isPlaying, document: script, typography }));
      else if (fullscreen && e.key.toLowerCase() === 'f') execute = fullscreen;
      else if (fullscreen && e.key === 'Escape') {
        if (document.fullscreenElement) execute = () => void document.exitFullscreen().catch(() => {});
        else if (isPlaying) execute = () => command({ type: 'setPlaying', playing: false });
      }
      if (!execute) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat && action !== 'up' && action !== 'down' && action !== 'faster' && action !== 'slower') return;
      execute();
      reveal?.();
    };
    window.addEventListener('keydown', keydown, true);
    return () => window.removeEventListener('keydown', keydown, true);
  }, [bindings, command, fullscreen, isPlaying, reveal, script, typography]);
}

function label(key: string) {
  return key.replace(/\bKey(?=[A-Z]$)|\bDigit(?=\d$)/, '').replace('ArrowLeft', '←').replace('ArrowRight', '→')
    .replace('ArrowUp', '↑').replace('ArrowDown', '↓').replace('BracketLeft', '[').replace('BracketRight', ']')
    .replace('Minus', '-').replace('Equal', '=');
}

export function ControllerKeys() {
  const bindings = useSyncExternalStore(subscribe, snapshot);
  const dialog = useRef<HTMLDialogElement>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [key, setKey] = useState('');
  const [warning, setWarning] = useState('');
  const [temporary, setTemporary] = useState(false);
  useEffect(() => {
    if (action && !dialog.current?.open) dialog.current?.showModal();
  }, [action]);
  function save(next: Bindings) {
    current = next;
    try { localStorage.setItem(storageKey, JSON.stringify(next)); setTemporary(false); }
    catch { setTemporary(true); }
    window.dispatchEvent(new Event(storageKey));
    dialog.current?.close();
  }
  return <section className="controller-keys" aria-label="控制器按键">
    <strong>控制器按键</strong>
    <p>点选功能，再按控制器上的键。新按键替换该功能的原快捷键，仅保存在此浏览器。</p>
    {(Object.keys(actions) as Action[]).map((id) =>
      <button type="button" key={id} onClick={() => {
        setAction(id); setKey(''); setWarning('');
      }}>
        <span>{actions[id]}</span>
        <span>{Object.keys(bindings).filter(k => bindings[k] === id).map(label).join(' / ') || '未绑定'}</span>
      </button>)}
    <button type="button" onClick={() => save(defaults)}>恢复默认按键</button>
    {temporary && <p role="status">浏览器不允许保存，按键仅本次有效。</p>}
    <dialog ref={dialog} onClose={() => setAction(null)} aria-label="录制控制器按键" onKeyDown={(e) => {
      if (e.key === 'Escape' || e.key === 'Tab' || e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) return;
      if (key && (e.key === 'Enter' || e.key === ' ') && !e.repeat) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat || e.key === 'Shift') return;
      const value = shortcutKey(e.nativeEvent);
      setKey(value ?? '');
      setWarning(value ? '' : '此键不可用，请换一个键');
    }}>
      {action && <>
        <strong>{actions[action]}</strong>
        <p aria-live="polite">{warning || (key ? '已识别：' + label(key) : '请按控制器上的键，Esc 取消')}</p>
        {key && bindings[key] && bindings[key] !== action && <p>该键已用于「{actions[bindings[key]]}」，确认后将从原功能移除。</p>}
        <button type="button" disabled={!key} onClick={() => save(rebind(bindings, action, key))}>确认绑定</button>
        <button type="button" onClick={() => dialog.current?.close()}>取消</button>
      </>}
    </dialog>
  </section>;
}
