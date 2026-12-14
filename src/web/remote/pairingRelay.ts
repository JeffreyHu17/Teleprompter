// The endpoint always comes from the build, never from scanned data.
function endpoint(): string | undefined {
  const configured = import.meta.env.VITE_PAIRING_RELAY;
  if (!configured || !globalThis.crypto?.subtle) return;
  try {
    const url = new URL(configured);
    if (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) return url.href;
  } catch { /* Invalid configuration: use offline pairing. */ }
}

export function enableAutoReply(offerUrl: string): string {
  if (!endpoint() || offerUrl.length > 2850) return offerUrl;
  const key = crypto.getRandomValues(new Uint8Array(32));
  return offerUrl + '&reply=' + btoa(String.fromCharCode(...key)).slice(0, -1).replaceAll('+', '-').replaceAll('/', '_');
}

export function hasAutoReply(value: string): boolean {
  return !!endpoint() && /&reply=[a-zA-Z0-9_-]{43}$/.test(value);
}

async function exchange(value: string, signal: AbortSignal, answer?: string) {
  const url = endpoint();
  if (!url || !hasAutoReply(value)) throw Error('Offline pairing');
  const bytes = Uint8Array.from(atob(value.slice(-43).replaceAll('-', '+').replaceAll('_', '/') + '='), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const id = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let body = Array.from(id, b => b.toString(16).padStart(2, '0')).join('');
  if (answer !== undefined) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(answer));
    body += ':' + btoa(String.fromCharCode(...iv, ...new Uint8Array(encrypted)));
  }
  const response = await fetch(url, {
    method: 'POST', body, signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store',
  });
  if (!response.ok) throw Error('Pairing relay unavailable');
  if (answer !== undefined) return '';
  const text = await response.text();
  if (!text || text.length > 45000) throw Error('No return code');
  const data = Uint8Array.from(atob(text), c => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12) }, key, data.slice(12));
  return new TextDecoder().decode(plain);
}

export function relayPairing(value: string, answer?: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), answer === undefined ? 95_000 : 6_000);
  const result = exchange(value, controller.signal, answer).finally(() => clearTimeout(timeout));
  return { result, cancel: () => controller.abort() };
}
