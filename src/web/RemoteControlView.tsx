import { useScreenWakeLock } from './useScreenWakeLock';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Copy, FileText, Gamepad2, Link2, SlidersHorizontal, Minus, MonitorUp, Pause, Play, Plus, QrCode as QrIcon, RotateCcw, X } from 'lucide-react';
import { dispatchBrowserCommand, getBrowserState, subscribeBrowserState } from '../desktop/browserSession';
import { DEFAULT_TYPOGRAPHY, anchorAt } from '../core/session';
import { navigateBrowserMode } from './navigation';
import type { LayoutReport, MirrorMode, SessionCommand, SessionState } from '../types/session';
import { speedStep } from '../core/controllerKeys';
import { ControllerKeys, useControllerKeys } from '../components/ControllerKeys';
import { RemoteProgramPreview } from './RemoteProgramPreview';
import { QrCode } from './remote/QrCode';
import { QrScanner } from './remote/QrScanner';
import { copyText } from './remote/clipboard';
import { MAX_PAIRING_INPUT, RemotePeer, buildDisplayPairingUrl, type RemotePeerSnapshot } from './remote/remotePeer';
import { enableAutoReply, hasAutoReply, relayPairing } from './remote/pairingRelay';
import { normalizeRemoteFont, REMOTE_FONT_OPTIONS } from './remote/previewParity';

const panels = [
  { key: "playback", label: "遥控", icon: Gamepad2 },
  { key: "connection", label: "连接", icon: Link2 },
  { key: "script", label: "稿件", icon: FileText },
  { key: "settings", label: "排版", icon: SlidersHorizontal },
] as const;

function useBrowserSession() {
  const [state, setState] = useState<SessionState>(getBrowserState());
  useEffect(() => {
    // Only the preview needs every playback frame. Keep manual commands immediate.
    let lastUpdate = 0;
    return subscribeBrowserState((next, tick) => {
      const now = performance.now();
      if (tick && next.isPlaying && now - lastUpdate < 80) return;
      lastUpdate = now;
      setState(next);
    });
  }, []);
  const command = useCallback((next: SessionCommand) => dispatchBrowserCommand(next), []);
  return { state, command };
}

function statusLabel(snapshot: RemotePeerSnapshot): string {
  if (snapshot.status === 'connected') return snapshot.latencyMs === null ? '显示设备已连接' : `显示设备已连接 · 连接往返 ${snapshot.latencyMs} ms`;
  if (snapshot.status === 'preparing') return '正在生成配对信息…';
  if (snapshot.status === 'waiting') return '等待显示设备返回连接响应';
  if (snapshot.status === 'connecting') return '正在建立 P2P 连接…';
  if (snapshot.status === 'error') return snapshot.error ?? '连接失败';
  if (snapshot.status === 'disconnected') return '显示设备已断开';
  return '尚未连接显示设备';
}

const MIRROR_OPTIONS: Array<{ mode: MirrorMode; label: string }> = [
  { mode: 'none', label: '正常' },
  { mode: 'horizontal', label: '水平' },
  { mode: 'vertical', label: '垂直' },
  { mode: 'both', label: '双轴' },
];

function returnToSingleDeviceMode() {
  navigateBrowserMode();
}

