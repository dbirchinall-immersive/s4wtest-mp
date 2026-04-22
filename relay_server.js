/**
 * Classroom Multiplayer Relay Server
 * ===================================
 *
 * A "dumb pipe" WebSocket relay for browser-based multiplayer sessions.
 *
 * WHY THIS EXISTS
 *   The browser cannot accept inbound connections, so two browsers cannot talk
 *   peer-to-peer without a rendezvous. This server is that rendezvous. It does
 *   NOT interpret game state, store game data, or enforce game rules.
 *
 *   All game logic lives in the teacher's Godot client. The teacher IS the
 *   authoritative server. This relay just routes JSON envelopes between the
 *   teacher and the students in a session.
 *
 * SESSION FLOW
 *   1. Teacher connects and sends  { type: "create_session" }.
 *   2. Relay generates a 6-char code, stores the teacher's socket as the host,
 *      and replies with { type: "session_created", peerId: 1, sessionCode }.
 *   3. Student connects and sends  { type: "join_session", sessionCode }.
 *   4. Relay assigns the next peer id (2, 3, 4, ...), registers the socket,
 *      replies with { type: "session_joined", peerId }, and notifies the teacher
 *      via { type: "peer_joined", peerId }.
 *   5. Any other message type is treated as an application-level envelope:
 *        { type: "<game_message>", from, to, data: {...} }
 *      The relay looks ONLY at `to` and routes the message. It never reads
 *      `data` — that is opaque.
 *   6. On teacher disconnect: all students are notified with
 *      { type: "session_closed" } and the session is removed.
 *   7. On student disconnect: teacher is notified with
 *      { type: "peer_left", peerId }.
 *   8. Sessions idle for more than SESSION_TIMEOUT_MIN minutes are
 *      garbage-collected.
 *
 * MESSAGE ENVELOPE
 *   { "type": "...", "from": peerId, "to": peerId|"all", "data": {...} }
 *
 *   - `type`  : relay inspects this only to tell control messages from
 *               forwardable messages.
 *   - `from`  : relay stamps this with the real peer id before forwarding,
 *               so clients cannot spoof.
 *   - `to`    : numeric peer id, or the literal string "all".
 *   - `data`  : opaque payload forwarded untouched.
 *
 * RUN
 *   npm install
 *   node relay_server.js
 *
 * ENV VARS
 *   PORT                 (default 8080)
 *   SESSION_TIMEOUT_MIN  (default 30)  — minutes of inactivity before a session is dropped
 */

const WebSocket = require('ws');

const PORT = Number(process.env.PORT) || 8080;
const SESSION_TIMEOUT_MS =
    Number(process.env.SESSION_TIMEOUT_MIN || 30) * 60 * 1000;

// 6-char codes, excluding visually ambiguous characters (0, 1, O, I, L).
// 31 chars × 6 positions = ~887M combinations — ample for classroom use.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 6;
const HOST_PEER_ID = 1;
const FIRST_STUDENT_PEER_ID = 2;

// sessionCode -> { host, students: Map<peerId, ws>, nextPeerId, lastActivity }
const sessions = new Map();

// ─── Helpers ───────────────────────────────────────────────────────────────

function generateUniqueCode() {
    // Retry until an unused code is found.
    // At sane classroom volumes this is effectively one attempt.
    let code;
    do {
        code = '';
        for (let i = 0; i < CODE_LENGTH; i++) {
            code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
        }
    } while (sessions.has(code));
    return code;
}

function sendJSON(ws, obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(obj));
    }
}

function log(code, msg) {
    const tag = code ? `[session:${code}] ` : '';
    console.log(`${new Date().toISOString()}  ${tag}${msg}`);
}

// ─── Session lifecycle ─────────────────────────────────────────────────────

function createSession(hostWs) {
    const code = generateUniqueCode();
    sessions.set(code, {
        host: hostWs,
        students: new Map(),
        nextPeerId: FIRST_STUDENT_PEER_ID,
        lastActivity: Date.now(),
    });
    hostWs.sessionCode = code;
    hostWs.peerId = HOST_PEER_ID;
    sendJSON(hostWs, {
        type: 'session_created',
        peerId: HOST_PEER_ID,
        sessionCode: code,
    });
    log(code, 'created by host');
}

