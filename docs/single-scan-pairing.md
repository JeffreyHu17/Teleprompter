# Optional single-scan pairing (browser)

The standard build needs no service. It retains both QR codes and manual copy/paste.
To enable one scan, run this dependency-free Node 20+ process on a server:

    PAIRING_ORIGIN=https://example.github.io PORT=8787 node scripts/pairing-server.mjs

Use the exact **web app origin** without path or trailing slash. Reverse proxy
HTTPS POST /pair to 127.0.0.1:8787/pair. Use one process, disable response
buffering, set a read timeout over 95 seconds, and rate-limit requests at the
proxy. Do not log bodies. Origin checks limit browser callers, not non-browser
clients. The process caps active rooms at 256. GitHub Pages alone cannot host it.

Build the same configuration for both devices:

    VITE_PAIRING_RELAY=https://relay.example.org/pair npm run build:web

For the Pages workflow set repository variable VITE_PAIRING_RELAY before building.
Unset and rebuild to disable. For testing on one machine, use HTTP loopback
(http://127.0.0.1:8787/pair) with the exact local frontend origin.

Create a control QR and scan it on the display within 90 seconds. The existing
offer and a fresh AES-256 key stay in the URL fragment. Keep this link private:
whoever has it can answer. The relay holds one pending control request keyed by
SHA-256 of the random key. The display returns an AES-GCM encrypted answer with
a random 96-bit IV. The relay sees connection metadata, not the SDP plaintext,
script or commands. It releases the room on delivery, disconnect or timeout.
WebRTC still requires direct connectivity; this is not a TURN server.

If the hotspot has no WAN, the service fails, or either device uses an older
build, show the return code on the display and scan it on the controller or
paste it manually. No new offer is needed unless the peer connection failed.
