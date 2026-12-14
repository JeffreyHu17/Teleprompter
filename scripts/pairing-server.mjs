// One outstanding HTTP response per room. No disk, SDP parsing or persistent queue.
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

export function pairingServer(origin, lifetime = 90_000) {
  if (new URL(origin).origin !== origin || origin === 'null') throw Error('Expected PAIRING_ORIGIN without path');
  const rooms = new Map();
  const server = createServer({ requestTimeout: 10_000 }, async (req, res) => {
    const finish = (status) => { res.writeHead(status); res.end(); };
    if (req.headers.origin !== origin) return finish(403);
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST' || req.url !== '/pair') return finish(404);
    let body = '';
    try {
      for await (const chunk of req) {
        if (body.length + chunk.length > 45000) return finish(413);
        body += chunk.toString('latin1');
      }
    } catch { return finish(400); }
    const match = /^([a-f0-9]{64})(?::([A-Za-z0-9+/]{40,}={0,2}))?$/.exec(body);
    if (!match) return finish(400);
    const [, room, answer] = match;
    const waiting = rooms.get(room);
    if (answer) {
      if (!waiting || waiting.destroyed) return finish(410);
      rooms.delete(room);
      waiting.end(answer);
      return finish(204);
    }
    if (waiting) return finish(409);
    if (rooms.size >= 256) return finish(503);
    rooms.set(room, res);
    const timer = setTimeout(() => {
      if (rooms.get(room) === res) rooms.delete(room);
      res.end();
    }, lifetime);
    res.once('close', () => {
      clearTimeout(timer);
      if (rooms.get(room) === res) rooms.delete(room);
    });
    res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
  });
  server.maxConnections = 512;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  pairingServer(process.env.PAIRING_ORIGIN).listen(Number(process.env.PORT || 8787), '127.0.0.1');
}