export function RemoteControlView() {
  useScreenWakeLock();
  const { state, command } = useBrowserSession();
  const peerRef = useRef<RemotePeer | null>(null);
  if (!peerRef.current) peerRef.current = new RemotePeer('control');
  const peer = peerRef.current;

  const [peerState, setPeerState] = useState<RemotePeerSnapshot>(peer.current());
  const [pairingUrl, setPairingUrl] = useState('');
  const [answer, setAnswer] = useState('');
  const [scannerOpen, setScannerOpen] = useState(false);
  const acceptingRef = useRef(false);
  const [fallback, setFallback] = useState(false);
  const autoReply = hasAutoReply(pairingUrl) && !fallback;
  const [pairingQrOpen, setPairingQrOpen] = useState(false);
  const [draft, setDraft] = useState(state.document.rawText);
  const [error, setError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [panel, setPanel] = useState<'playback' | 'connection' | 'script' | 'settings'>('connection');
  const [editing, setEditing] = useState(false);
  const maxScroll = Math.max(1, (state.layout?.documentHeight ?? 1) - state.typography.fontSize * state.typography.lineHeight);

  useEffect(() => peer.subscribe(setPeerState), [peer]);
  useEffect(() => () => peer.close(), [peer]);
  useEffect(() => setDraft(state.document.rawText), [state.document.revision]);
  // Remote devices must use one of the hosted CJK faces rather than their
  // platform-specific system-ui fonts. Desktop and Android paths are unchanged.
  useEffect(() => {
    const sharedFont = normalizeRemoteFont(state.typography.fontFamily);
    if (state.typography.fontFamily !== sharedFont) {
      command({ type: 'setTypography', patch: { fontFamily: sharedFont } });
    }
  }, [command, state.typography.fontFamily]);
  useEffect(() => {
    if (peerState.status === 'connected') {
      setPairingQrOpen(false);
      setPairingUrl('');
      setAnswer('');
      setError(null);
      setPanel('playback');
    }
  }, [peerState.status]);

  const remoteConnected = peerState.status === 'connected';

  useControllerKeys(state, command);

  const pageNumber = useMemo(() => {
    const offsets = state.layout?.pageScrollOffsets ?? [];
    if (!offsets.length) return 1;
    let page = 1;
    offsets.forEach((offset, index) => {
      if (offset <= state.scrollOffsetPx + 1) page = index + 1;
    });
    return page;
  }, [state.layout, state.scrollOffsetPx]);

  const startPairing = async () => {
    setPairingUrl('');
    setError(null);
    setCopyStatus(null);
    setAnswer('');
    try {
      const offer = await peer.createOffer();
      setFallback(false);
      setPairingUrl(enableAutoReply(buildDisplayPairingUrl(offer)));
      setPairingQrOpen(true);
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    }
  };

  const applyAnswer = useCallback(async (value: string): Promise<boolean> => {
    const normalized = value.trim();
    if (!normalized || acceptingRef.current) return false;
    acceptingRef.current = true;
    setError(null);
    try {
      await peer.acceptAnswer(normalized);
      setScannerOpen(false);
      return true;
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
      return false;
    } finally {
      acceptingRef.current = false;
    }
  }, [peer]);

  useEffect(() => {
    // WebRTC can report connecting during ICE before we have an answer.
    // Only replacement/clearing of the offer (or fallback) ends this wait.
    if (!autoReply) return;
    const relay = relayPairing(pairingUrl);
    let active = true;
    void relay.result.then(async value => {
      if (!active) return;
      const accepted = await applyAnswer(value);
      if (active && !accepted) setFallback(true);
    }).catch(() => {
      if (active) setFallback(true);
    });
    return () => { active = false; relay.cancel(); };
  }, [autoReply, pairingUrl, applyAnswer]);

  const handleAnswerScan = useCallback((value: string) => {
    setAnswer(value);
    return applyAnswer(value);
  }, [applyAnswer]);

  const reportLocalPreviewLayout = useCallback((layout: LayoutReport) => {
    if (remoteConnected) return;
    command({ type: 'reportLayout', layout });
  }, [command, remoteConnected]);

  const copyPairingUrl = async () => {
    const copied = await copyText(pairingUrl);
    setCopyStatus(copied ? '配对链接已复制' : '复制失败，请长按二维码或使用手动配对');
  };

  const resetTypography = () => {
    command({ type: 'setTypography', patch: { ...DEFAULT_TYPOGRAPHY } });
  };

  return (
    <main className={`remote-control-app mode-${panel}${editing ? ' is-editing' : ''}`}>
      <div className="remote-control-fixed">
        <header className="remote-control-header">
          <div>
            <span className={remoteConnected ? 'remote-dot connected' : 'remote-dot'} />
            <div>
              <strong>双机遥控台</strong>
              <small>{statusLabel(peerState)}</small>
            </div>
          </div>
          <div className="remote-header-actions">
            <span className="remote-page">{pageNumber} / {Math.max(1, state.layout?.pageCount ?? 1)}</span>
            <button onClick={returnToSingleDeviceMode}>切换模式</button>
          </div>
        </header>

        <RemoteProgramPreview onLayout={reportLocalPreviewLayout} command={command} outputConnected={remoteConnected} />
        <div className="remote-position"><span>稿件进度</span><input aria-label="稿件进度" type="range" min="0" max={maxScroll} value={Math.min(maxScroll, state.scrollOffsetPx)} onChange={(event) => command({ type: "setPlaying", playing: false, scrollOffsetPx: event.currentTarget.valueAsNumber })} /><output>{Math.round(Math.min(1, state.scrollOffsetPx / maxScroll) * 100)}%</output></div>

        <section className="remote-transport" aria-label="远程播放控制">
          <button aria-label="上一页" onClick={() => command({ type: 'navigatePage', direction: -1 })}><ChevronLeft /></button>
          <button className="remote-play" aria-label="播放或暂停" onClick={() => command({ type: 'togglePlay' })}>
            {state.isPlaying ? <Pause /> : <Play fill="currentColor" />}<span>{state.isPlaying ? '暂停' : '播放'}</span>
          </button>
          <button aria-label="下一页" onClick={() => command({ type: 'navigatePage', direction: 1 })}><ChevronRight /></button>
        </section>
        <section className="remote-speed" aria-label="滚动速度控制"><span>滚速</span><div><button aria-label="降低速度" onClick={() => command({ type: 'adjustSpeed', delta: -speedStep(state.typography) })}><Minus /></button><label><input aria-label="滚动速度" type="number" inputMode="numeric" min="1" max="2000" value={state.scrollSpeedPxPerSecond} onChange={(event) => { if (event.target.value) command({ type: 'setSpeed', speed: Number(event.target.value) }); }} /><small>px/s</small></label><button aria-label="提高速度" onClick={() => command({ type: 'adjustSpeed', delta: speedStep(state.typography) })}><Plus /></button></div></section>
        <div className="remote-quick-actions"><button onClick={() => command({ type: 'navigateParagraph', direction: -1 })}>上一段</button><button onClick={() => { command({ type: 'setPlaying', playing: false }); command({ type: 'seek', anchor: anchorAt(state.document, 0) }); }}>回到开头</button><button onClick={() => command({ type: 'navigateParagraph', direction: 1 })}>下一段</button></div>
      </div>

      <div key={panel} className={`remote-control-scroll remote-tab-${panel}`}>
        <details className="remote-panel" data-panel="connection" open>
          <summary><MonitorUp />远程显示</summary>
          <div className="remote-panel-body remote-pairing-panel">
            {!pairingUrl && !remoteConnected && (
              <button className="remote-primary" onClick={() => void startPairing()}><QrIcon />创建配对二维码</button>
            )}

            {pairingUrl && !remoteConnected && <>
              <p>{autoReply ? '显示端扫码后自动连接。若未连上，可手动扫描返回码。' : '显示端扫码后，用本机扫描返回码。'}</p>
              <div className="remote-pair-actions">
                <button className="remote-primary" onClick={() => setPairingQrOpen(true)}><QrIcon />显示配对二维码</button>
                <button onClick={() => setScannerOpen(true)}><QrIcon />扫描显示端返回码</button>
                <button onClick={() => void copyPairingUrl()}><Copy />复制配对链接</button>
                <button onClick={() => void startPairing()}><RotateCcw />重新生成</button>
              </div>
              {copyStatus && <p className={copyStatus.includes('失败') ? 'remote-error' : 'remote-copy-status'}>{copyStatus}</p>}
              <label className="remote-answer-field">
                <span>无法扫码时粘贴显示端返回信息</span>
                <textarea maxLength={MAX_PAIRING_INPUT} value={answer} onChange={(event) => setAnswer(event.target.value)} placeholder="teleprompter-pair-v1:…" />
              </label>
              <button disabled={!answer.trim()} onClick={() => void applyAnswer(answer)}>应用返回信息</button>
            </>}

            {remoteConnected && (
              <p className="remote-connected-note">连接完成。播放、翻页、速度、稿件与排版修改会直接同步到显示设备。</p>
            )}
            {(error || peerState.error) && <p className="remote-error">{error || peerState.error}</p>}
          </div>
        </details>

        <details className="remote-panel" data-panel="script" open>
          <summary>稿件编辑</summary>
          <div className="remote-panel-body">
            <textarea
              aria-label="遥控提词稿"
              className="remote-script-editor"
              value={draft}
              onFocus={() => setEditing(true)}
              onBlur={() => setEditing(false)}
              onChange={(event) => {
                const text = event.target.value;
                setDraft(text);
                if (text !== state.document.rawText) command({ type: 'setDocument', name: state.document.name, text });
              }}
            />
            <small>稿件修改会实时更新预览及已连接的显示设备。</small>
          </div>
        </details>

        <details className="remote-panel" data-panel="settings" open>
          <summary>显示排版</summary>
          <div className="remote-panel-body remote-settings">
            <label>字体
              <select
                value={normalizeRemoteFont(state.typography.fontFamily)}
                onChange={(event) => command({ type: 'setTypography', patch: { fontFamily: event.target.value } })}
                aria-label="远程显示字体"
              >
                {REMOTE_FONT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </label>
            <label>字号 <output>{state.typography.fontSize}px</output><input type="range" min="16" max="240" value={state.typography.fontSize} onChange={(event) => command({ type: 'setTypography', patch: { fontSize: Number(event.target.value) } })} /></label>
            <label>字重 <output>{state.typography.fontWeight}</output><input type="range" min="100" max="900" step="100" value={state.typography.fontWeight} onChange={(event) => command({ type: 'setTypography', patch: { fontWeight: Number(event.target.value) } })} /></label>
            <label>行距 <output>{state.typography.lineHeight.toFixed(2)}</output><input type="range" min="0.7" max="3" step="0.05" value={state.typography.lineHeight} onChange={(event) => command({ type: 'setTypography', patch: { lineHeight: Number(event.target.value) } })} /></label>
            <label>段落间距 <output>{state.typography.paragraphSpacing.toFixed(2)}</output><input type="range" min="0" max="3" step="0.05" value={state.typography.paragraphSpacing} onChange={(event) => command({ type: 'setTypography', patch: { paragraphSpacing: Number(event.target.value) } })} /></label>
            <label>左右间距 <output>{state.typography.sidePadding}px</output><input type="range" min="0" max="400" step="4" value={Math.min(400, state.typography.sidePadding)} onChange={(event) => command({ type: 'setTypography', patch: { sidePadding: Number(event.target.value) } })} /></label>
            <label>焦点位置 <output>{state.typography.focusPosition}%</output><input type="range" min="10" max="80" value={state.typography.focusPosition} onChange={(event) => command({ type: 'setTypography', patch: { focusPosition: Number(event.target.value) } })} /></label>
            <label>提词屏常显焦点线<input type="checkbox" checked={Boolean(state.typography.showReadingGuide)} onChange={(event) => command({ type: 'setTypography', patch: { showReadingGuide: event.target.checked } })} /></label>
            <div className="remote-mirror-setting">
              <span>镜像模式</span>
              <div className="remote-mirror-options">
                {MIRROR_OPTIONS.map(({ mode, label }) => (
                  <button
                    key={mode}
                    className={state.mirrorMode === mode ? 'active' : ''}
                    aria-pressed={state.mirrorMode === mode}
                    onClick={() => command({ type: 'setMirror', mode })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="remote-setting-actions">
              <button onClick={resetTypography}><RotateCcw />恢复默认排版</button>
            </div>
            <ControllerKeys />
          </div>
        </details>
      </div>

      <nav className="remote-panel-tabs" aria-label="遥控面板">
        {panels.map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            aria-pressed={panel === key}
            onClick={() => setPanel(key)}
          >
            <Icon size={21} aria-hidden="true" />
            {label}
          </button>
        ))}
      </nav>

      {pairingQrOpen && pairingUrl && !remoteConnected && (
        <div
          className="remote-pairing-qr-backdrop"
          role="presentation"
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) setPairingQrOpen(false);
          }}
        >
          <section className="remote-pairing-qr-dialog" role="dialog" aria-modal="true" aria-labelledby="remote-pairing-qr-title">
            <header>
              <div>
                <span className="eyebrow">PAIRING</span>
                <h2 id="remote-pairing-qr-title">显示设备扫码配对</h2>
              </div>
              <button className="remote-pairing-qr-close" title="关闭二维码" aria-label="关闭二维码" onClick={() => setPairingQrOpen(false)}>
                <X />
              </button>
            </header>

            <p>{autoReply ? '请在 90 秒内用显示设备扫码，返回信息会加密自动发送。' : '用显示设备扫码，再用本机扫描显示设备的返回码。'}</p>

            <div className="remote-pairing-qr-code">
              <QrCode value={pairingUrl} label="显示设备配对二维码" size={340} />
            </div>

            <div className="remote-pairing-qr-actions">
              <button onClick={() => { setPairingQrOpen(false); setScannerOpen(true); }}><QrIcon />扫描返回码</button>
              <button onClick={() => void copyPairingUrl()}><Copy />复制配对链接</button>
              <button onClick={() => void startPairing()}><RotateCcw />重新生成</button>
            </div>
            {copyStatus && <p className={copyStatus.includes('失败') ? 'remote-error' : 'remote-copy-status'}>{copyStatus}</p>}
          </section>
        </div>
      )}

      {scannerOpen && (
        <QrScanner
          title="扫描显示端返回码"
          hint="对准显示设备上的返回二维码"
          onScan={handleAnswerScan}
          onClose={() => setScannerOpen(false)}
        />
      )}
    </main>
  );
}
