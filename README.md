# Classroom Relay Server

Single-file Node.js WebSocket relay. The teacher's Godot client is the authoritative game server; this relay is a dumb pipe that only looks at the routing envelope (`type`, `from`, `to`, `sessionCode`) and forwards messages.

## Local development

```bash
cd Multiplayer/relay
npm install
npm start
```

Default bind is `ws://0.0.0.0:8080`. Point the Godot `NetworkManager.RELAY_URL` constant at `ws://localhost:8080` for local testing (already set by default).

## Environment variables

| Var | Default | Description |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on |
| `SESSION_TIMEOUT_MIN` | `30` | Minutes of inactivity before a session is garbage-collected |

## Deployment

This is a single-file Node app with one dependency (`ws`). It runs on any free tier that supports Node + WebSockets:

- **Railway** — `railway up`, set `PORT` to whatever they assign.
- **Fly.io** — `fly launch` and add a WebSocket service on the listed port.
- **Render** — New Web Service, build command `npm install`, start command `npm start`.

For production, change `NetworkManager.RELAY_URL` in the Godot project to `wss://<your-host>` (note the **`wss://`** — browsers served over HTTPS require TLS for WebSockets).

## Message protocol

The relay only inspects the outermost `type` field plus `from`/`to`/`sessionCode`. Anything under `data` is opaque.

### Client → relay (control)

```jsonc
{ "type": "create_session" }                            // teacher
{ "type": "join_session", "sessionCode": "ABC234" }     // student
{ "type": "close_session" }                             // teacher only
```

### Relay → client (system notifications)

```jsonc
{ "type": "session_created", "peerId": 1, "sessionCode": "ABC234" }
{ "type": "session_joined",  "peerId": 3 }
{ "type": "session_error",   "message": "Session not found." }
{ "type": "peer_joined",     "peerId": 3 }   // sent to teacher
{ "type": "peer_left",       "peerId": 3 }   // sent to teacher
{ "type": "session_closed",  "reason": "host_disconnected" }
```

### Client → relay (forwarded)

```jsonc
{ "type": "<game_message>", "from": <peer_id>, "to": <peer_id>|"all", "data": { ... } }
```

The relay stamps `from` with the sender's real peer id (anti-spoof) and routes to `to`. `data` is never inspected.

## Peer ID conventions

- Teacher is always peer id **1**.
- First student is peer id **2**, next is **3**, etc. (monotonically increasing for the session's lifetime — peer ids are never reused even after a student leaves).
- Session codes are 6-char uppercase alphanumeric, drawn from `23456789ABCDEFGHJKMNPQRSTUVWXYZ` (visually-ambiguous `0`, `1`, `O`, `I`, `L` are excluded).