function joinSession(studentWs, requestedCode) {
    const code = String(requestedCode || '').toUpperCase();
    const session = sessions.get(code);
    if (!session) {
        sendJSON(studentWs, {
            type: 'session_error',
            message: 'Session not found. Check the code and try again.',
        });
        studentWs.close();
        return;
    }
    const peerId = session.nextPeerId++;
    session.students.set(peerId, studentWs);
    session.lastActivity = Date.now();
    studentWs.sessionCode = code;
    studentWs.peerId = peerId;
    sendJSON(studentWs, { type: 'session_joined', peerId });
    sendJSON(session.host, { type: 'peer_joined', peerId });
    log(code, `peer ${peerId} joined (total students: ${session.students.size})`);
}

function endSession(code, reason) {
    const session = sessions.get(code);
    if (!session) return;
    for (const studentWs of session.students.values()) {
        sendJSON(studentWs, { type: 'session_closed', reason });
        try { studentWs.close(); } catch (_) {}
    }
    sessions.delete(code);
    log(code, `ended (${reason})`);
}

// ─── Message forwarding ────────────────────────────────────────────────────

function forwardMessage(fromWs, envelope) {
    const code = fromWs.sessionCode;
    const session = sessions.get(code);
    if (!session) return;
    session.lastActivity = Date.now();

    // Stamp the sender identity server-side to prevent spoofing.
    envelope.from = fromWs.peerId;

    const to = envelope.to;
    if (to === 'all') {
        // Broadcast to every participant except the sender.
        if (session.host !== fromWs) sendJSON(session.host, envelope);
        for (const peerWs of session.students.values()) {
            if (peerWs !== fromWs) sendJSON(peerWs, envelope);
        }
        return;
    }

    const targetId = typeof to === 'number' ? to : Number(to);
    if (!Number.isFinite(targetId)) return;

    if (targetId === HOST_PEER_ID) {
        if (session.host !== fromWs) sendJSON(session.host, envelope);
    } else {
        const targetWs = session.students.get(targetId);
        if (targetWs && targetWs !== fromWs) sendJSON(targetWs, envelope);
    }
}

// ─── Disconnect handling ───────────────────────────────────────────────────

function handleDisconnect(ws) {
    if (!ws.sessionCode) return;
    const session = sessions.get(ws.sessionCode);
    if (!session) return;
    if (ws.peerId === HOST_PEER_ID) {
        // Teacher left — tear down the whole session.
        endSession(ws.sessionCode, 'host_disconnected');
    } else if (ws.peerId) {
        // Student left — notify teacher and remove from the peer table.
        session.students.delete(ws.peerId);
        sendJSON(session.host, { type: 'peer_left', peerId: ws.peerId });
        log(ws.sessionCode, `peer ${ws.peerId} left`);
    }
}

// ─── Server ────────────────────────────────────────────────────────────────

const wss = new WebSocket.Server({ port: PORT });
console.log(`Relay listening on ws://0.0.0.0:${PORT}`);
console.log(`Session idle timeout: ${SESSION_TIMEOUT_MS / 60000} min`);

wss.on('connection', (ws) => {
    ws.peerId = null;
    ws.sessionCode = null;

    ws.on('message', (raw) => {
        let msg;
        try {
            msg = JSON.parse(raw.toString());
        } catch (_) {
            return;
        }
        if (!msg || typeof msg.type !== 'string') return;

        switch (msg.type) {
            case 'create_session':
                // Ignore duplicate creates from a socket that is already a host/student.
                if (ws.sessionCode) return;
                createSession(ws);
                break;

            case 'join_session':
                if (ws.sessionCode) return;
                if (!msg.sessionCode) {
                    sendJSON(ws, {
                        type: 'session_error',
                        message: 'Missing session code.',
                    });
                    ws.close();
                    return;
                }
                joinSession(ws, msg.sessionCode);
                break;

            case 'close_session':
                // Only the host can end a session explicitly.
                if (ws.peerId === HOST_PEER_ID && ws.sessionCode) {
                    endSession(ws.sessionCode, 'teacher_ended');
                }
                break;

            default:
                // Anything else is treated as an application message and forwarded.
                forwardMessage(ws, msg);
                break;
        }
    });

    ws.on('close', () => handleDisconnect(ws));
    ws.on('error', () => {});  // avoid noisy crashes on client-side resets
});

// Periodic idle-session sweep.
setInterval(() => {
    const now = Date.now();
    for (const [code, session] of sessions) {
        if (now - session.lastActivity > SESSION_TIMEOUT_MS) {
            endSession(code, 'timeout');
        }
    }
}, 60 * 1000);
