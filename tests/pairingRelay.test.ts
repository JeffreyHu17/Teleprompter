import { afterEach, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
// @ts-expect-error Standalone, dependency-free Node service.
import { pairingServer } from '../scripts/pairing-server.mjs';
import { enableAutoReply, hasAutoReply, relayPairing } from '../src/web/remote/pairingRelay';

const origin = 'https://display.example';
const offer = origin + '/?mode=display#pair=example';
let server: Server | undefined;

afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function start(lifetime: number) {
  const service: Server = pairingServer(origin, lifetime);
  server = service;
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const endpoint = 'http://127.0.0.1:' + (service.address() as AddressInfo).port + '/pair';
  vi.stubEnv('VITE_PAIRING_RELAY', endpoint);
  const requests: string[] = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    requests.push(String(init.body));
    return realFetch(url, { ...init, headers: { Origin: origin } });
  });
  return { requests, service };
}

it('preserves the existing link without a trusted relay or when near QR capacity', () => {
  for (const setting of ['', 'bad url', 'http://public.example/pair']) {
    vi.stubEnv('VITE_PAIRING_RELAY', setting);
    expect(enableAutoReply(offer)).toBe(offer);
  }
  vi.stubEnv('VITE_PAIRING_RELAY', 'https://public.example/pair');
  expect(hasAutoReply(offer)).toBe(false);
  const large = offer + 'A'.repeat(2850);
  expect(enableAutoReply(large)).toBe(large);
});

it('delivers only one encrypted response to the waiting control', async () => {
  const { requests, service } = await start(3000);
  const url = enableAutoReply(offer);
  expect(url).toMatch(/#pair=example&reply=[\w-]{43}$/);
  expect(url).not.toEqual(enableAutoReply(offer));
  const ready = once(service, 'request');
  const receive = relayPairing(url);
  await ready;
  const answer = 'teleprompter-pair-v1:example-answer';
  await relayPairing(url, answer).result;
  expect(await receive.result).toBe(answer);
  expect(requests[0]).toMatch(/^[a-f0-9]{64}$/);
  expect(requests[1].split(':')[0]).toBe(requests[0]);
  expect(requests.join()).not.toContain('example');
  expect(requests.join()).not.toContain(url.slice(-43));
  await expect(relayPairing(url, answer).result).rejects.toThrow();
});

it('allows offline fallback after timeout or cancellation', async () => {
  await start(50);
  const url = enableAutoReply(offer);
  await expect(relayPairing(url).result).rejects.toThrow();
  await expect(relayPairing(url, 'late').result).rejects.toThrow();
  const pending = relayPairing(enableAutoReply(offer));
  pending.cancel();
  await expect(pending.result).rejects.toThrow();
});
