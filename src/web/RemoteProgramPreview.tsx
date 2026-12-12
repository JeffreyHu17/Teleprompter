import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { usePrompterGestures } from '../components/usePrompterGestures';
import { PrompterSurface } from '../components/PrompterSurface';
import { getBrowserState, subscribeBrowserState } from '../desktop/browserSession';
import type { LayoutReport } from '../types/session';

export function RemoteProgramPreview({
  onLayout,
  command,
  outputConnected = false,
}: {
  onLayout?: (layout: LayoutReport) => void;
  outputConnected?: boolean;
  command: (command: import('../types/session').SessionCommand) => void;
}) {
  const state = useSyncExternalStore(subscribeBrowserState, getBrowserState);
  const frameRef = useRef<HTMLDivElement>(null);
  const width = Math.max(320, outputConnected ? state.layout?.viewportWidth ?? 1280 : 1280);
  const height = Math.max(240, outputConnected ? state.layout?.viewportHeight ?? 720 : 720);
  const [scale, setScale] = useState(0.25);
  const pendingDelta = useRef(0);
  const frameId = useRef<number | null>(null);
  const flushDrag = useCallback(() => {
    if (frameId.current !== null) cancelAnimationFrame(frameId.current);
    frameId.current = null;
    const deltaPx = pendingDelta.current;
    pendingDelta.current = 0;
    if (deltaPx) command({ type: "scrollStep", deltaPx });
  }, [command]);

  useEffect(() => () => {
    if (frameId.current !== null) cancelAnimationFrame(frameId.current);
  }, []);

  const dragCommand = useCallback((next: import("../types/session").SessionCommand) => {
    if (next.type !== "scrollStep") {
      command(next);
      return;
    }
    pendingDelta.current += next.deltaPx;
    if (frameId.current === null) frameId.current = requestAnimationFrame(flushDrag);
  }, [command, flushDrag]);

  const gestures = usePrompterGestures({ command: dragCommand, scale });

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;

    const updateScale = () => {
      const availableWidth = Math.max(1, frame.clientWidth);
      const availableHeight = Math.max(1, frame.clientHeight);
      setScale(Math.min(availableWidth / width, availableHeight / height));
    };

    const observer = new ResizeObserver(updateScale);
    observer.observe(frame);
    updateScale();
    return () => observer.disconnect();
  }, [height, width]);

  return (
    <section className="remote-program-card">
      <header>
        <div><strong>正向预览</strong></div>
        <small>上下拖动调整位置</small>
      </header>
      <div ref={frameRef} className="remote-program-frame" {...gestures} onPointerUp={(event) => { gestures.onPointerUp(event); flushDrag(); }}>
        <div
          className="remote-program-viewport"
          style={{ width, height, transform: `translate(-50%, -50%) scale(${scale})` }}
        >
          <PrompterSurface
            state={state}
            previewMirrorMode="none"
            viewportWidth={width}
            viewportHeight={height}
            className="remote-program-surface"
            showTextBounds
            onLayout={onLayout}
          />
        </div>
      </div>
    </section>
  );
}
