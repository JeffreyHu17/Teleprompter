import { gzipSync, gunzipSync } from 'fflate';
import type { ScriptAnchor, SessionCommand } from '../../types/session';
import {
  createBrowserSyncCommand,
  dispatchBrowserCommand,
  getBrowserState,
  followRemoteClock,
  receiveBrowserSyncMessage,
  registerBrowserSyncTransport,
  type BrowserSyncMessage,
} from '../../desktop/browserSession';
import { correctedPreviewOffset, remoteTypographyKey } from './previewParity';

export type RemotePeerRole = 'control' | 'display';
export type RemotePeerStatus = 'idle' | 'preparing' | 'waiting' | 'connecting' | 'connected' | 'disconnected' | 'error';

export interface RemotePeerSnapshot {
  status: RemotePeerStatus;
  latencyMs: number | null;
  error: string | null;
}

type PairingEnvelope = {
  version: 1;
  kind: 'offer' | 'answer';
  description: RTCSessionDescriptionInit;
};

type WireMessage =
  | (BrowserSyncMessage & { syncPlayback?: boolean })
  | { type: 'ping'; sentAt: number }
  | { type: 'pong'; sentAt: number }
  | { type: 'position'; documentRevision: number; typographyKey: string; playing: boolean; scrollOffsetPx: number; moveId?: string | null; ackId?: string | null };

const PAIRING_PREFIX = 'teleprompter-pair-v1:';
export const MAX_PAIRING_INPUT = 32768;
const MAX_PAIRING_BYTES = 65536;
const ICE_GATHERING_TIMEOUT_MS = 15_000;

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export async function encodePairingEnvelope(envelope: PairingEnvelope): Promise<string> {
  const raw = new TextEncoder().encode(JSON.stringify(envelope));
  return PAIRING_PREFIX + bytesToBase64Url(gzipSync(raw, { level: 6 }));
}

export async function decodePairingEnvelope(payload: string): Promise<PairingEnvelope> {
  if (payload.length > MAX_PAIRING_INPUT) throw new Error('配对信息过长');
  const normalized = payload.trim();
  if (!normalized.startsWith(PAIRING_PREFIX)) throw new Error('无法识别配对信息');
  const encoded = normalized.slice(PAIRING_PREFIX.length);
  let bytes: Uint8Array;
  try {
    const compressed = base64UrlToBytes(encoded);
    if (compressed.length < 18) throw new Error('gzip');
    const size = new DataView(compressed.buffer, compressed.byteOffset).getUint32(compressed.length - 4, true);
    if (!size || size > MAX_PAIRING_BYTES) throw new Error('size');
    // Never let the untrusted gzip trailer determine the allocation.
    bytes = gunzipSync(compressed, { out: new Uint8Array(MAX_PAIRING_BYTES + 1) });
    if (bytes.length !== size) throw new Error('size');
  } catch {
    throw new Error('配对信息损坏或不完整');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('配对信息损坏或不完整');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('配对信息损坏或不完整');
  }

  const envelope = parsed as Partial<PairingEnvelope>;
  if (envelope.version !== 1 || (envelope.kind !== 'offer' && envelope.kind !== 'answer') || !envelope.description) {
    throw new Error('配对信息版本不受支持');
  }
  const { type, sdp } = envelope.description;
  if (type !== envelope.kind || typeof sdp !== 'string' || !sdp.trim() || sdp.length > 60000) {
    throw new Error('配对描述无效');
  }
  return { version: 1, kind: envelope.kind, description: { type, sdp } };
}

export function buildDisplayPairingUrl(payload: string): string {
  const url = new URL(window.location.href);
  url.searchParams.delete('view');
  url.searchParams.set('mode', 'display');
  url.hash = `pair=${encodeURIComponent(payload)}`;
  return url.toString();
}

