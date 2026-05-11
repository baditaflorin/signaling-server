# signaling-server

Production-grade [y-webrtc](https://github.com/yjs/y-webrtc) compatible WebSocket signaling server. ~250 lines of Node.js, one runtime dependency (`ws`), Prometheus metrics, structured JSON logs, health endpoint, graceful shutdown.

Pairs with:

| Repo | Role |
|---|---|
| [coturn-hetzner](https://github.com/baditaflorin/coturn-hetzner) | TURN relay for peers that can't connect directly |
| [turn-token-server](https://github.com/baditaflorin/turn-token-server) | Issues time-limited HMAC TURN credentials |
| [anon-conf-poll](https://github.com/baditaflorin/anon-conf-poll) | Example consumer — anonymous live polling SPA |

The three infrastructure repos (this one + the two above) are independently deployable. Together they replace the public `wss://signaling.yjs.dev` (dead Heroku app) and `turn:openrelay.metered.ca` (rate-limited free TURN) with self-hosted equivalents.

---

## What signaling does — and what it doesn't

WebRTC needs an out-of-band channel for two browsers to exchange SDP offers/answers and ICE candidates before they can connect peer-to-peer. That's signaling. After the handshake, signaling is no longer in the data path — bytes flow directly between peers (or through your TURN relay if NAT-traversal fails).

This server implements the y-webrtc topic-pubsub protocol:

```
Client A                  signaling-server                Client B
  |                              |                            |
  |-- subscribe(["room-X"]) -->  |                            |
  |-- publish(room-X, announce) >|                            |
  |                              |--- forwards publish to all |
  |                              |    subscribers except      |
  |                              |    sender                  |
  |                              |<- subscribe(["room-X"]) ---|
  |                              |<- publish(room-X, announce)|
  |  <- publish (announce)  -----|--- forwards               -|--> (delivered)
  |                              |                            |
  |   ... offer / answer / ICE candidates flow same way ...   |
  |                              |                            |
  |  ============== direct WebRTC after handshake ==========  |
```

The server does **not** inspect message contents. The `data` field of a `publish` is opaque JSON; bytes are forwarded verbatim. Adding a key/password to y-webrtc encrypts these payloads end-to-end without any server changes.

## Protocol

Wire format is line-oriented JSON, one message per WebSocket frame (text). Compatible with [`y-webrtc`](https://github.com/yjs/y-webrtc/blob/master/bin/server.js) clients out of the box.

| Type | Direction | Shape |
|---|---|---|
| `subscribe`   | client → server | `{type:"subscribe", topics:[string]}` |
| `unsubscribe` | client → server | `{type:"unsubscribe", topics:[string]}` |
| `publish`     | client → server | `{type:"publish", topic:string, data:any}` |
| `publish`     | server → other subscribers | same payload, forwarded verbatim |
| `ping`        | client → server | `{type:"ping"}` |
| `pong`        | server → client | `{type:"pong"}` |

Frames MUST be sent as **text** frames. The server forwards them as text. This is a non-obvious gotcha — see the comment in `server.js` near `messagesForwardedTotal`. (Background: [postmortem](https://github.com/baditaflorin/anon-conf-poll/blob/main/docs/postmortem-phase4-mesh-deadlock.md).)

## HTTP endpoints

| Path | Purpose | Response |
|---|---|---|
| `GET /health`  | Liveness + summary | `200 application/json` `{ status, uptime_seconds, live_connections, topics, version }` |
| `GET /metrics` | Prometheus scrape  | `200 text/plain` exposition format |
| `GET /`        | Banner             | `200 text/plain` |

## Prometheus metrics

```
signaling_connections_total            counter
signaling_disconnections_total         counter
signaling_live_connections             gauge
signaling_topics                       gauge
signaling_messages_received_total{type="..."} counter
signaling_messages_forwarded_total     counter
signaling_bytes_received_total         counter
signaling_bytes_forwarded_total        counter
signaling_errors_total{kind="..."}     counter
signaling_uptime_seconds               counter
```

Example scrape config:

```yaml
scrape_configs:
  - job_name: signaling
    static_configs:
      - targets: ['signaling.example.com']
    metrics_path: /metrics
    scheme: https
```

## Quickstart

```sh
git clone https://github.com/baditaflorin/signaling-server
cd signaling-server
./bootstrap.sh
```

After ~30 seconds, the server is up on `127.0.0.1:4444`. Front it with the TLS reverse proxy in `nginx.example.conf` (or any other proxy that supports WebSocket upgrades), and point your y-webrtc clients at `wss://YOUR_DOMAIN/ws`.

## Configuration

All via environment variables. Defaults work for development.

| Var | Default | Purpose |
|---|---|---|
| `PORT`      | `4444`    | TCP port to bind |
| `HOST`      | `0.0.0.0` | Bind address inside the container |
| `LOG_LEVEL` | `info`    | `debug` / `info` / `warn` / `error` |
| `BIND_ADDR` | `127.0.0.1` | (compose only) host-side bind address for the published port |

## Deploy to a fresh VPS

Roughly the same flow as [coturn-hetzner](https://github.com/baditaflorin/coturn-hetzner)'s deploy script:

```sh
# On the server (Ubuntu 22.04 / Debian 12):
apt update && apt install -y docker.io docker-compose-plugin nginx certbot python3-certbot-nginx git
git clone https://github.com/baditaflorin/signaling-server /opt/signaling
cd /opt/signaling
./bootstrap.sh

# Configure TLS (one-time, requires DNS already pointing at the box):
certbot --nginx -d signaling.example.com

# Drop in the WebSocket proxy block:
cp nginx.example.conf /etc/nginx/sites-available/signaling
ln -s /etc/nginx/sites-available/signaling /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
```

Total cost: same Hetzner CX22 (~4 €/month) can comfortably run all three services side by side.

## Operational notes

- **Memory.** Each WebSocket connection holds one `Set<topic>` reference and a small per-socket state object. ~2 KB per peer. A single CX22 handles tens of thousands of concurrent peers.
- **CPU.** The hot path is JSON.parse on each inbound frame and JSON.stringify-equivalent on each forward. For ~1000 peers/sec the server uses <5% of one core.
- **Persistence.** None. The server is stateless — topics and subscribers live in memory. Restarts cause all clients to reconnect (lib0/websocket auto-reconnects within ~300ms).
- **Scaling out.** Topics are sharded per-server in this design; to run multiple instances behind a load balancer you'd need session affinity OR pubsub fan-out between instances (Redis pub/sub, NATS). For single-event polling at conference scale, a single instance is plenty.

## License

MIT.
