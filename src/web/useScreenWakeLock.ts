import { useEffect } from 'react';

export function useScreenWakeLock() {
  useEffect(() => {
    if (!navigator.wakeLock) return;

    let disposed = false;
    let requesting = false;
    let lock: WakeLockSentinel | undefined;
    let retry: number | undefined;

    function onRelease() {
      lock = undefined;
      if (!disposed && document.visibilityState === 'visible') {
        retry = window.setTimeout(request, 1500);
      }
    }

    async function request() {
      if (disposed || requesting || lock || document.visibilityState !== 'visible') return;
      requesting = true;
      try {
        const acquired = await navigator.wakeLock.request('screen');
        if (disposed || document.visibilityState !== 'visible') {
          await acquired.release();
          return;
        }
        lock = acquired;
        lock.addEventListener('release', onRelease, { once: true });
      } catch {
        // Power-saving policies may deny the lock. Retry on interaction or foregrounding.
      } finally {
        requesting = false;
      }
    }

    void request();
    document.addEventListener('visibilitychange', request);
    document.addEventListener('pointerdown', request);
    window.addEventListener('pageshow', request);
    return () => {
      disposed = true;
      window.clearTimeout(retry);
      document.removeEventListener('visibilitychange', request);
      document.removeEventListener('pointerdown', request);
      window.removeEventListener('pageshow', request);
      lock?.removeEventListener('release', onRelease);
      void lock?.release();
    };
  }, []);
}