export function extractPairingPayload(value: string): string | null {
  if (value.length > MAX_PAIRING_INPUT) return null;
  const normalized = value.trim();
  if (!normalized) return null;
  if (normalized.startsWith(PAIRING_PREFIX)) return normalized;

  try {
    const url = new URL(normalized, window.location.href);
    const params = new URLSearchParams(url.hash.replace(/^#/, ''));
    return params.get('pair');
  } catch {
    const params = new URLSearchParams(normalized.replace(/^#/, ''));
    return params.get('pair');
  }
}

export function pairingPayloadFromLocation(): string | null {
  return extractPairingPayload(window.location.href);
}


function layoutInputsMatch(a: ReturnType<typeof getBrowserState>, b: ReturnType<typeof getBrowserState>): boolean {
  if (a.document.revision !== b.document.revision || a.document.rawText !== b.document.rawText) return false;
  const left = a.typography;
  const right = b.typography;
  return left.fontFamily === right.fontFamily
    && left.fontSize === right.fontSize
    && left.fontWeight === right.fontWeight
    && left.lineHeight === right.lineHeight
    && left.paragraphSpacing === right.paragraphSpacing
    && left.sidePadding === right.sidePadding
    && left.focusPosition === right.focusPosition
    && left.alignment === right.alignment;
}

function pairingCancelled(): DOMException {
  return new DOMException('配对已取消，请重新配对', 'AbortError');
}

function waitForIceGathering(peer: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(pairingCancelled());
  if (peer.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      peer.removeEventListener('icegatheringstatechange', onState);
      peer.removeEventListener('connectionstatechange', onConnectionState);
      signal.removeEventListener('abort', onAbort);
      clearTimeout(timeout);
    };
    const fail = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onState = () => {
      if (peer.iceGatheringState !== 'complete') return;
      cleanup();
      resolve();
    };
    const onConnectionState = () => {
      if (peer.connectionState === 'closed' || peer.connectionState === 'failed') {
        fail(new Error('P2P 连接失败，请重新配对'));
      }
    };
    const onAbort = () => fail(pairingCancelled());
    const timeout = setTimeout(() => fail(new Error('收集连接信息超时，请重新配对')), ICE_GATHERING_TIMEOUT_MS);
    peer.addEventListener('icegatheringstatechange', onState);
    peer.addEventListener('connectionstatechange', onConnectionState);
    signal.addEventListener('abort', onAbort, { once: true });
    onConnectionState();
  });
}

function validOffset(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 100_000_000;
}

function validAnchor(anchor: ScriptAnchor): boolean {
  return typeof anchor?.paragraphId === 'string' && anchor.paragraphId.length <= 256
    && [anchor.paragraphIndex, anchor.charOffset, anchor.globalOffset].every(
      value => Number.isInteger(value) && validOffset(value),
    );
}

function allowedDisplayCommand(command: SessionCommand): boolean {
  switch (command?.type) {
    case 'togglePlay':
    case 'setPlaying':
      return (command.type === 'togglePlay' || typeof command.playing === 'boolean')
        && (command.scrollOffsetPx === undefined || validOffset(command.scrollOffsetPx));
    case 'navigatePage':
    case 'navigateParagraph':
      return command.direction === 1 || command.direction === -1;
    case 'adjustSpeed':
      return Number.isFinite(command.delta) && Math.abs(command.delta) <= 100;
    case 'scrollStep':
      return Number.isFinite(command.deltaPx) && Math.abs(command.deltaPx) <= 100_000;
    case 'seek':
      return validAnchor(command.anchor);
    case 'setMirror':
      return ['none', 'horizontal', 'vertical', 'both'].includes(command.mode);
    case 'reportLayout': {
      const layout = command.layout;
      return layout?.documentRevision === getBrowserState().document.revision
        && Number.isSafeInteger(layout.revision)
        && [layout.viewportWidth, layout.viewportHeight, layout.textWidthPx].every(
          value => Number.isFinite(value) && value > 0 && value <= 65536,
        )
        && validOffset(layout.documentHeight)
        && Array.isArray(layout.pageAnchors) && layout.pageAnchors.length === layout.pageCount
        && layout.pageAnchors.every(validAnchor)
        && Array.isArray(layout.pageScrollOffsets) && layout.pageScrollOffsets.length === layout.pageCount
        && layout.pageScrollOffsets.every(validOffset)
        && Array.isArray(layout.paragraphScrollOffsets) && layout.paragraphScrollOffsets.every(validOffset)
        && (command.preserveFocusAnchor === undefined || validAnchor(command.preserveFocusAnchor));
    }
    default:
      return false;
  }
}

function affectsPlayback(command: SessionCommand): boolean {
  return ['togglePlay', 'setPlaying', 'scrollStep', 'seek', 'navigatePage', 'navigateParagraph',
    'rewindStep', 'setSpeed', 'adjustSpeed', 'setMode', 'setDocument', 'setTypography'].includes(command.type);
}

export class RemotePeer {
  private peer: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private detachTransport: (() => void) | null = null;
  private removePeerListeners: (() => void) | null = null;
  private removeChannelListeners: (() => void) | null = null;
  private connectionAbort: AbortController | null = null;
  private pairingAttempt = 0;
  private pingTimer: number | null = null;
  private listeners = new Set<(snapshot: RemotePeerSnapshot) => void>();
  private snapshot: RemotePeerSnapshot = { status: 'idle', latencyMs: null, error: null };

  constructor(private readonly role: RemotePeerRole) {}

  subscribe(listener: (snapshot: RemotePeerSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => this.listeners.delete(listener);
  }

  current(): RemotePeerSnapshot {
    return this.snapshot;
  }

  private update(patch: Partial<RemotePeerSnapshot>): void {
    const next = { ...this.snapshot, ...patch };
    if (next.status === this.snapshot.status && next.latencyMs === this.snapshot.latencyMs && next.error === this.snapshot.error) return;
    this.snapshot = next;
    this.listeners.forEach((listener) => listener(this.snapshot));
  }

  private createConnection(): { peer: RTCPeerConnection; signal: AbortSignal } {
    this.close();
    const peer = new RTCPeerConnection({ iceServers: [] });
    const controller = new AbortController();
    this.peer = peer;
    this.connectionAbort = controller;
    let disconnectTimer: number | undefined;
    const onConnectionState = () => {
      if (this.peer !== peer) return;
      window.clearTimeout(disconnectTimer);
      if (peer.connectionState === 'connected') {
        if (this.channel?.readyState === 'open') this.update({ status: 'connected', error: null });
      }
      else if (peer.connectionState === 'failed') this.update({ status: 'error', error: 'P2P 连接失败，请重新配对' });
      else if (peer.connectionState === 'disconnected') {
        // ICE can recover while the existing data channel stays open.
        disconnectTimer = window.setTimeout(() => {
          if (this.peer === peer && peer.connectionState === 'disconnected') {
            this.update({ status: 'disconnected', latencyMs: null, error: '网络连接中断，请等待恢复或重新配对' });
          }
        }, 5000);
      }
      else if (peer.connectionState === 'closed') this.update({ status: 'disconnected' });
      else if (peer.connectionState === 'connecting') this.update({ status: 'connecting' });
    };
    const onDataChannel = (event: RTCDataChannelEvent) => {
      if (this.peer === peer) this.bindChannel(event.channel);
    };
    peer.addEventListener('connectionstatechange', onConnectionState);
    if (this.role === 'display') peer.addEventListener('datachannel', onDataChannel);
    this.removePeerListeners = () => {
      window.clearTimeout(disconnectTimer);
      peer.removeEventListener('connectionstatechange', onConnectionState);
      peer.removeEventListener('datachannel', onDataChannel);
    };
    this.update({ status: 'preparing', error: null, latencyMs: null });
    return { peer, signal: controller.signal };
  }

  private assertCurrentConnection(peer: RTCPeerConnection): void {
    if (this.peer !== peer) throw pairingCancelled();
  }

  private releaseChannel(): void {
    const channel = this.channel;
    this.channel = null;
    this.removeChannelListeners?.();
    this.removeChannelListeners = null;
    this.stopPings();
    this.detachTransport?.();
    this.detachTransport = null;
    channel?.close();
  }

  private bindChannel(channel: RTCDataChannel): void {
    if (this.channel === channel) return;
    this.releaseChannel();
    this.channel = channel;
    let reportedLayout: ReturnType<typeof getBrowserState>['layout'] = null;
    let receivedControllerState = false;
    let moveId: string | null = null;
    // ackId is negotiated per ordered channel. Keep moveId for cached v1 clients.
    let syncPlayback = false;
    let ackId: string | null = null;
    let lastPlaying = false;
    let queuedMove: BrowserSyncMessage | null = null;
    const flushMove = () => {
      if (queuedMove && this.channel === channel && channel.readyState === 'open') {
        channel.send(JSON.stringify(queuedMove));
        queuedMove = null;
      }
    };
    const sendPosition = (tick = 0) => {
      if (this.role !== 'display' || !receivedControllerState || channel.readyState !== 'open') return;
      const local = getBrowserState();
      if (!local.layout || local.layout.documentRevision !== local.document.revision) return;
      if (tick && tick % 5 && !(syncPlayback && (local.isPlaying || lastPlaying))) return;
      if (tick && channel.bufferedAmount > 2048) return;
      lastPlaying = local.isPlaying;
      channel.send(JSON.stringify({
        type: 'position',
        ...(syncPlayback ? { ackId } : {}),
        moveId,
        documentRevision: local.document.revision,
        typographyKey: remoteTypographyKey(local.typography),
        playing: local.isPlaying,
        scrollOffsetPx: local.scrollOffsetPx,
      } satisfies WireMessage));
    };
    const send = (message: BrowserSyncMessage) => {
      if (this.channel !== channel || channel.readyState !== 'open') return;
      if (this.role === 'display' && syncPlayback && message.type === 'command'
        && ['togglePlay', 'setPlaying', 'scrollStep'].includes(message.command.type)) {
        // Display-local gestures already changed the authoritative state. Do
        // not ask a lagging controller to invert its own play flag or apply deltas.
        const local = getBrowserState();
        if (local.layout?.documentRevision === local.document.revision) {
          sendPosition();
          return;
        }
      }
      if (this.role === 'control' && message.type === 'command') {
        const command = message.command;
        if (command.type === 'togglePlay') {
          // A toggle must not invert divergent state (e.g. display already at end).
          message = { ...message, command: { ...command, type: 'setPlaying', playing: getBrowserState().isPlaying } };
        } else if (command.type === 'scrollStep') {
          // Send the post-reducer position so differing scroll bounds cannot accumulate drift.
          const { isPlaying, scrollOffsetPx } = getBrowserState();
          message = { ...message, command: { type: 'setPlaying', playing: isPlaying, scrollOffsetPx } };
        }
        if (affectsPlayback(command)) {
          ackId = message.id;
          if (syncPlayback && command.type !== 'setSpeed' && command.type !== 'adjustSpeed') {
            followRemoteClock(getBrowserState().isPlaying ? 'waiting' : null);
          }
        }
        if (message.command.type === 'setPlaying' && message.command.scrollOffsetPx !== undefined) {
          moveId = message.id;
          // Only supersede absolute scrubs. Never reorder across pause, play or seek.
          if (channel.bufferedAmount > 2048 && !message.command.playing) {
            queuedMove = message;
            return;
          }
        }
      }
      flushMove();
      channel.send(JSON.stringify(message));
      if (message.type === 'command' && message.command.type === 'reportLayout') {
        reportedLayout = message.command.layout;
      }
      if (this.role === 'display' && syncPlayback && message.type === 'command'
        && (message.command.type === 'reportLayout' || affectsPlayback(message.command))) sendPosition();
    };
    const onOpen = () => {
      if (this.channel !== channel) return;
      this.detachTransport?.();
      this.detachTransport = registerBrowserSyncTransport(send);
      this.update({ status: 'connected', error: null });
      if (this.role === 'control') {
        channel.send(JSON.stringify({ type: 'state', state: getBrowserState(), syncPlayback: true } satisfies WireMessage));
      }
      this.startPings(this.role === 'display' ? sendPosition : undefined);
    };
    const onMessage = (event: MessageEvent) => {
      if (this.channel !== channel) return;
      try {
        const message = JSON.parse(String(event.data)) as WireMessage;
        if (message.type === 'ping') {
          if (channel.readyState === 'open') channel.send(JSON.stringify({ type: 'pong', sentAt: message.sentAt } satisfies WireMessage));
          return;
        }
        if (message.type === 'pong') {
          this.update({ latencyMs: Math.max(0, Date.now() - message.sentAt) });
          return;
        }
        if (message.type === 'position') {
          if (this.role !== 'control') return;
          // Older displays omit moveId. New displays echo the last applied move.
          if (message.moveId !== undefined && message.moveId !== moveId) return;
          if ((syncPlayback || message.ackId !== undefined) && message.ackId !== ackId) return;
          const local = getBrowserState();
          if (
            local.document.revision !== message.documentRevision
            || remoteTypographyKey(local.typography) !== message.typographyKey
            || typeof message.playing !== 'boolean'
            || !local.layout
            || !validOffset(message.scrollOffsetPx)
          ) return;
          if (message.ackId !== undefined) {
            syncPlayback = true;
            // Anchor at receipt. A hotspot's two directions can differ sharply:
            // adding half the RTT can make the phone lead the actual display.
            const target = message.scrollOffsetPx;
            followRemoteClock(message.playing ? target : null);
            if (local.isPlaying !== message.playing
              || (!message.playing && local.scrollOffsetPx !== target)
              || Math.abs(target - local.scrollOffsetPx) >= 120) {
              dispatchBrowserCommand({ type: 'setPlaying', playing: message.playing, scrollOffsetPx: target }, false);
            }
            return;
          }
          if (local.isPlaying !== message.playing) return;
          const corrected = correctedPreviewOffset(local.scrollOffsetPx, message.scrollOffsetPx, local.isPlaying);
          if (Math.abs(corrected - local.scrollOffsetPx) >= 0.5) {
            dispatchBrowserCommand({ type: 'setPlaying', playing: local.isPlaying, scrollOffsetPx: corrected }, false);
          }
          return;
        }
        if (message.type === 'state' && this.role === 'display') {
          const localState = getBrowserState();
          const reusableLayout = localState.layout && layoutInputsMatch(localState, message.state)
            ? localState.layout
            : null;

          receiveBrowserSyncMessage({
            type: 'state',
            state: { ...message.state, layout: reusableLayout },
          });
          receivedControllerState = true;
          syncPlayback = message.syncPlayback === true;

          // The ordered, reliable channel only needs each local measurement once.
          // Repeated snapshots must not serialize and echo the same page arrays.
          if (reusableLayout && reusableLayout !== reportedLayout) {
            send(createBrowserSyncCommand({ type: 'reportLayout', layout: reusableLayout }));
          } else if (reusableLayout && syncPlayback) {
            sendPosition();
          } else if (!reusableLayout) {
            reportedLayout = null;
          }
          return;
        }
        if (message.type === 'command') {
          if (this.role === 'display' && message.command.type === 'setPlaying' && message.command.scrollOffsetPx !== undefined) {
            moveId = message.id;
          }
          if (this.role === 'control' && (typeof message.id !== 'string' || !message.id || message.id.length > 128
            || !allowedDisplayCommand(message.command))) return;
          receiveBrowserSyncMessage(message);
          if (this.role === 'display' && syncPlayback && affectsPlayback(message.command)) {
            ackId = message.id;
            sendPosition();
          }
        }
      } catch (error) {
        this.update({ error: error instanceof Error ? error.message : String(error) });
      }
    };
    const onClose = () => {
      if (this.channel !== channel) return;
      this.releaseChannel();
      this.update({ status: 'disconnected', latencyMs: null, error: this.snapshot.error ?? '数据通道已关闭，请重新配对' });
    };
    channel.bufferedAmountLowThreshold = 512;
    channel.addEventListener('bufferedamountlow', flushMove);
    channel.addEventListener('open', onOpen);
    channel.addEventListener('message', onMessage);
    channel.addEventListener('close', onClose);
    this.removeChannelListeners = () => {
      channel.removeEventListener('bufferedamountlow', flushMove);
      if (this.role === 'control' && syncPlayback) followRemoteClock(null);
      channel.removeEventListener('open', onOpen);
      channel.removeEventListener('message', onMessage);
      channel.removeEventListener('close', onClose);
    };
    if (channel.readyState === 'open') onOpen();
  }

  private startPings(sendPosition?: (tick: number) => void): void {
    this.stopPings();
    let ticks = 0;
    this.pingTimer = window.setInterval(() => {
      if (this.channel?.readyState !== 'open') return;
      ticks += 1;
      sendPosition?.(ticks);
      // 5 Hz while playing, 1 Hz idle/legacy, one RTT probe per 3 s.
      if (!sendPosition || ticks % 15 === 0) {
        this.channel.send(JSON.stringify({ type: 'ping', sentAt: Date.now() } satisfies WireMessage));
      }
    }, sendPosition ? 200 : 3000);
  }

  private stopPings(): void {
    if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private failConnection(peer: RTCPeerConnection, error: unknown): void {
    if (this.peer !== peer) return;
    this.close();
    this.update({ status: 'error', error: error instanceof Error ? error.message : String(error) });
  }

  async createOffer(): Promise<string> {
    if (!('RTCPeerConnection' in window)) throw new Error('当前浏览器不支持 WebRTC');
    const { peer, signal } = this.createConnection();
    try {
      const channel = peer.createDataChannel('teleprompter-session', { ordered: true });
      this.bindChannel(channel);
      const offer = await peer.createOffer();
      this.assertCurrentConnection(peer);
      await peer.setLocalDescription(offer);
      this.assertCurrentConnection(peer);
      await waitForIceGathering(peer, signal);
      this.assertCurrentConnection(peer);
      if (!peer.localDescription) throw new Error('无法生成连接请求');
      this.update({ status: 'waiting' });
      return encodePairingEnvelope({ version: 1, kind: 'offer', description: peer.localDescription.toJSON() });
    } catch (error) {
      this.failConnection(peer, error);
      throw error;
    }
  }

  async acceptOffer(payload: string): Promise<string> {
    if (!('RTCPeerConnection' in window)) throw new Error('当前浏览器不支持 WebRTC');
    const attempt = ++this.pairingAttempt;
    const envelope = await decodePairingEnvelope(payload);
    if (attempt !== this.pairingAttempt) throw pairingCancelled();
    if (envelope.kind !== 'offer') throw new Error('需要主控设备的 Offer');
    const { peer, signal } = this.createConnection();
    try {
      await peer.setRemoteDescription(envelope.description);
      this.assertCurrentConnection(peer);
      const answer = await peer.createAnswer();
      this.assertCurrentConnection(peer);
      await peer.setLocalDescription(answer);
      this.assertCurrentConnection(peer);
      await waitForIceGathering(peer, signal);
      this.assertCurrentConnection(peer);
      if (!peer.localDescription) throw new Error('无法生成连接响应');
      this.update({ status: 'waiting' });
      return encodePairingEnvelope({ version: 1, kind: 'answer', description: peer.localDescription.toJSON() });
    } catch (error) {
      this.failConnection(peer, error);
      throw error;
    }
  }

  async acceptAnswer(payload: string): Promise<void> {
    const peer = this.peer;
    if (!peer) throw new Error('请先创建配对二维码');
    const envelope = await decodePairingEnvelope(payload);
    this.assertCurrentConnection(peer);
    if (envelope.kind !== 'answer') throw new Error('需要显示设备的 Answer');
    if (peer.remoteDescription) {
      throw new Error('已应用返回码，请等待连接或重新生成主控二维码');
    }
    await peer.setRemoteDescription(envelope.description);
    this.assertCurrentConnection(peer);
    if (this.snapshot.status === 'waiting') this.update({ status: 'connecting', error: null });
  }

  close(): void {
    this.pairingAttempt += 1;
    const peer = this.peer;
    this.peer = null;
    this.connectionAbort?.abort();
    this.connectionAbort = null;
    this.removePeerListeners?.();
    this.removePeerListeners = null;
    this.releaseChannel();
    peer?.close();
    if (this.snapshot.status !== 'idle') this.update({ status: 'disconnected', latencyMs: null });
  }
}
