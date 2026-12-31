// ============================================================
// CURLING MULTIPLAYER SERVER
// Node.js WebSocket server for online multiplayer
// Serves both static game files and WebSocket connections
// ============================================================

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { v4: uuidv4 } = require('uuid');
const db = require('./db');
const auth = require('./auth');
const webpush = require('web-push');
const CurlingPhysics = require('./physics');

const PORT = process.env.PORT || 3000;

// --------------------------------------------------------
// v130: STABILITY TUNING (env-overridable so tests can shorten them)
// --------------------------------------------------------
const envMs = (name, def) => {
    const v = parseInt(process.env[name], 10);
    return Number.isFinite(v) && v > 0 ? v : def;
};
const HEARTBEAT_MS = envMs('HEARTBEAT_MS', 20000);         // server ws ping interval (2 misses = dead)
const ACTIVE_WINDOW_MS = envMs('ACTIVE_WINDOW_MS', 45000); // no message for this long = not active
const AWAY_NOTIFY_MS = envMs('AWAY_NOTIFY_MS', 10000);     // tell opponent "away" after this
const AWAY_PUSH_MS = envMs('AWAY_PUSH_MS', 20000);         // push "your turn" once away this long
const ABANDON_MS = envMs('ABANDON_MS', 90000);             // live game -> async after this
const GUEST_GRACE_MS = envMs('GUEST_GRACE_MS', 45000);     // guest games: show disconnect overlay
const GUEST_LEAVE_MS = envMs('GUEST_LEAVE_MS', 300000);    // guest games: then end the room
const EVICT_MS = envMs('EVICT_MS', 300000);                // persisted room: drop from memory
const WATCHDOG_MS = envMs('WATCHDOG_MS', 2000);            // room watchdog tick
const THROW_TIMEOUT_MS = envMs('THROW_TIMEOUT_MS', 75000); // force-settle a stuck simulation (far longer than any throw)
const SIM_SPEED = envMs('SIM_SPEED', CurlingPhysics.PLAY_SPEED); // tests speed it up
const SERVER_EPOCH = Math.random().toString(36).slice(2, 10); // changes on every restart

// Never let one bad message or timer take the whole server (and every game) down.
process.on('uncaughtException', (err) => {
    console.error('[FATAL-CAUGHT] uncaughtException:', err && err.stack ? err.stack : err);
});
process.on('unhandledRejection', (reason) => {
    console.error('[FATAL-CAUGHT] unhandledRejection:', reason && reason.stack ? reason.stack : reason);
});

// --------------------------------------------------------
// PUSH NOTIFICATION CONFIG
// --------------------------------------------------------
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    webpush.setVapidDetails(
        process.env.VAPID_EMAIL || 'mailto:admin@example.com',
        process.env.VAPID_PUBLIC_KEY,
        process.env.VAPID_PRIVATE_KEY
    );
    console.log('Web push configured');
} else {
    console.log('No VAPID keys — push notifications disabled');
}

async function sendPushNotification(userId, title, body, extra) {
    if (!userId) return;
    // Test hook: record pushes on stdout instead of sending them
    if (process.env.PUSH_TEST_LOG) {
        console.log('[PUSH_TEST] ' + JSON.stringify({ userId, title, body, ...(extra || {}) }));
        return;
    }
    if (!db.isAvailable() || !process.env.VAPID_PUBLIC_KEY) return;
    try {
        const result = await db.query(
            'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1',
            [userId]
        );
        const payload = JSON.stringify({ title, body, url: '/', ...(extra || {}) });
        for (const row of result.rows) {
            const subscription = {
                endpoint: row.endpoint,
                keys: { p256dh: row.p256dh, auth: row.auth }
            };
            try {
                await webpush.sendNotification(subscription, payload);
            } catch (err) {
                if (err.statusCode === 404 || err.statusCode === 410) {
                    await db.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [row.endpoint]);
                }
            }
        }
    } catch (e) {
        console.error('Push notification error:', e.message);
    }
}

// --------------------------------------------------------
// GOOGLE TOKEN VERIFICATION
// --------------------------------------------------------
function verifyGoogleToken(idToken) {
    return new Promise((resolve, reject) => {
        const url = 'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken);
        https.get(url, (res) => {
            let body = '';
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => {
                try {
                    const info = JSON.parse(body);
                    if (res.statusCode !== 200) {
                        return reject(new Error(info.error_description || 'Token validation failed'));
                    }
                    if (info.aud !== process.env.GOOGLE_CLIENT_ID) {
                        return reject(new Error('Token audience mismatch'));
                    }
                    resolve({
                        googleId: info.sub,
                        email: info.email,
                        name: info.name || '',
                        firstName: info.given_name || '',
                        lastName: info.family_name || '',
                    });
                } catch (e) {
                    reject(new Error('Invalid token response'));
                }
            });
        }).on('error', (e) => reject(e));
    });
}

// --------------------------------------------------------
// MIME types for static file serving
// --------------------------------------------------------
const MIME_TYPES = {
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
};

// --------------------------------------------------------
// HTTP server — serves static files + WebSocket upgrade
// --------------------------------------------------------
const PUBLIC_DIR = __dirname; // game files are in same directory

// v130: Only these files are public. Previously any file in the folder could be
// downloaded (server source, .git/, local settings).
const PUBLIC_FILES = new Set([
    '/index.html', '/style.css', '/game.js', '/network.js', '/physics.js',
    '/physics-worker.js', '/bot.js', '/bot-engine.js', '/lessons.js', '/sw.js', '/manifest.json',
    '/logo.png', '/ccc-final-png_orig.png',
    '/icon-48.png', '/icon-180.png', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/share.jpg', '/badge-72.png',
]);

// v142: The preview people see when an invite link is texted to them
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
async function invitePreview(html, code) {
    if (!/^[A-Z0-9]{4}$/.test(code) || !db.isAvailable()) return html;
    const game = await auth.loadGameState(code);
    const host = game && game.phase === 'waiting' ? await auth.getProfile(game.red_user_id) : null;
    if (!host) return html;
    return html.replace('property="og:title" content="Online Curling"',
        () => `property="og:title" content="${escapeHtml(host.name)} wants to play you at curling!"`)
        .replace(/(property="og:description" content=")[^"]*/, '$1Tap to join the game. It\'s free, right in your browser.');
}

// v142: Daily totals (visits, games, sign-ups). No names, devices or addresses.
const COUNTED = new Set(['new', 'back', 'invite_opened', 'computer_start', 'computer_done', 'pass_start', 'pass_done']);
const countDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
function count(event) {
    if (!db.isAvailable()) return;
    db.query(`INSERT INTO daily_counts (day, event, n) VALUES ($1, $2, 1)
              ON CONFLICT (day, event) DO UPDATE SET n = daily_counts.n + 1`, [countDay(), event])
        .catch((e) => console.error('Count error:', e.message));
}

// Whoever OWNER_USERNAME names sees the counts in the app
const isOwner = (session) => !!session && !!process.env.OWNER_USERNAME &&
    session.username === process.env.OWNER_USERNAME.trim().toLowerCase();

const httpServer = http.createServer((req, res) => {
    // Serve static files — strip query string FIRST, then check for root
    let filePath = '/';
    try { filePath = decodeURIComponent((req.url || '/').split('?')[0]); } catch (_) { filePath = '/__bad__'; }
    if (filePath === '/') filePath = '/index.html';

    if (filePath === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
        return;
    }

    if (filePath === '/count' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => { if (body.length < 40) body += chunk; });
        req.on('end', () => {
            if (COUNTED.has(body)) count(body);
            res.writeHead(204);
            res.end();
        });
        return;
    }

    if (!PUBLIC_FILES.has(filePath)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
    }
    const fullPath = path.join(PUBLIC_DIR, filePath);

    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    fs.readFile(fullPath, (err, data) => {
        if (err) {
            if (err.code === 'ENOENT') {
                res.writeHead(404);
                res.end('Not Found');
            } else {
                res.writeHead(500);
                res.end('Server Error');
            }
            return;
        }
        const headers = { 'Content-Type': contentType };
        // Code + service worker must revalidate so phones pick up new versions
        if (ext === '.html' || ext === '.js' || ext === '.css' || ext === '.json') {
            headers['Cache-Control'] = 'no-cache';
        }
        res.writeHead(200, headers);
        const join = filePath === '/index.html' && /[?&]join=([a-z0-9]{4})(&|$)/i.exec(req.url);
        if (!join) { res.end(data); return; }
        invitePreview(data.toString(), join[1].toUpperCase())
            .then((html) => res.end(html), () => res.end(data));
    });
});

const wss = new WebSocket.Server({ server: httpServer });

// --------------------------------------------------------
// ROOM MANAGEMENT
// --------------------------------------------------------
const rooms = new Map();          // code -> Room
const playerRooms = new Map();    // ws -> roomCode
const playerSessions = new Map(); // ws -> { userId, username }
const matchmakingQueue = [];      // [ws, ...]
const onlineUsers = new Map();    // userId -> ws (for presence tracking)
const pendingInvites = new Map(); // inviteId -> { fromUserId, fromUsername, toUserId, toUsername, fromWs, createdAt }

// Characters for room codes (excluding ambiguous: 0/O, 1/I/L)
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function generateRoomCode() {
    let code;
    do {
        code = '';
        for (let i = 0; i < 4; i++) {
            code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
        }
    } while (rooms.has(code));
    return code;
}

// v130: Unique against in-memory rooms AND persisted games, so a live game
// can never collide with (and overwrite) an existing My Games row.
async function generateUniqueCode() {
    for (let attempt = 0; attempt < 20; attempt++) {
        const code = generateRoomCode();
        if (!(await auth.gameCodeExists(code))) return code;
    }
    return generateRoomCode();
}

function newSeatToken() {
    return uuidv4().replace(/-/g, '');
}

function blankRoomState(ends) {
    return {
        currentTeam: 'red',
        phase: 'waiting',      // waiting | playing | throwing | finished
        settledStones: [],     // [{team, x, y}] — authoritative stone positions
        redThrown: 0,
        yellowThrown: 0,
        currentEnd: 1,
        totalEnds: ends,
        redScore: 0,
        yellowScore: 0,
        hammer: 'yellow',
        endScores: [],
        fgzProtectedStones: [],
        throwInProgress: false,
        lastThrowParams: null,
        lastPreThrowStones: null,
        lastThrowerTeam: null,
        lastThrowId: null,
        seq: 0,                // v130: bumped on every state change
    };
}

function newRoomShell(code, ends) {
    return {
        code,
        players: [null, null],  // index 0 = red, index 1 = yellow
        sessions: [null, null], // cached session refs for resilient player info lookup
        seatTokens: [null, null], // v130: secret per seat — proves "this is my seat" on rejoin
        seatVisible: [true, true], // v130: client-reported page visibility
        inactiveSince: [null, null], // v130: watchdog bookkeeping
        awayNotified: [false, false],
        guestDisconnectNotified: [false, false],
        totalEnds: ends,
        isAsync: false,
        persisted: false,       // v130: has a DB row (both players signed in)
        convertedFromLive: false,
        redUserId: null,
        yellowUserId: null,
        state: blankRoomState(ends),
        resultRecorded: false,
        createdAt: Date.now(),
        pushedKeys: new Set(),  // v130: de-dupe pushes per state version
    };
}

function createRoom(hostWs, totalEnds, code) {
    // Validate totalEnds to one of the allowed values
    const allowedEnds = [4, 6, 8, 10];
    const ends = allowedEnds.includes(totalEnds) ? totalEnds : 4;
    const room = newRoomShell(code || generateRoomCode(), ends);
    room.players[0] = hostWs;
    rooms.set(room.code, room);
    playerRooms.set(hostWs, room.code);
    return room;
}

// v123: Hydrate a room from database. v130: live games too, de-duplicated so two
// simultaneous rejoins can't create two copies of the same room.
const hydrating = new Map(); // code -> Promise<room|null>
function hydrateRoom(gameCode) {
    if (rooms.has(gameCode)) return Promise.resolve(rooms.get(gameCode));
    if (hydrating.has(gameCode)) return hydrating.get(gameCode);
    const p = (async () => {
        const row = await auth.loadGameState(gameCode);
        if (!row) return null;
        if (rooms.has(gameCode)) return rooms.get(gameCode);
        const room = newRoomShell(row.game_code, row.total_ends || 4);
        room.isAsync = row.mode !== 'live';
        room.persisted = true;
        room.dbId = row.id;
        room.redUserId = row.red_user_id;
        room.yellowUserId = row.yellow_user_id;
        room.createdAt = row.created_at ? new Date(row.created_at).getTime() : Date.now();
        const parse = (v, d) => {
            if (v == null) return d;
            if (typeof v === 'string') { try { return JSON.parse(v); } catch (_) { return d; } }
            return v;
        };
        Object.assign(room.state, {
            currentTeam: row.current_team,
            phase: row.phase === 'waiting' ? 'waiting' : row.phase === 'finished' ? 'finished' : 'playing',
            settledStones: parse(row.settled_stones, []),
            redThrown: row.red_thrown || 0,
            yellowThrown: row.yellow_thrown || 0,
            currentEnd: row.current_end || 1,
            totalEnds: row.total_ends || 4,
            redScore: row.red_score || 0,
            yellowScore: row.yellow_score || 0,
            hammer: row.hammer || 'yellow',
            endScores: parse(row.end_scores, []),
            fgzProtectedStones: parse(row.fgz_protected_stones, []),
            lastThrowParams: parse(row.last_throw_params, null),
            lastPreThrowStones: parse(row.last_pre_throw_stones, null),
            seq: row.seq || 0,
        });
        if (room.state.phase === 'finished') room.resultRecorded = true;
        // Not stored: stones alternate within an end, so the last thrower is the other team
        if (room.state.lastThrowParams) {
            room.state.lastThrowerTeam = room.state.currentTeam === 'red' ? 'yellow' : 'red';
        }
        rooms.set(gameCode, room);
        // v130: The server restarted in the middle of a throw — re-run it from the
        // stored delivery so the game continues instead of losing the stone.
        if (row.phase === 'throwing' && room.state.lastThrowParams) {
            console.log(`[HYDRATE] Room ${gameCode} was mid-throw — resuming simulation`);
            room.state.lastThrowerTeam = room.state.currentTeam;
            runThrow(room, room.state.currentTeam, room.state.lastThrowParams,
                room.state.lastPreThrowStones || room.state.settledStones);
        }
        return room;
    })().finally(() => hydrating.delete(gameCode));
    hydrating.set(gameCode, p);
    return p;
}

function joinRoom(code, joinerWs) {
    const room = rooms.get(code.toUpperCase());
    if (!room) return { error: 'room_not_found' };

    // v115h: Same user as an existing player (e.g. clicked their own share link) → rejoin
    const joinerSession = playerSessions.get(joinerWs);
    if (joinerSession && joinerSession.userId) {
        for (let i = 0; i < 2; i++) {
            if (seatUserId(room, i) === joinerSession.userId) {
                return { room, sameUser: true, slot: i };
            }
        }
    }

    if (room.players[1] !== null || room.state.phase !== 'waiting') return { error: 'room_full' };

    room.players[1] = joinerWs;
    playerRooms.set(joinerWs, code);
    return { room };
}

async function startGame(room) {
    initFullGameState(room);
    room.state.totalEnds = room.totalEnds; // copy from room-level setting
    room.resultRecorded = false;
    room.pushedKeys = new Set();
    room.seatTokens = [newSeatToken(), newSeatToken()];
    room.seatVisible = [true, true];
    room.inactiveSince = [null, null];
    room.awayNotified = [false, false];
    room.guestDisconnectNotified = [false, false];
    for (const p of room.players) if (p) p.lastMsgAt = Date.now();

    // Cache sessions in the room for resilient lookup
    room.sessions[0] = playerSessions.get(room.players[0]) || room.sessions[0];
    room.sessions[1] = playerSessions.get(room.players[1]) || room.sessions[1];

    // v130: Persist live games between two signed-in players so they survive
    // app switches, server restarts, and can fall back to My Games.
    const redUid = room.sessions[0] && room.sessions[0].userId;
    const yellowUid = room.sessions[1] && room.sessions[1].userId;
    if (!room.persisted && redUid && yellowUid && redUid !== yellowUid && db.isAvailable()) {
        room.redUserId = redUid;
        room.yellowUserId = yellowUid;
        room.persisted = await auth.createLiveGame(room.code, redUid, yellowUid, room.totalEnds);
    }
    bumpSeq(room);
    persistRoom(room);

    // Fetch player info for opponent display
    const redInfo = await getSeatInfo(room, 0);
    const yellowInfo = await getSeatInfo(room, 1);

    for (let idx = 0; idx < 2; idx++) {
        send(room.players[idx], {
            type: 'game_start',
            yourTeam: idx === 0 ? 'red' : 'yellow',
            opponent: idx === 0 ? yellowInfo : redInfo,
            totalEnds: room.totalEnds || 6,
            roomCode: room.code,
            isAsync: room.isAsync,
            seatToken: room.seatTokens[idx],
            opponentOnline: true,
            gameState: buildSnapshot(room, idx),
        });
    }

    // Broadcast in_game presence to friends
    if (redUid) broadcastPresenceToFriends(redUid, 'in_game');
    if (yellowUid) broadcastPresenceToFriends(yellowUid, 'in_game');
}

// ============================================================
// v130: ROOM HELPERS — one place for "who is in this seat",
// snapshots, broadcasting, persistence and rejoin.
// ============================================================
function isOpen(ws) {
    return !!ws && ws.readyState === WebSocket.OPEN;
}

function teamOf(idx) { return idx === 0 ? 'red' : 'yellow'; }
function idxOf(team) { return team === 'red' ? 0 : 1; }

function seatUserId(room, idx) {
    const s = room.sessions[idx];
    if (s && s.userId) return s.userId;
    return (idx === 0 ? room.redUserId : room.yellowUserId) || null;
}

function seatUsername(room, idx) {
    const s = (room.players[idx] && playerSessions.get(room.players[idx])) || room.sessions[idx];
    return s && s.username ? auth.nameOf(s.userId, s.username) : null;
}

// v140: "Brian D. (@brian22) from Canada", for people who may not know each other yet
function introduce(row) {
    const name = auth.publicName(row);
    let from = '';
    try {
        if (row.country) from = ' from ' + (row.country === 'SC' ? 'Scotland' : new Intl.DisplayNames(['en'], { type: 'region' }).of(row.country));
    } catch (_) { /* unknown code */ }
    return (name === row.username ? name : `${name} (@${row.username})`) + from;
}

const PERSON = 'id, username, first_name, last_name, country, rating';
async function getPerson(userId) {
    return (await db.query(`SELECT ${PERSON} FROM users WHERE id = $1`, [userId])).rows[0];
}
const personFields = (row) => ({ username: row.username, name: auth.publicName(row), country: row.country || '' });

// Both players hear that they are friends; the one who asked also gets an alert
function announceFriends(asker, answerer) {
    send(onlineUsers.get(answerer.id), { type: 'friend_request_accepted', userId: asker.id, ...personFields(asker) });
    send(onlineUsers.get(asker.id), { type: 'friend_request_accepted', userId: answerer.id, ...personFields(answerer) });
    sendPushNotification(asker.id, 'You\'re now friends 🤝',
        `${introduce(answerer)} accepted your friend request. Tap to invite them to a game.`, { kind: 'friend', fromUserId: answerer.id });
}

// Seat is "active" = socket open, page visible, and heard from recently.
function isSeatActive(room, idx) {
    const ws = room.players[idx];
    if (!isOpen(ws)) return false;
    if (room.seatVisible[idx] === false) return false;
    return Date.now() - (ws.lastMsgAt || 0) < ACTIVE_WINDOW_MS;
}

function bumpSeq(room) {
    room.state.seq = (room.state.seq || 0) + 1;
    return room.state.seq;
}

function lastShotFields(room) {
    const s = room.state;
    // Mid-throw, clients need the stone being thrown now
    const shot = s.throwInProgress ? null : getLastShot(room);
    return {
        lastThrowParams: shot ? shot.throwParams : s.lastThrowParams,
        lastPreThrowStones: shot ? shot.preThrowStones : s.lastPreThrowStones,
        lastThrowerTeam: (shot ? shot.team : s.lastThrowerTeam) || null,
    };
}

function buildSnapshot(room, idx) {
    const s = room.state;
    return {
        seq: s.seq || 0,
        epoch: SERVER_EPOCH,
        phase: s.phase,
        currentTeam: s.currentTeam,
        settledStones: s.settledStones,
        redThrown: s.redThrown,
        yellowThrown: s.yellowThrown,
        currentEnd: s.currentEnd,
        totalEnds: s.totalEnds,
        redScore: s.redScore,
        yellowScore: s.yellowScore,
        hammer: s.hammer,
        endScores: s.endScores,
        throwInProgress: !!s.throwInProgress,
        liveStones: s.throwInProgress && s.liveStones
            ? s.liveStones.map(st => ({ team: st.team, x: st.x, y: st.y, angle: st.angle, active: st.active, moving: st.moving }))
            : null,
        ...lastShotFields(room),
        mode: room.isAsync ? 'async' : 'live',
        persisted: !!room.persisted, // v132: can be left and resumed from My Games
        opponentOnline: idx === 0 || idx === 1 ? isOpen(room.players[1 - idx]) : undefined,
        opponentActive: idx === 0 || idx === 1 ? isSeatActive(room, 1 - idx) : undefined,
    };
}

function broadcastToRoom(room, msg) {
    for (let i = 0; i < 2; i++) {
        if (isOpen(room.players[i])) send(room.players[i], msg);
    }
}

function persistRoom(room, opts) {
    if (!room.persisted) return Promise.resolve();
    return auth.persistGameState(room.code, room.state, room.redUserId, room.yellowUserId, {
        mode: room.isAsync ? 'async' : 'live',
        isMove: !!(opts && opts.isMove),
    }).catch(err => console.error(`[PERSIST] room ${room.code}:`, err.message));
}

async function getSeatInfo(room, idx) {
    const ws = room.players[idx];
    if (ws) {
        const info = await getPlayerInfo(ws);
        if (info) return info;
    }
    const uid = seatUserId(room, idx);
    if (uid) {
        try {
            const profile = await auth.getProfile(uid);
            if (profile) {
                return {
                    username: profile.username,
                    name: profile.name,
                    rank: profile.rank || auth.getRank(profile.rating || 1200),
                    country: profile.country || '',
                };
            }
        } catch (_) { /* not critical */ }
        const name = seatUsername(room, idx);
        if (name) return { username: name, rank: auth.getRank(1200), country: '' };
    }
    return null;
}

// Put `ws` into seat `slot`, evicting whatever socket was there (a zombie from
// before an app switch, or the same user on another tab/device), then send the
// full authoritative state. Never moves anyone into the other team's seat.
// v132: A player deliberately steps out of a game (My Games button, or jumping
// straight to another game). The game stays; the opponent is told.
function detachSeat(room, idx) {
    const s = room.state;
    room.players[idx] = null;
    room.inactiveSince[idx] = Date.now();
    if (s.throwInProgress && teamOf(idx) === s.currentTeam) s.liveSweepLevel = 'none';
    if (!room.persisted) return;
    // They just saw that it's their turn — don't ping them about it right away
    if (s.phase === 'playing' && !s.throwInProgress && s.currentTeam === teamOf(idx)) {
        markPushed(room, `turn:${s.seq}:${idx}`);
    }
    persistRoom(room);
    if (!room.isAsync && s.phase !== 'finished') convertToAsync(room, idx, 'left');
    else send(room.players[1 - idx], { type: 'opponent_presence', online: false });
}

// v132: Tell players who are connected but NOT in this room that their game
// list changed, so the in-game switcher and My Games stay current.
function nudgeMyGames(room) {
    for (let idx = 0; idx < 2; idx++) {
        const uid = seatUserId(room, idx);
        const sock = uid ? onlineUsers.get(uid) : null;
        if (isOpen(sock) && playerRooms.get(sock) !== room.code) send(sock, { type: 'my_games_changed' });
    }
}

async function rejoinSeat(ws, room, slot, session) {
    const old = room.players[slot];
    if (old && old !== ws) {
        playerRooms.delete(old);
        if (isOpen(old)) send(old, { type: 'seat_taken', code: room.code });
    }
    // Leaving any other room this socket was attached to
    const prevCode = playerRooms.get(ws);
    if (prevCode && prevCode !== room.code) {
        const prevRoom = rooms.get(prevCode);
        if (prevRoom) {
            const pi = getPlayerIndex(prevRoom, ws);
            if (pi !== -1) detachSeat(prevRoom, pi);
        }
    }

    room.players[slot] = ws;
    playerRooms.set(ws, room.code);
    room.seatVisible[slot] = true;
    ws.lastMsgAt = Date.now();
    const sess = session || playerSessions.get(ws) || room.sessions[slot];
    if (sess) {
        room.sessions[slot] = sess;
        if (!playerSessions.get(ws)) playerSessions.set(ws, sess);
        if (sess.userId) onlineUsers.set(sess.userId, ws);
    }
    if (!room.seatTokens[slot]) room.seatTokens[slot] = newSeatToken();
    room.guestDisconnectNotified[slot] = false;

    const team = teamOf(slot);
    const opponentInfo = await getSeatInfo(room, 1 - slot);
    if (room.players[slot] !== ws) return; // replaced again while we awaited

    console.log(`[REJOIN] ${sess ? sess.username : 'guest'} -> room ${room.code} as ${team} seq=${room.state.seq} turn=${room.state.currentTeam} throwing=${room.state.throwInProgress}`);

    send(ws, {
        type: 'reconnected',
        yourTeam: team,
        gameState: buildSnapshot(room, slot),
        opponent: opponentInfo,
        opponentOnline: isOpen(room.players[1 - slot]) || onlineUsers.has(seatUserId(room, 1 - slot)),
        isAsync: room.isAsync,
        roomCode: room.code,
        seatToken: room.seatTokens[slot],
        totalEnds: room.totalEnds,
    });

    const opp = room.players[1 - slot];
    if (isOpen(opp)) {
        const myInfo = await getSeatInfo(room, slot);
        send(opp, { type: 'opponent_reconnected', opponent: myInfo });
        send(opp, { type: 'opponent_presence', online: true });
    }
    room.awayNotified[slot] = false;
    room.inactiveSince[slot] = null;
    if (sess && sess.userId) broadcastPresenceToAsyncOpponents(sess.userId, true);
}

// Attach a signed-in joiner (yellow) to a waiting async game and start it for
// both sides. Shared by join_async_game, join_room fallback and invite accept.
async function attachJoinerToAsyncGame(ws, session, gameCode) {
    const result = await auth.joinAsyncGame(gameCode, session.userId);
    if (result.error) return { error: result.error };

    let room = rooms.get(gameCode);
    if (room) {
        room.yellowUserId = session.userId;
        room.state.phase = 'playing';
    } else {
        room = await hydrateRoom(gameCode);
    }
    if (!room) return { error: 'Game not found' };

    // v138: joining from inside another game steps out of that one first
    const prevRoom = rooms.get(playerRooms.get(ws));
    if (prevRoom && prevRoom !== room) {
        const pi = getPlayerIndex(prevRoom, ws);
        if (pi !== -1) detachSeat(prevRoom, pi);
    }

    room.persisted = true;
    room.isAsync = true;
    room.state.phase = 'playing';
    room.seatTokens = [room.seatTokens[0] || newSeatToken(), newSeatToken()];

    room.players[1] = ws;
    room.sessions[1] = session;
    playerRooms.set(ws, gameCode);
    ws.lastMsgAt = Date.now();
    bumpSeq(room);

    // Find the creator's socket — they may be in the lobby, not attached to the room
    let creatorWs = room.players[0];
    if (!isOpen(creatorWs) && room.redUserId) {
        const uWs = onlineUsers.get(room.redUserId);
        creatorWs = isOpen(uWs) ? uWs : null;
    }

    const yellowInfo = await getSeatInfo(room, 1);
    const redInfo = await getSeatInfo(room, 0);

    send(ws, {
        type: 'game_start', yourTeam: 'yellow', opponent: redInfo,
        opponentOnline: !!creatorWs,
        totalEnds: room.totalEnds || 4, roomCode: gameCode, isAsync: true,
        seatToken: room.seatTokens[1], gameState: buildSnapshot(room, 1),
    });

    if (creatorWs) {
        if (!playerRooms.has(creatorWs) || playerRooms.get(creatorWs) === gameCode) {
            room.players[0] = creatorWs;
            room.sessions[0] = playerSessions.get(creatorWs) || room.sessions[0];
            playerRooms.set(creatorWs, gameCode);
            creatorWs.lastMsgAt = Date.now();
            send(creatorWs, {
                type: 'game_start', yourTeam: 'red', opponent: yellowInfo,
                opponentOnline: true,
                totalEnds: room.totalEnds || 4, roomCode: gameCode, isAsync: true,
                seatToken: room.seatTokens[0], gameState: buildSnapshot(room, 0),
            });
        }
        send(creatorWs, { type: 'invite_accepted', username: auth.nameOf(session.userId, session.username), gameCode });
    }
    if (!isSeatActive(room, 0) && room.redUserId) {
        markPushed(room, 'join');
        sendPushNotification(room.redUserId, 'Game on! 🥌',
            `${auth.nameOf(session.userId, session.username)} joined your game — it's your turn.`, { gameCode, kind: 'turn' });
    }

    persistRoom(room);
    console.log(`[ASYNC] ${session.username} joined game ${gameCode}`);
    return { room };
}

// ============================================================
// v130: TURN NOTIFICATIONS
// ============================================================
function markPushed(room, key) {
    if (room.pushedKeys.has(key)) return false;
    room.pushedKeys.add(key);
    if (room.pushedKeys.size > 200) room.pushedKeys = new Set([...room.pushedKeys].slice(-50));
    return true;
}

function scoreLine(room, idx) {
    const mine = idx === 0 ? room.state.redScore : room.state.yellowScore;
    const theirs = idx === 0 ? room.state.yellowScore : room.state.redScore;
    if (mine > theirs) return `you're up ${mine}–${theirs}`;
    if (mine < theirs) return `you're down ${mine}–${theirs}`;
    return `tied ${mine}–${theirs}`;
}

// Push "your turn" to the seat whose turn it is, if they aren't looking at the
// game right now. Sent at most once per state version.
function maybePushTurn(room) {
    const s = room.state;
    if (s.phase !== 'playing' || s.throwInProgress) return;
    const idx = idxOf(s.currentTeam);
    if (isSeatActive(room, idx)) return;
    const uid = seatUserId(room, idx);
    if (!uid) return;
    if (!markPushed(room, `turn:${s.seq}:${idx}`)) return;
    const oppName = seatUsername(room, 1 - idx) || 'Your opponent';
    const newEnd = (s.redThrown + s.yellowThrown) === 0;
    const title = newEnd ? `New end — you throw first vs ${oppName}` : `Your turn vs ${oppName} 🥌`;
    const body = `End ${s.currentEnd}/${s.totalEnds} · ${scoreLine(room, idx)}`;
    console.log(`[PUSH] turn -> user ${uid} room ${room.code} seq=${s.seq}`);
    sendPushNotification(uid, title, body, { gameCode: room.code, kind: 'turn', seq: s.seq });
}

function pushGameOver(room) {
    for (let idx = 0; idx < 2; idx++) {
        if (isSeatActive(room, idx)) continue;
        const uid = seatUserId(room, idx);
        if (!uid || !markPushed(room, `over:${idx}`)) continue;
        const mine = idx === 0 ? room.state.redScore : room.state.yellowScore;
        const theirs = idx === 0 ? room.state.yellowScore : room.state.redScore;
        const oppName = seatUsername(room, 1 - idx) || 'your opponent';
        const verdict = mine > theirs ? 'You won' : mine < theirs ? 'You lost' : 'Tied';
        sendPushNotification(uid, `Game over vs ${oppName}`, `${verdict} ${mine}–${theirs}`,
            { gameCode: room.code, kind: 'gameover' });
    }
}

function recordRoomResult(room) {
    if (room.resultRecorded) return;
    room.resultRecorded = true;
    const redUserId = seatUserId(room, 0);
    const yellowUserId = seatUserId(room, 1);
    if (!redUserId || !yellowUserId || redUserId === yellowUserId) return;
    count('online_done');
    auth.recordGameResult(redUserId, yellowUserId, room.state.redScore, room.state.yellowScore, room.state.currentEnd)
        .then(ratingResult => {
            if (!ratingResult) return;
            send(room.players[0], { type: 'rating_update', rank: ratingResult.red.rank });
            send(room.players[1], { type: 'rating_update', rank: ratingResult.yellow.rank });
        })
        .catch(err => console.error('Game result recording error:', err));
}

// v130: A live game whose player left becomes a My Games (async) game instead
// of dying. The staying player keeps playing; the absent player is notified.
function convertToAsync(room, awayIdx, reason) {
    if (room.isAsync || !room.persisted) return;
    room.isAsync = true;
    room.convertedFromLive = true;
    persistRoom(room);
    const awayName = seatUsername(room, awayIdx) || 'Your opponent';
    console.log(`[MODE] room ${room.code} live -> async (${reason}, away=${teamOf(awayIdx)})`);
    send(room.players[1 - awayIdx], {
        type: 'game_mode_changed', mode: 'async', reason, awayTeam: teamOf(awayIdx), awayName,
    });
    send(room.players[awayIdx], { type: 'game_mode_changed', mode: 'async', reason, awayTeam: teamOf(awayIdx) });
    const uid = seatUserId(room, awayIdx);
    if (uid && room.state.phase === 'playing' && room.state.currentTeam !== teamOf(awayIdx)) {
        if (markPushed(room, `moved:${awayIdx}:${room.state.seq}`)) {
            const oppName = seatUsername(room, 1 - awayIdx) || 'Your opponent';
            sendPushNotification(uid, `Your game vs ${oppName} is in My Games`,
                `${oppName} is taking their turn — we'll tell you when it's yours.`,
                { gameCode: room.code, kind: 'moved' });
        }
    }
    maybePushTurn(room);
}

function maybeRevertToLive(room) {
    if (!room.isAsync || !room.convertedFromLive) return;
    if (room.state.phase === 'finished') return;
    if (!isSeatActive(room, 0) || !isSeatActive(room, 1)) return;
    room.isAsync = false;
    room.convertedFromLive = false;
    persistRoom(room);
    console.log(`[MODE] room ${room.code} async -> live (both players back)`);
    broadcastToRoom(room, { type: 'game_mode_changed', mode: 'live', reason: 'both_back' });
}

function getPlayerIndex(room, ws) {
    if (room.players[0] === ws) return 0;
    if (room.players[1] === ws) return 1;
    return -1;
}

function getPlayerTeam(room, ws) {
    const idx = getPlayerIndex(room, ws);
    return idx === 0 ? 'red' : idx === 1 ? 'yellow' : null;
}

function getOpponent(room, ws) {
    const idx = getPlayerIndex(room, ws);
    if (idx === -1) return null;
    return room.players[1 - idx];
}

async function getPlayerInfo(ws) {
    let session = playerSessions.get(ws);

    // If no session on this ws, try to find it via the room's stored sessions
    // (handles race conditions where ws reference changes during reconnect)
    if (!session || !session.userId) {
        const code = playerRooms.get(ws);
        const room = code ? rooms.get(code) : null;
        if (room && room.sessions) {
            const idx = getPlayerIndex(room, ws);
            if (idx !== -1 && room.sessions[idx]) {
                session = room.sessions[idx];
                console.log('[getPlayerInfo] Recovered session from room.sessions for slot', idx, session.username);
            }
        }
    }

    if (!session || !session.userId) {
        console.log('[getPlayerInfo] No session for ws — playerSessions has', playerSessions.size, 'entries');
        return null;
    }
    try {
        const profile = await auth.getProfile(session.userId);
        return {
            username: session.username,
            name: profile ? profile.name : session.username,
            rank: profile ? profile.rank : auth.getRank(1200),
            country: profile ? (profile.country || '') : '',
        };
    } catch (e) {
        console.error('getPlayerInfo error:', e.message);
        return { username: session.username, rank: auth.getRank(1200), country: '' };
    }
}

// --------------------------------------------------------
// SERVER-AUTHORITATIVE PHYSICS ENGINE (v112)
// All online game physics run on the server. Clients send
// throw params, server simulates, returns final positions.
// --------------------------------------------------------
const PHYSICS_DT = 1 / 240;
const S_POSITIONS = CurlingPhysics.POSITIONS;
const S_STONE_R = CurlingPhysics.STONE.radius;
const S_HALF_W = CurlingPhysics.SHEET.width / 2;
const S_HOUSE = CurlingPhysics.HOUSE;

// Initialize room game state for a new end or game start
function initRoomGameState(room) {
    room.lastShot = null;
    room.state.settledStones = [];
    room.state.redThrown = 0;
    room.state.yellowThrown = 0;
    room.state.fgzProtectedStones = [];
    room.state.throwInProgress = false;
    room.state.lastThrowParams = null;
    room.state.lastPreThrowStones = null;
}

// Initialize full game state when room is created / game starts
function initFullGameState(room) {
    room.state.currentTeam = 'red';
    room.state.phase = 'playing';
    room.state.currentEnd = 1;
    room.state.redScore = 0;
    room.state.yellowScore = 0;
    room.state.hammer = 'yellow';
    room.state.endScores = [];
    initRoomGameState(room);
}

// Check if a stone is in the Free Guard Zone
function serverIsInFGZ(stone) {
    if (!stone.active) return false;
    const distToTee = Math.sqrt(stone.x * stone.x + (stone.y - S_POSITIONS.farTeeLine) ** 2);
    return stone.y >= S_POSITIONS.farHogLine && distToTee > S_HOUSE.twelveFoot + S_STONE_R;
}

// Snapshot FGZ-protected stones before a throw (5-rock rule)
function serverSnapshotFGZ(room, throwingTeam) {
    const totalThrown = room.state.redThrown + room.state.yellowThrown;
    if (totalThrown > 5) {
        room.state.fgzProtectedStones = [];
        return;
    }
    room.state.fgzProtectedStones = [];
    for (const stone of room.state.settledStones) {
        if (stone.team === throwingTeam) continue; // only protect opponent's stones
        if (serverIsInFGZ(stone)) {
            room.state.fgzProtectedStones.push({ team: stone.team, x: stone.x, y: stone.y });
        }
    }
}

// Check FGZ violations after a throw settles — returns true if violation occurred
function serverCheckFGZViolation(room, settledStones, deliveredStoneIdx) {
    if (room.state.fgzProtectedStones.length === 0) return false;

    let violated = false;
    for (const snap of room.state.fgzProtectedStones) {
        // Check if this protected stone was knocked out of play
        const stillActive = settledStones.find(s =>
            s.active && s.team === snap.team &&
            Math.abs(s.x - snap.x) < 3.0 && Math.abs(s.y - snap.y) < 3.0
        );
        // Also check exact match in case stone didn't move
        const exactMatch = settledStones.find(s =>
            s.active && s.team === snap.team &&
            Math.abs(s.x - snap.x) < 0.001 && Math.abs(s.y - snap.y) < 0.001
        );

        if (!stillActive && !exactMatch) {
            // Stone was removed from play — restore it
            settledStones.push({
                team: snap.team, x: snap.x, y: snap.y,
                vx: 0, vy: 0, omega: 0, angle: 0,
                active: true, moving: false
            });
            violated = true;
        }
    }

    if (violated && deliveredStoneIdx >= 0 && deliveredStoneIdx < settledStones.length) {
        // Remove the thrown stone
        settledStones[deliveredStoneIdx].active = false;
    }

    room.state.fgzProtectedStones = [];
    return violated;
}

// Calculate end score — which team scores and how many points
function serverCalculateEndScore(settledStones) {
    const teeX = 0;
    const teeY = S_POSITIONS.farTeeLine;

    const activeStones = settledStones.filter(s => s.active);
    if (activeStones.length === 0) return { team: null, points: 0 };

    const scored = activeStones.map(s => ({
        team: s.team,
        x: s.x, y: s.y,
        dist: Math.sqrt((s.x - teeX) ** 2 + (s.y - teeY) ** 2),
    })).sort((a, b) => a.dist - b.dist);

    // Only stones within the 12-foot house score
    const inHouse = scored.filter(s => s.dist <= S_HOUSE.twelveFoot + S_STONE_R);
    if (inHouse.length === 0) return { team: null, points: 0 };

    const closestTeam = inHouse[0].team;
    const otherTeamClosest = inHouse.find(s => s.team !== closestTeam);
    const otherDist = otherTeamClosest ? otherTeamClosest.dist : Infinity;

    let points = 0;
    for (const s of inHouse) {
        if (s.team === closestTeam && s.dist < otherDist) {
            points++;
        }
    }

    return { team: closestTeam, points };
}

// Run server-side physics for a throw. Real-time tick loop for live sweeping.
// v130: Crash-proof — a physics error, a stuck simulation (timeout) or the room
// going away all end in exactly one finalize(); nothing can leave a room stuck
// in "throwing" or crash the process.
function runServerPhysics(room, throwParams, throwingTeam, callback) {
    const { aim, weight, spinDir, spinAmount, sweepLevel } = throwParams;

    // Build stone array from current settled stones
    const stones = room.state.settledStones.map(s => ({
        team: s.team, x: s.x, y: s.y,
        vx: 0, vy: 0, omega: 0, angle: 0,
        active: true, moving: false,
        hasHitStone: false, settleTime: 0, fadeOut: undefined,
        _isDelivered: false, _hogViolation: false
    }));

    // Create the new thrown stone
    const speed = CurlingPhysics.weightToSpeed(weight);
    const aimRad = aim * Math.PI / 180;
    const startX = 0;
    const startY = S_POSITIONS.hack + 1.0;
    const vx = speed * Math.sin(aimRad);
    const vy = speed * Math.cos(aimRad);
    const omega = CurlingPhysics.rotationsToAngularVelocity(spinAmount, speed) * spinDir;

    const deliveredIdx = stones.length;
    stones.push({
        team: throwingTeam, x: startX, y: startY,
        vx, vy, omega, angle: 0,
        active: true, moving: true,
        hasHitStone: false, settleTime: 0, fadeOut: undefined,
        _isDelivered: true, _hogViolation: false
    });

    room.state.liveSweepLevel = sweepLevel || 'none';
    room.state.liveStones = stones;
    // v127: Record sweep timeline for accurate opponent replays
    const initSweep = sweepLevel || 'none';
    room.state.sweepTimeline = [{ step: 0, sweeping: initSweep !== 'none', level: initSweep }];
    room.state.simStepCount = 0;

    let stepCount = 0;
    let syncAccumulator = 0;
    let finished = false;
    // v137: paced by the clock so a slow timer can't slow the stone.
    // After a stall it catches up gradually instead of jumping ahead.
    const MAX_STEPS_PER_TICK = Math.ceil(0.1 / PHYSICS_DT * SIM_SPEED);
    let lastTick = Date.now();
    let owed = 0;
    const startedAt = Date.now();

    function checkOOB() {
        for (const stone of stones) {
            if (!stone.active) continue;
            if (stone.y > S_POSITIONS.farBackLine + S_STONE_R && stone.vy > 0) {
                stone.moving = false; stone.active = false; stone.fadeOut = 1.0;
            }
            if (stone.y < S_POSITIONS.hack - 2) {
                stone.moving = false; stone.active = false; stone.fadeOut = 1.0;
            }
            if (Math.abs(stone.x) > S_HALF_W - S_STONE_R) {
                stone.moving = false; stone.active = false; stone.fadeOut = 1.0;
            }
            if (!Number.isFinite(stone.x) || !Number.isFinite(stone.y)) {
                stone.moving = false; stone.active = false;
            }
            // Hog line violation for delivered stone
            if (stone._isDelivered && !stone.moving && (stone.y - S_STONE_R) < S_POSITIONS.farHogLine) {
                if (!stone.hasHitStone) {
                    stone.moving = false; stone.active = false; stone.fadeOut = 1.0;
                    stone._hogViolation = true;
                }
            }
        }
    }

    function finalize(reason) {
        if (finished) return;
        finished = true;
        clearInterval(physicsInterval);
        delete room.state.physicsInterval;
        if (reason !== 'settled') {
            console.error(`[PHYSICS] room ${room.code} finalized early: ${reason}`);
            for (const st of stones) { st.moving = false; st.vx = 0; st.vy = 0; st.omega = 0; }
            checkOOB();
        }

        const delivered = stones[deliveredIdx];
        const hogViolation = delivered ? delivered._hogViolation : false;
        let fgzViolation = false;
        try { fgzViolation = serverCheckFGZViolation(room, stones, deliveredIdx); } catch (e) {
            console.error('[PHYSICS] FGZ check error:', e.message);
        }

        const finalStones = stones
            .filter(s => s.active && Number.isFinite(s.x) && Number.isFinite(s.y))
            .map(s => ({ team: s.team, x: s.x, y: s.y, active: true }));

        delete room.state.liveSweepLevel;
        delete room.state.liveStones;
        delete room.state.simStepCount;

        callback({
            stones: finalStones,
            hogViolation,
            fgzViolation,
            deliveredStoneActive: delivered ? delivered.active : false,
            stepCount,
            reason,
        });
    }

    const physicsInterval = setInterval(() => {
        try {
            if (rooms.get(room.code) !== room) {
                // Room was destroyed/replaced — stop quietly
                finished = true;
                clearInterval(physicsInterval);
                return;
            }
            if (Date.now() - startedAt > THROW_TIMEOUT_MS) {
                finalize('timeout');
                return;
            }

            let anyMoving = false;
            const currentSweep = room.state.liveSweepLevel || 'none';

            const now = Date.now();
            owed += Math.max(0, now - lastTick) / 1000 / PHYSICS_DT * SIM_SPEED;
            lastTick = now;
            const steps = Math.min(Math.floor(owed), MAX_STEPS_PER_TICK);
            if (steps === 0) return;
            owed -= steps;

            for (let i = 0; i < steps; i++) {
                anyMoving = CurlingPhysics.simulate(stones, PHYSICS_DT, currentSweep);
                stepCount++;
                room.state.simStepCount = stepCount; // v127: expose for sweep_change timeline
                checkOOB();
                if (!anyMoving) break;
            }

            if (!anyMoving) {
                finalize('settled');
                return;
            }

            // Broadcast sync occasionally (every 6 ticks ≈ 100ms)
            syncAccumulator++;
            if (syncAccumulator >= 6) {
                syncAccumulator = 0;
                broadcastToRoom(room, {
                    type: 'sync_positions',
                    seq: room.state.seq,
                    stones: stones.map(s => ({
                        team: s.team,
                        active: s.active,
                        x: s.x,
                        y: s.y,
                        angle: s.angle,
                        moving: s.moving
                    }))
                });
            }
        } catch (err) {
            console.error(`[PHYSICS] tick error (room ${room.code}):`, err);
            try { finalize('error'); } catch (e2) { console.error('[PHYSICS] finalize error:', e2); }
        }
    }, 16);

    room.state.physicsInterval = physicsInterval;
}

// v130: Accept a throw: lock, record, persist, simulate. Caller has validated it.
function startThrow(room, team, throwParams, throwId) {
    const s = room.state;
    s.throwInProgress = true;
    s.phase = 'throwing';
    s.lastThrowId = throwId || null;

    // Save pre-throw stone snapshot for replay
    const preThrowStones = s.settledStones.map(st => ({ team: st.team, x: st.x, y: st.y }));
    s.lastPreThrowStones = preThrowStones;
    s.lastThrowParams = throwParams;
    s.lastThrowerTeam = team;

    if (team === 'red') s.redThrown++; else s.yellowThrown++;

    // Snapshot FGZ-protected stones BEFORE physics runs
    serverSnapshotFGZ(room, team);
    bumpSeq(room);
    persistRoom(room, { isMove: true });

    runThrow(room, team, throwParams, preThrowStones);
    return preThrowStones;
}

function runThrow(room, team, throwParams, preThrowStones) {
    const s = room.state;
    s.throwInProgress = true;
    s.phase = 'throwing';
    const throwSeq = s.seq;
    runServerPhysics(room, throwParams, team, (result) => {
        onThrowSettled(room, team, throwParams, preThrowStones, result, throwSeq);
    });
}

// Decide whose turn is next / whether the end (or game) is over.
// Pure state update — the ONLY place the turn advances after a throw.
function advanceTurnAfterSettle(room) {
    const s = room.state;
    if (s.redThrown >= 8 && s.yellowThrown >= 8) {
        const endResult = serverEndOfEnd(room);
        return { endResult, gameOver: endResult.gameOver };
    }
    s.currentTeam = s.currentTeam === 'red' ? 'yellow' : 'red';
    if (s.currentTeam === 'red' && s.redThrown >= 8) s.currentTeam = 'yellow';
    else if (s.currentTeam === 'yellow' && s.yellowThrown >= 8) s.currentTeam = 'red';
    return { endResult: null, gameOver: false };
}

function onThrowSettled(room, team, throwParams, preThrowStones, result, throwSeq) {
    const s = room.state;
    if (rooms.get(room.code) !== room) {
        console.log(`[THROW] Room ${room.code} gone during physics — discarding result`);
        return;
    }
    if (!s.throwInProgress || s.seq !== throwSeq) {
        console.warn(`[THROW] Stale settle ignored (room ${room.code} seq=${s.seq} throwSeq=${throwSeq})`);
        return;
    }

    room.lastShot = {
        throwParams: { ...throwParams, sweepTimeline: s.sweepTimeline || [] },
        preThrowStones, finalStones: result.stones, team,
    };

    // Core state transition — kept small so it cannot half-apply
    s.settledStones = result.stones;
    s.throwInProgress = false;
    s.phase = 'playing';
    let endResult = null;
    let gameOver = false;
    try {
        ({ endResult, gameOver } = advanceTurnAfterSettle(room));
    } catch (err) {
        console.error(`[THROW] advanceTurn error (room ${room.code}):`, err);
    }
    if (gameOver) s.phase = 'finished';
    bumpSeq(room);

    console.log(`[THROW SETTLED] ${team} -> stones=${result.stones.length} hog=${result.hogViolation} fgz=${result.fgzViolation} steps=${result.stepCount} next=${s.currentTeam} seq=${s.seq} (room ${room.code})`);

    // Side effects — each isolated so one failure can't skip the others
    const safe = (label, fn) => { try { fn(); } catch (e) { console.error(`[THROW] ${label} error:`, e); } };

    safe('broadcast', () => {
        broadcastToRoom(room, {
            type: 'throw_result',
            seq: s.seq,
            epoch: SERVER_EPOCH,
            phase: s.phase,
            mode: room.isAsync ? 'async' : 'live',
            stones: s.settledStones,
            endStones: endResult ? result.stones : undefined,
            currentTeam: s.currentTeam,
            redThrown: s.redThrown,
            yellowThrown: s.yellowThrown,
            redScore: s.redScore,
            yellowScore: s.yellowScore,
            currentEnd: s.currentEnd,
            totalEnds: s.totalEnds,
            hammer: s.hammer,
            endScores: s.endScores,
            throwParams,
            splitTime: CurlingPhysics.splitTime(throwParams.weight), // v131
            preThrowStones,
            sweepTimeline: s.sweepTimeline || [],
            hogViolation: result.hogViolation,
            fgzViolation: result.fgzViolation,
            throwerTeam: team,
            endComplete: !!endResult,
            gameOver,
        });
    });
    delete s.sweepTimeline;

    safe('record', () => { if (gameOver) recordRoomResult(room); });
    safe('persist', () => { persistRoom(room, { isMove: true }).finally(() => nudgeMyGames(room)); });
    safe('notify', () => { if (gameOver) pushGameOver(room); else maybePushTurn(room); });
}

// Process end-of-end: score, check for game over, advance
function serverEndOfEnd(room) {
    const result = serverCalculateEndScore(room.state.settledStones);
    room.state.endScores.push(result);

    if (result.team === 'red') {
        room.state.redScore += result.points;
    } else if (result.team === 'yellow') {
        room.state.yellowScore += result.points;
    }

    // Check for game over or extra end
    if (room.state.currentEnd >= room.state.totalEnds) {
        if (room.state.redScore === room.state.yellowScore) {
            // Tied — extra end
            room.state.totalEnds++;
        } else {
            // Game over
            room.state.phase = 'finished';
            return { gameOver: true, result, extraEnd: false };
        }
    }

    // Start next end
    room.state.currentEnd++;

    if (result.team && result.points > 0) {
        // Scoring team goes first (disadvantage); non-scoring team gets hammer
        room.state.currentTeam = result.team;
        room.state.hammer = result.team === 'red' ? 'yellow' : 'red';
    }
    // If blank end (no score), same team keeps hammer, order stays

    // Reset for new end
    room.state.settledStones = [];
    room.state.redThrown = 0;
    room.state.yellowThrown = 0;
    room.state.fgzProtectedStones = [];
    room.state.throwInProgress = false;
    room.state.lastThrowParams = null;
    room.state.lastPreThrowStones = null;
    room.state.lastThrowerTeam = null;

    return { gameOver: false, result, extraEnd: room.state.currentEnd > room.totalEnds };
}

// --------------------------------------------------------
// FRIENDS & PRESENCE HELPERS
// --------------------------------------------------------
function getUserStatus(userId) {
    const ws = onlineUsers.get(userId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return 'offline';
    if (playerRooms.has(ws)) return 'in_game';
    return 'online';
}

async function broadcastPresenceToFriends(userId, status) {
    if (!db.isAvailable()) return;
    try {
        const result = await db.query(
            `SELECT CASE WHEN user_id = $1 THEN friend_id ELSE user_id END AS friend_id
             FROM friendships
             WHERE (user_id = $1 OR friend_id = $1) AND status = 'accepted'`,
            [userId]
        );
        const session = [...playerSessions.entries()].find(([, s]) => s.userId === userId);
        const username = session ? session[1].username : '';
        for (const row of result.rows) {
            const friendWs = onlineUsers.get(row.friend_id);
            if (friendWs && friendWs.readyState === WebSocket.OPEN) {
                send(friendWs, { type: 'friend_presence', userId, username, status });
            }
        }
    } catch (e) {
        console.error('Presence broadcast error:', e.message);
    }
}

// v128: Notify async game opponents about online/offline status changes
async function broadcastPresenceToAsyncOpponents(userId, online) {
    if (!db.isAvailable()) return;
    try {
        const result = await db.query(
            `SELECT CASE WHEN red_user_id = $1 THEN yellow_user_id ELSE red_user_id END AS opponent_id
             FROM async_games
             WHERE (red_user_id = $1 OR yellow_user_id = $1)
               AND phase != 'finished'`,
            [userId]
        );
        for (const row of result.rows) {
            if (!row.opponent_id) continue;
            const oppWs = onlineUsers.get(row.opponent_id);
            if (oppWs && oppWs.readyState === WebSocket.OPEN) {
                // Only the game on their screen shows the dot; the rest is a list update
                const room = rooms.get(playerRooms.get(oppWs));
                const inThisGame = room && [0, 1].some(i => seatUserId(room, i) === userId);
                send(oppWs, inThisGame ? { type: 'opponent_presence', online } : { type: 'my_games_changed' });
            }
        }
    } catch (e) {
        console.error('Async presence broadcast error:', e.message);
    }
}

function cleanupInvitesForUser(userId) {
    for (const [inviteId, invite] of pendingInvites) {
        if (invite.fromUserId === userId) {
            pendingInvites.delete(inviteId);
            const toWs = onlineUsers.get(invite.toUserId);
            if (toWs) send(toWs, { type: 'game_invite_cancelled', inviteId });
        }
        if (invite.toUserId === userId) {
            pendingInvites.delete(inviteId);
            const fromWs = onlineUsers.get(invite.fromUserId);
            if (fromWs) send(fromWs, { type: 'game_invite_denied', inviteId, byUsername: invite.toUsername });
        }
    }
}

// The invite was answered or its game is gone. (My Games lists open invites.)
function forgetInvites(gameCode) {
    for (const [inviteId, inv] of pendingInvites) {
        if (inv.gameCode === gameCode) pendingInvites.delete(inviteId);
    }
}

function removeFromQueue(ws) {
    const idx = matchmakingQueue.indexOf(ws);
    if (idx !== -1) matchmakingQueue.splice(idx, 1);
}

function markUserOffline(userId) {
    onlineUsers.delete(userId);
    cleanupInvitesForUser(userId);
    broadcastPresenceToFriends(userId, 'offline');
    broadcastPresenceToAsyncOpponents(userId, false); // v128
}

// v130: A socket went away. Detach it from its seat (keeping the seat's
// session so the player can rejoin) and let the room watchdog decide what the
// opponent sees and who gets notified. Idempotent: close + error + heartbeat
// may all call this for the same socket.
function cleanupPlayer(ws) {
    if (ws._cleanedUp) return;
    ws._cleanedUp = true;
    removeFromQueue(ws);

    const session = playerSessions.get(ws);
    playerSessions.delete(ws);
    const code = playerRooms.get(ws);
    playerRooms.delete(ws);

    // Only mark the USER offline if this socket is still their current one —
    // a late close from an old socket must not wipe out the new connection.
    const isCurrentSocket = !!(session && session.userId && onlineUsers.get(session.userId) === ws);
    if (isCurrentSocket) markUserOffline(session.userId);

    const room = code ? rooms.get(code) : null;
    if (!room) return;
    const idx = getPlayerIndex(room, ws);
    if (idx === -1) return;

    room.sessions[idx] = session || room.sessions[idx];
    room.players[idx] = null;
    if (!room.inactiveSince[idx]) room.inactiveSince[idx] = Date.now();

    // v115b: The thrower left mid-throw → their sweeping stops
    if (room.state.throwInProgress && teamOf(idx) === room.state.currentTeam) {
        room.state.liveSweepLevel = 'none';
    }
    if (room.persisted) persistRoom(room);
    console.log(`[DISCONNECT] room ${code} seat ${teamOf(idx)} (${session ? session.username : 'guest'})`);
}

// v130: ROOM WATCHDOG — single periodic pass that owns every "someone is away"
// decision: opponent presence, turn push, live→async, guest timeouts, eviction.
function watchRoom(room, now) {
    const s = room.state;
    if (s.phase === 'waiting') return;

    for (let idx = 0; idx < 2; idx++) {
        const active = isSeatActive(room, idx);
        if (active) {
            room.inactiveSince[idx] = null;
            if (room.awayNotified[idx]) {
                room.awayNotified[idx] = false;
                send(room.players[1 - idx], { type: 'opponent_presence', online: true });
            }
            continue;
        }
        if (!room.inactiveSince[idx]) room.inactiveSince[idx] = now;
        const awayFor = now - room.inactiveSince[idx];

        if (s.phase === 'finished') continue;

        if (!room.persisted) {
            // Guest game (no accounts → no push, no My Games): classic grace period
            if (room.players[idx] === null) {
                if (awayFor >= GUEST_GRACE_MS && !room.guestDisconnectNotified[idx]) {
                    room.guestDisconnectNotified[idx] = true;
                    send(room.players[1 - idx], { type: 'opponent_disconnected' });
                }
                if (awayFor >= GUEST_GRACE_MS + GUEST_LEAVE_MS) {
                    const opp = room.players[1 - idx];
                    if (isOpen(opp)) send(opp, { type: 'opponent_left' });
                    destroyRoom(room.code);
                    return;
                }
            }
            continue;
        }

        if (awayFor >= AWAY_NOTIFY_MS && !room.awayNotified[idx]) {
            room.awayNotified[idx] = true;
            send(room.players[1 - idx], { type: 'opponent_presence', online: false });
        }
        if (awayFor >= AWAY_PUSH_MS) maybePushTurn(room);
        if (awayFor >= ABANDON_MS && !room.isAsync && isSeatActive(room, 1 - idx)) {
            convertToAsync(room, idx, 'opponent_away');
        }
    }

    maybeRevertToLive(room);

    // Drop idle persisted rooms from memory (state is safe in the DB)
    if (room.persisted && !s.throwInProgress && !room.players[0] && !room.players[1]) {
        const since = Math.min(room.inactiveSince[0] || now, room.inactiveSince[1] || now);
        if (now - since >= EVICT_MS) {
            persistRoom(room).finally(() => {
                if (rooms.get(room.code) === room && !room.players[0] && !room.players[1]) {
                    rooms.delete(room.code);
                    console.log(`[EVICT] room ${room.code} (both players away)`);
                }
            });
        }
    }
}

const watchdogInterval = setInterval(() => {
    const now = Date.now();
    for (const room of [...rooms.values()]) {
        try { watchRoom(room, now); } catch (e) { console.error(`[WATCHDOG] room ${room.code}:`, e); }
    }
}, WATCHDOG_MS);

function destroyRoom(code) {
    const room = rooms.get(code);
    if (!room) return;

    if (room.state.physicsInterval) clearInterval(room.state.physicsInterval);
    for (let i = 0; i < 2; i++) {
        if (room.players[i]) playerRooms.delete(room.players[i]);
    }
    rooms.delete(code);
}

// --------------------------------------------------------
// MESSAGE HANDLING
// --------------------------------------------------------
function send(ws, data) {
    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(data));
    }
}

// v136: Online games need an account, so a player can always get back in
function requireLogin(ws) {
    if (!db.isAvailable() || playerSessions.get(ws)) return true;
    send(ws, { type: 'auth_error', error: 'Not logged in' });
    return false;
}

// The last stone thrown in a room, whichever player threw it. room.lastShot
// also covers the moments after an end is scored; after a server restart it is
// rebuilt from the saved game.
function getLastShot(room) {
    if (room.lastShot) return room.lastShot;
    const s = room.state;
    if (s.throwInProgress || !s.lastThrowParams || !s.lastPreThrowStones || !s.lastThrowerTeam) return null;
    return { throwParams: s.lastThrowParams, preThrowStones: s.lastPreThrowStones, finalStones: s.settledStones, team: s.lastThrowerTeam };
}

async function handleMessage(ws, message) {
    let data;
    try {
        data = JSON.parse(message);
    } catch {
        return;
    }

    switch (data.type) {
        case 'ping': {
            // v130: pong carries the state version so the client can tell if it missed anything
            const pingCode = playerRooms.get(ws);
            const pingRoom = pingCode ? rooms.get(pingCode) : null;
            if (pingRoom && getPlayerIndex(pingRoom, ws) !== -1) {
                send(ws, {
                    type: 'pong',
                    inRoom: pingRoom.code,
                    seq: pingRoom.state.seq || 0,
                    epoch: SERVER_EPOCH,
                    currentTeam: pingRoom.state.currentTeam,
                    throwInProgress: pingRoom.state.throwInProgress,
                });
            } else {
                send(ws, { type: 'pong', inRoom: null, epoch: SERVER_EPOCH });
            }
            break;
        }

        // v130: Client page visibility (app switched / screen locked / back)
        case 'presence': {
            const code = playerRooms.get(ws);
            const room = code ? rooms.get(code) : null;
            if (!room) break;
            const idx = getPlayerIndex(room, ws);
            if (idx === -1) break;
            room.seatVisible[idx] = data.visible !== false;
            if (room.seatVisible[idx]) {
                watchRoom(room, Date.now());
            } else if (!room.inactiveSince[idx]) {
                room.inactiveSince[idx] = Date.now();
            }
            break;
        }

        // v130: Full authoritative snapshot on demand (tab return, sync button, missed result)
        case 'get_state': {
            const code = playerRooms.get(ws);
            const room = code ? rooms.get(code) : null;
            const idx = room ? getPlayerIndex(room, ws) : -1;
            if (!room || idx === -1) {
                send(ws, { type: 'state', inRoom: false });
                break;
            }
            send(ws, {
                type: 'state',
                inRoom: true,
                roomCode: room.code,
                yourTeam: teamOf(idx),
                isAsync: room.isAsync,
                gameState: buildSnapshot(room, idx),
            });
            break;
        }

        // ---- AUTH ----
        case 'register': {
            const result = await auth.register(data.username, data.password, data.country, data.securityQuestion, data.securityAnswer, data.firstName, data.lastName);
            if (result.error) {
                send(ws, { type: 'auth_error', error: result.error });
            } else {
                count('signup');
                playerSessions.set(ws, { userId: result.userId, username: result.username });
                onlineUsers.set(result.userId, ws);
                broadcastPresenceToFriends(result.userId, 'online');
                broadcastPresenceToAsyncOpponents(result.userId, true); // v128
                const profile = await auth.getProfile(result.userId);
                const rank = profile ? profile.rank : auth.getRank(1200);
                send(ws, { type: 'auth_success', token: result.token, username: result.username, rank });
            }
            break;
        }

        case 'login': {
            const result = await auth.login(data.username, data.password);
            if (result.error) {
                send(ws, { type: 'auth_error', error: result.error });
            } else {
                playerSessions.set(ws, { userId: result.userId, username: result.username });
                onlineUsers.set(result.userId, ws);
                broadcastPresenceToFriends(result.userId, 'online');
                broadcastPresenceToAsyncOpponents(result.userId, true); // v128
                const profile = await auth.getProfile(result.userId);
                const rank = profile ? profile.rank : auth.getRank(1200);
                send(ws, { type: 'auth_success', token: result.token, username: result.username, rank });
            }
            break;
        }

        case 'token_login': {
            let session;
            try {
                session = await auth.getSession(data.token);
            } catch (e) {
                console.error('Token login error:', e.message);
                send(ws, { type: 'game_error', error: 'Could not sign you in just now. Please try again.' });
                break;
            }
            if (!session) {
                send(ws, { type: 'auth_error', error: 'Session expired' });
            } else {
                playerSessions.set(ws, session);
                onlineUsers.set(session.userId, ws);
                // Update room's cached session if this player is in a room
                const roomCode = playerRooms.get(ws);
                if (roomCode) {
                    const room = rooms.get(roomCode);
                    if (room) {
                        const idx = getPlayerIndex(room, ws);
                        if (idx !== -1) room.sessions[idx] = session;
                    }
                }
                broadcastPresenceToFriends(session.userId, 'online');
                broadcastPresenceToAsyncOpponents(session.userId, true); // v128
                const profile = await auth.getProfile(session.userId);
                const rank = profile ? profile.rank : auth.getRank(1200);
                send(ws, { type: 'auth_success', token: data.token, username: session.username, rank });
            }
            break;
        }

        case 'get_profile': {
            const session = playerSessions.get(ws);
            if (!session) {
                send(ws, { type: 'profile_data', profile: null });
                break;
            }
            const profile = await auth.getProfile(session.userId);
            if (profile) profile.isOwner = isOwner(session);
            send(ws, { type: 'profile_data', profile });
            break;
        }

        case 'get_counts': {
            if (!isOwner(playerSessions.get(ws)) || !db.isAvailable()) break;
            try {
                const { rows } = await db.query('SELECT day, event, n FROM daily_counts ORDER BY day DESC LIMIT 300');
                const days = new Map();
                for (const r of rows) {
                    if (!days.has(r.day)) days.set(r.day, { day: r.day, counts: {} });
                    days.get(r.day).counts[r.event] = r.n;
                }
                send(ws, { type: 'counts', days: [...days.values()].slice(0, 30) });
            } catch (e) {
                console.error('Get counts error:', e.message);
            }
            break;
        }

        case 'update_profile': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) { send(ws, { type: 'profile_saved', error: 'Please log in again' }); break; }
            try {
                send(ws, { type: 'profile_saved', ...await auth.updateProfile(session.userId, data.firstName, data.lastName, data.country) });
            } catch (e) {
                console.error('Update profile error:', e.message);
                send(ws, { type: 'profile_saved', error: 'Could not save. Please try again.' });
            }
            break;
        }

        case 'get_leaderboard': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) { send(ws, { type: 'leaderboard', players: [] }); break; }
            try {
                const players = await auth.getLeaderboard(session.userId);
                send(ws, { type: 'leaderboard', players });
            } catch (e) {
                console.error('Leaderboard error:', e.message);
                send(ws, { type: 'leaderboard', players: [] });
            }
            break;
        }

        case 'get_game_history': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) { send(ws, { type: 'game_history', games: [] }); break; }
            try {
                const games = await auth.getGameHistory(session.userId);
                send(ws, { type: 'game_history', games });
            } catch (e) {
                console.error('Game history error:', e.message);
                send(ws, { type: 'game_history', games: [] });
            }
            break;
        }

        // ---- BEST SHOT OF THE WEEK ----
        case 'submit_shot': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) { send(ws, { type: 'shot_submit_result', error: 'Not logged in' }); break; }
            // v136: The shot comes from the server's own record, never the client
            const shotRoom = rooms.get(playerRooms.get(ws));
            const shot = shotRoom && getPlayerIndex(shotRoom, ws) !== -1 ? getLastShot(shotRoom) : null;
            if (!shot) { send(ws, { type: 'shot_submit_result', error: 'No shot yet' }); break; }
            try {
                const { aim, weight, spinDir, spinAmount } = shot.throwParams;
                const shotKey = [shotRoom.code, shot.team, aim, weight, spinDir, spinAmount].join(':').slice(0, 80);
                const throwerId = seatUserId(shotRoom, idxOf(shot.team)) || session.userId;
                const result = await auth.submitShot(throwerId, shot.throwParams, shot.preThrowStones, shot.finalStones, shot.team, session.userId, shotKey);
                send(ws, { type: 'shot_submit_result', ...result });
            } catch (e) {
                console.error('Submit shot error:', e.message);
                send(ws, { type: 'shot_submit_result', error: 'Submission failed' });
            }
            break;
        }

        case 'get_best_shots': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) { send(ws, { type: 'best_shots', shots: [] }); break; }
            try {
                const shots = await auth.getBestShots(session.userId);
                send(ws, { type: 'best_shots', shots });
            } catch (e) {
                console.error('Best shots error:', e.message);
                send(ws, { type: 'best_shots', shots: [] });
            }
            break;
        }

        case 'vote_shot': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) { send(ws, { type: 'vote_shot_result', error: 'Not logged in' }); break; }
            try {
                const result = await auth.voteShot(session.userId, data.shotId);
                send(ws, { type: 'vote_shot_result', ...result, shotId: data.shotId });
            } catch (e) {
                console.error('Vote shot error:', e.message);
                send(ws, { type: 'vote_shot_result', error: 'Vote failed' });
            }
            break;
        }

        // ---- ASYNC MULTIPLAYER (v123) ----
        case 'get_my_games': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) { send(ws, { type: 'my_games', games: [] }); break; }
            try {
                const result = await auth.getMyGames(session.userId);
                // v128: Annotate each game with opponent online status
                for (const game of result) {
                    game.opponentOnline = game.opponentUserId ? onlineUsers.has(game.opponentUserId) : false;
                }
                send(ws, { type: 'my_games', games: result });
            } catch (e) {
                console.error('Get my games error:', e.message);
                send(ws, { type: 'my_games', games: [], error: 'Failed to load games' });
            }
            break;
        }

        case 'create_async_game': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) { send(ws, { type: 'auth_error', error: 'Not logged in' }); break; }
            try {
                const gameCode = await generateUniqueCode();
                const allowedEnds = [4, 6, 8, 10];
                const totalEnds = allowedEnds.includes(data.totalEnds) ? data.totalEnds : 4;
                const created = await auth.createAsyncGame(gameCode, session.userId, totalEnds);
                if (created.error) { send(ws, { type: 'game_error', error: created.error }); break; }
                send(ws, { type: 'async_game_created', code: gameCode });
                console.log(`[ASYNC] Created game ${gameCode} by ${session.username} (${totalEnds} ends)`);
            } catch (e) {
                console.error('Create async game error:', e.message);
                send(ws, { type: 'game_error', error: 'Failed to create game' });
            }
            break;
        }

        // v130: ONE rejoin path for live + async games, page reloads, app switches,
        // push deep-links and server restarts. The seat is identified by the signed-in
        // user or by the secret seatToken — never by "whichever slot is empty".
        case 'resume_game':
        case 'reconnect': {
            const gameCode = (data.code || '').toUpperCase();
            let session = playerSessions.get(ws);
            if (!session && data.authToken) {
                session = await auth.getSession(data.authToken).catch((e) => {
                    console.error('Rejoin session error:', e.message);
                    return null; // the seat token below may still do
                });
                if (session) {
                    playerSessions.set(ws, session);
                    onlineUsers.set(session.userId, ws);
                }
            }
            try {
                let room = rooms.get(gameCode);
                if (!room && db.isAvailable()) room = await hydrateRoom(gameCode);
                if (!room) {
                    send(ws, { type: 'reconnect_failed', reason: 'not_found', code: gameCode });
                    break;
                }

                let slot = -1;
                if (session && session.userId) {
                    if (seatUserId(room, 0) === session.userId) slot = 0;
                    else if (seatUserId(room, 1) === session.userId) slot = 1;
                }
                if (slot === -1 && data.seatToken) {
                    if (room.seatTokens[0] && room.seatTokens[0] === data.seatToken) slot = 0;
                    else if (room.seatTokens[1] && room.seatTokens[1] === data.seatToken) slot = 1;
                }
                if (slot === -1) {
                    console.log(`[REJOIN] refused for room ${gameCode} (no matching user/seat token)`);
                    send(ws, { type: 'reconnect_failed', reason: 'not_your_game', code: gameCode });
                    break;
                }
                await rejoinSeat(ws, room, slot, session);
                watchRoom(room, Date.now());
            } catch (e) {
                console.error('Rejoin error:', e);
                send(ws, { type: 'reconnect_failed', reason: 'error', code: gameCode });
            }
            break;
        }

        case 'join_async_game': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) { send(ws, { type: 'auth_error', error: 'Not logged in' }); break; }
            const gameCode = (data.code || '').toUpperCase();
            try {
                const result = await attachJoinerToAsyncGame(ws, session, gameCode);
                if (result.error) send(ws, { type: 'game_error', error: result.error });
            } catch (e) {
                console.error('Join async game error:', e.message);
                send(ws, { type: 'game_error', error: 'Failed to join game' });
            }
            break;
        }

        case 'leave_current_game': {
            const code = playerRooms.get(ws);
            const room = code ? rooms.get(code) : null;
            playerRooms.delete(ws);
            if (room) {
                const playerIdx = getPlayerIndex(room, ws);
                if (playerIdx !== -1) detachSeat(room, playerIdx);
            }
            send(ws, { type: 'game_left' });
            break;
        }

        case 'cancel_game': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) { send(ws, { type: 'auth_error', error: 'Not logged in' }); break; }
            const cancelCode = (data.code || '').toUpperCase();
            try {
                const result = await auth.cancelGame(cancelCode, session.userId);
                if (result.error) {
                    send(ws, { type: 'game_error', error: result.error });
                    break;
                }
                forgetInvites(cancelCode);
                const invitedWs = onlineUsers.get(result.invitedUserId);
                if (invitedWs) send(invitedWs, { type: 'my_games_changed' });
                // Clean up room from memory if it exists
                const room = rooms.get(cancelCode);
                if (room) {
                    playerRooms.delete(ws);
                    rooms.delete(cancelCode);
                }
                send(ws, { type: 'game_cancelled' });
                console.log(`[ASYNC] ${session.username} cancelled waiting game ${cancelCode}`);
            } catch (e) {
                console.error('Cancel game error:', e.message);
                send(ws, { type: 'game_error', error: 'Failed to cancel game' });
            }
            break;
        }

        // v127b: Decline an async game invite (clear invite from game row)
        case 'decline_invite': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) { send(ws, { type: 'auth_error', error: 'Not logged in' }); break; }
            const declineCode = (data.code || '').toUpperCase();
            try {
                const result = await db.query(
                    "UPDATE async_games SET invited_user_id = NULL, invited_username = NULL WHERE game_code = $1 AND phase = 'waiting' AND invited_user_id = $2 RETURNING *",
                    [declineCode, session.userId]
                );
                if (result.rows.length === 0) {
                    send(ws, { type: 'game_error', error: 'Invite not found' });
                    break;
                }
                send(ws, { type: 'invite_declined' });
                forgetInvites(declineCode); // they can be asked again
                const ownerWs = onlineUsers.get(result.rows[0].red_user_id);
                if (ownerWs) send(ownerWs, { type: 'game_invite_denied', byUsername: auth.nameOf(session.userId, session.username) });
                console.log(`[ASYNC] ${session.username} declined invite for game ${declineCode}`);
            } catch (e) {
                console.error('Decline invite error:', e.message);
                send(ws, { type: 'game_error', error: 'Failed to decline invite' });
            }
            break;
        }

        case 'forfeit_game': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) { send(ws, { type: 'auth_error', error: 'Not logged in' }); break; }
            const gameCode = (data.code || '').toUpperCase();

            try {
                const result = await auth.forfeitGame(gameCode, session.userId);
                if (result.error) {
                    send(ws, { type: 'game_error', error: result.error });
                    break;
                }

                // Clean up room from memory
                const room = rooms.get(gameCode);
                if (room) {
                    room.state.phase = 'finished';
                    room.resultRecorded = true;
                    bumpSeq(room);
                    const playerIdx = getPlayerIndex(room, ws);
                    const opponent = getOpponent(room, ws);
                    if (opponent && opponent.readyState === WebSocket.OPEN) {
                        send(opponent, { type: 'opponent_forfeited', username: auth.nameOf(session.userId, session.username), gameCode });
                        playerRooms.delete(opponent);
                    }
                    if (playerIdx !== -1) room.players[playerIdx] = null;
                    playerRooms.delete(ws);
                    rooms.delete(gameCode);
                    nudgeMyGames(room);
                }

                // Push notify opponent if offline
                if (result.opponentId) {
                    sendPushNotification(result.opponentId, "Game Forfeited",
                        `${auth.nameOf(session.userId, session.username)} forfeited. You win!`);
                }

                send(ws, { type: 'game_forfeited' });
                console.log(`[ASYNC] ${session.username} forfeited game ${gameCode}`);
            } catch (e) {
                console.error('Forfeit game error:', e.message);
                send(ws, { type: 'game_error', error: 'Failed to forfeit game' });
            }
            break;
        }

        case 'get_security_question': {
            const result = await auth.getSecurityQuestion(data.username);
            if (result.error) {
                send(ws, { type: 'auth_error', error: result.error });
            } else {
                send(ws, { type: 'security_question', question: result.question });
            }
            break;
        }

        case 'reset_password': {
            const result = await auth.resetPassword(data.username, data.answer, data.newPassword);
            if (result.error) {
                send(ws, { type: 'auth_error', error: result.error });
            } else {
                send(ws, { type: 'password_reset_success' });
            }
            break;
        }

        // ---- GOOGLE SIGN-IN ----
        case 'get_google_client_id': {
            send(ws, { type: 'google_client_id', clientId: process.env.GOOGLE_CLIENT_ID || null });
            break;
        }

        case 'google_login': {
            if (!process.env.GOOGLE_CLIENT_ID) {
                send(ws, { type: 'auth_error', error: 'Google Sign-In not configured' });
                break;
            }
            try {
                const tokenInfo = await verifyGoogleToken(data.credential);
                const result = await auth.googleLogin(tokenInfo.googleId);
                if (result.error) {
                    send(ws, { type: 'auth_error', error: result.error });
                } else if (result.needsUsername) {
                    send(ws, { type: 'google_needs_username', name: tokenInfo.name, firstName: tokenInfo.firstName, lastName: tokenInfo.lastName });
                } else {
                    playerSessions.set(ws, { userId: result.userId, username: result.username });
                    onlineUsers.set(result.userId, ws);
                    broadcastPresenceToFriends(result.userId, 'online');
                    broadcastPresenceToAsyncOpponents(result.userId, true); // v128
                    const profile = await auth.getProfile(result.userId);
                    const rank = profile ? profile.rank : auth.getRank(1200);
                    send(ws, { type: 'auth_success', token: result.token, username: result.username, rank });
                }
            } catch (e) {
                console.error('Google login error:', e.message);
                send(ws, { type: 'auth_error', error: 'Google verification failed' });
            }
            break;
        }

        case 'google_register': {
            if (!process.env.GOOGLE_CLIENT_ID) {
                send(ws, { type: 'auth_error', error: 'Google Sign-In not configured' });
                break;
            }
            try {
                const tokenInfo = await verifyGoogleToken(data.credential);
                const result = await auth.googleRegister(tokenInfo.googleId, data.username, data.country, data.firstName || tokenInfo.firstName, data.firstName ? data.lastName : tokenInfo.lastName);
                if (result.error) {
                    send(ws, { type: 'auth_error', error: result.error });
                } else {
                    count('signup');
                    playerSessions.set(ws, { userId: result.userId, username: result.username });
                    onlineUsers.set(result.userId, ws);
                    broadcastPresenceToFriends(result.userId, 'online');
                    broadcastPresenceToAsyncOpponents(result.userId, true); // v128
                    const profile = await auth.getProfile(result.userId);
                    const rank = profile ? profile.rank : auth.getRank(1200);
                    send(ws, { type: 'auth_success', token: result.token, username: result.username, rank });
                }
            } catch (e) {
                console.error('Google register error:', e.message);
                send(ws, { type: 'auth_error', error: 'Google verification failed' });
            }
            break;
        }

        // ---- PUSH NOTIFICATIONS ----
        case 'get_vapid_key': {
            send(ws, { type: 'vapid_key', key: process.env.VAPID_PUBLIC_KEY || null });
            break;
        }

        case 'push_subscribe': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable() || !data.subscription) break;
            const { endpoint, keys } = data.subscription;
            try {
                await db.query(
                    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
                     VALUES ($1, $2, $3, $4)
                     ON CONFLICT (endpoint) DO UPDATE SET user_id = $1, p256dh = $3, auth = $4`,
                    [session.userId, endpoint, keys.p256dh, keys.auth]
                );
            } catch (e) {
                console.error('Push subscribe error:', e.message);
            }
            break;
        }

        case 'push_unsubscribe': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) break;
            try {
                await db.query(
                    'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2',
                    [session.userId, data.endpoint]
                );
            } catch (e) {
                console.error('Push unsubscribe error:', e.message);
            }
            break;
        }

        // ---- USER SEARCH ----
        case 'search_users': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) { send(ws, { type: 'search_results', results: [] }); break; }
            const query = (data.query || '').trim();
            if (!query || query.length < 1) { send(ws, { type: 'search_results', results: [] }); break; }
            try {
                const results = await auth.searchUsers(query, session.userId);
                send(ws, { type: 'search_results', results });
            } catch (e) {
                console.error('Search users error:', e.message);
                send(ws, { type: 'search_results', results: [] });
            }
            break;
        }

        // ---- FRIENDS ----
        case 'send_friend_request': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) { send(ws, { type: 'friend_request_error', error: 'Must be logged in' }); break; }
            const targetName = String(data.username || '').trim().replace(/^@/, '').toLowerCase();
            if (!targetName) { send(ws, { type: 'friend_request_error', error: 'Username required' }); break; }
            if (targetName === session.username) { send(ws, { type: 'friend_request_error', error: 'Cannot add yourself' }); break; }
            try {
                const userResult = await db.query(`SELECT ${PERSON} FROM users WHERE username = $1`, [targetName]);
                if (userResult.rows.length === 0) { send(ws, { type: 'friend_request_error', error: 'User not found' }); break; }
                const target = userResult.rows[0];
                const me = await getPerson(session.userId);
                // Check existing friendship
                const existing = await db.query(
                    'SELECT * FROM friendships WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)',
                    [session.userId, target.id]
                );
                if (existing.rows.length > 0) {
                    const row = existing.rows[0];
                    if (row.status === 'accepted') { send(ws, { type: 'friend_request_error', error: 'Already friends' }); break; }
                    // Check if this is a mutual request (they sent to us)
                    if (row.user_id === target.id && row.friend_id === session.userId && row.status === 'pending') {
                        // Auto-accept
                        await db.query('UPDATE friendships SET status = $1 WHERE id = $2', ['accepted', row.id]);
                        announceFriends(target, me);
                        break;
                    }
                    send(ws, { type: 'friend_request_error', error: 'Request already pending' }); break;
                }
                await db.query('INSERT INTO friendships (user_id, friend_id, status) VALUES ($1, $2, $3)', [session.userId, target.id, 'pending']);
                send(ws, { type: 'friend_request_sent', ...personFields(target) });
                const targetWs = onlineUsers.get(target.id);
                if (targetWs) send(targetWs, { type: 'friend_request_received', fromUserId: session.userId, ...personFields(me) });
                sendPushNotification(target.id, 'New friend request 🤝',
                    `${introduce(me)} wants to be your friend. Tap to answer.`, { kind: 'friend', fromUserId: session.userId });
            } catch (e) {
                console.error('Friend request error:', e.message);
                send(ws, { type: 'friend_request_error', error: 'Failed to send request' });
            }
            break;
        }

        case 'accept_friend_request': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) break;
            try {
                const result = await db.query(
                    'UPDATE friendships SET status = $1 WHERE user_id = $2 AND friend_id = $3 AND status = $4 RETURNING user_id',
                    ['accepted', data.fromUserId, session.userId, 'pending']
                );
                if (result.rows.length === 0) break;
                announceFriends(await getPerson(data.fromUserId), await getPerson(session.userId));
            } catch (e) {
                console.error('Accept friend request error:', e.message);
            }
            break;
        }

        case 'deny_friend_request': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) break;
            try {
                await db.query(
                    'DELETE FROM friendships WHERE user_id = $1 AND friend_id = $2 AND status = $3',
                    [data.fromUserId, session.userId, 'pending']
                );
                send(ws, { type: 'friend_request_denied', userId: data.fromUserId });
            } catch (e) {
                console.error('Deny friend request error:', e.message);
            }
            break;
        }

        case 'remove_friend': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) break;
            try {
                await db.query(
                    'DELETE FROM friendships WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)',
                    [session.userId, data.friendId]
                );
                send(ws, { type: 'friend_removed', userId: data.friendId });
                const friendWs = onlineUsers.get(data.friendId);
                if (friendWs) send(friendWs, { type: 'friend_removed', userId: session.userId });
                // Clean up any pending invites between them
                for (const [inviteId, invite] of pendingInvites) {
                    if ((invite.fromUserId === session.userId && invite.toUserId === data.friendId) ||
                        (invite.fromUserId === data.friendId && invite.toUserId === session.userId)) {
                        pendingInvites.delete(inviteId);
                    }
                }
            } catch (e) {
                console.error('Remove friend error:', e.message);
            }
            break;
        }

        case 'get_friends_list': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) { send(ws, { type: 'friends_list', friends: [] }); break; }
            try {
                const result = await db.query(
                    `SELECT u.id, u.username, u.first_name, u.last_name, u.country, u.rating
                     FROM friendships f
                     JOIN users u ON u.id = CASE WHEN f.user_id = $1 THEN f.friend_id ELSE f.user_id END
                     WHERE (f.user_id = $1 OR f.friend_id = $1) AND f.status = 'accepted'
                     ORDER BY u.username`,
                    [session.userId]
                );
                const friends = result.rows.map(row => ({
                    userId: row.id,
                    ...personFields(row),
                    rank: auth.getRank(row.rating),
                    status: getUserStatus(row.id),
                }));
                send(ws, { type: 'friends_list', friends });
            } catch (e) {
                console.error('Get friends list error:', e.message);
                send(ws, { type: 'friends_list', friends: [] });
            }
            break;
        }

        case 'get_pending_requests': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) { send(ws, { type: 'pending_requests', incoming: [], outgoing: [] }); break; }
            try {
                const incoming = await db.query(
                    `SELECT u.id, u.username, u.first_name, u.last_name, u.country, u.rating FROM friendships f
                     JOIN users u ON u.id = f.user_id
                     WHERE f.friend_id = $1 AND f.status = 'pending'
                     ORDER BY f.created_at DESC`,
                    [session.userId]
                );
                const outgoing = await db.query(
                    `SELECT u.id, u.username, u.first_name, u.last_name, u.country FROM friendships f
                     JOIN users u ON u.id = f.friend_id
                     WHERE f.user_id = $1 AND f.status = 'pending'
                     ORDER BY f.created_at DESC`,
                    [session.userId]
                );
                send(ws, {
                    type: 'pending_requests',
                    incoming: incoming.rows.map(r => ({ id: r.id, ...personFields(r), rank: auth.getRank(r.rating) })),
                    outgoing: outgoing.rows.map(r => ({ id: r.id, ...personFields(r) })),
                });
            } catch (e) {
                console.error('Get pending requests error:', e.message);
                send(ws, { type: 'pending_requests', incoming: [], outgoing: [] });
            }
            break;
        }

        // ---- GAME INVITES ----
        case 'send_game_invite': {
            const session = playerSessions.get(ws);
            if (!session) { send(ws, { type: 'game_invite_error', error: 'Must be logged in' }); break; }
            const asyncCode = data.gameCode || null;

            // v124: For real-time invites, sender can't be in a game. For async, skip this check.
            if (!asyncCode && playerRooms.has(ws)) { send(ws, { type: 'game_invite_error', error: 'You are already in a game' }); break; }

            // v124: Validate async game code if provided
            if (asyncCode && db.isAvailable()) {
                try {
                    const gameRow = await auth.loadGameState(asyncCode);
                    if (!gameRow || gameRow.phase !== 'waiting' || gameRow.red_user_id !== session.userId) {
                        send(ws, { type: 'game_invite_error', error: 'Invalid or already-joined game' }); break;
                    }
                } catch (e) {
                    send(ws, { type: 'game_invite_error', error: 'Could not verify game' }); break;
                }
            }

            const toUserId = data.toUserId;
            const toWs = onlineUsers.get(toUserId);

            // v124: For real-time invites, target must be online & not in game. For async, allow offline.
            if (!asyncCode) {
                if (!toWs || toWs.readyState !== WebSocket.OPEN) { send(ws, { type: 'game_invite_error', error: 'Player is offline' }); break; }
                if (playerRooms.has(toWs)) { send(ws, { type: 'game_invite_error', error: 'Player is in a game' }); break; }
            }

            // Check for duplicate invite
            let isDuplicate = false;
            for (const [, inv] of pendingInvites) {
                if (inv.fromUserId === session.userId && inv.toUserId === toUserId && (inv.gameCode || null) === asyncCode) {
                    send(ws, { type: 'game_invite_error', error: 'Invite already sent' });
                    isDuplicate = true;
                    break;
                }
            }
            if (isDuplicate) break;

            // Check for mutual invite (they already invited us) — only for real-time (no gameCode)
            let mutualHandled = false;
            if (!asyncCode) {
                for (const [existingId, inv] of pendingInvites) {
                    if (inv.fromUserId === toUserId && inv.toUserId === session.userId && !inv.gameCode) {
                        // Mutual invite — start game immediately
                        pendingInvites.delete(existingId);
                        cleanupInvitesForUser(session.userId);
                        cleanupInvitesForUser(toUserId);
                        const [red, yellow] = Math.random() < 0.5 ? [ws, toWs] : [toWs, ws];
                        const room = createRoom(red, undefined, await generateUniqueCode());
                        room.players[1] = yellow;
                        playerRooms.set(yellow, room.code);
                        await startGame(room);
                        mutualHandled = true;
                        break;
                    }
                }
            }
            if (mutualHandled) break;

            // Get target username and create invite
            try {
                const target = await getPerson(toUserId);
                const toUsername = target ? target.username : '';
                const inviteId = uuidv4();
                pendingInvites.set(inviteId, {
                    fromUserId: session.userId, fromUsername: session.username,
                    toUserId, toUsername, fromWs: ws, createdAt: Date.now(),
                    gameCode: asyncCode    // v124: async game code
                });
                // v127b: Store invited user info so invite shows in their My Games
                if (asyncCode) {
                    // Stored before anyone is told, so it is there when they look
                    await db.query(
                        'UPDATE async_games SET invited_username = $1, invited_user_id = $2 WHERE game_code = $3 AND phase = $4',
                        [toUsername, toUserId, asyncCode, 'waiting']
                    );
                }
                send(ws, { type: 'game_invite_sent', inviteId, toUsername: target ? auth.publicName(target) : '' });

                // Get sender's rank for the invite display
                const profile = await auth.getProfile(session.userId);
                const fromRank = profile ? profile.rank : auth.getRank(1200);

                // v124: Send to target if online
                if (toWs && toWs.readyState === WebSocket.OPEN) {
                    send(toWs, { type: 'game_invite_received', inviteId, fromUserId: session.userId, fromUsername: auth.nameOf(session.userId, session.username), fromRank, gameCode: asyncCode });
                }

                // Push notify
                sendPushNotification(toUserId, `${auth.nameOf(session.userId, session.username)} wants to play`,
                    'Tap to start your curling game.', asyncCode ? { gameCode: asyncCode, kind: 'invite' } : undefined);
            } catch (e) {
                console.error('Send game invite error:', e.message);
                send(ws, { type: 'game_invite_error', error: 'Failed to send invite' });
            }
            break;
        }

        case 'accept_game_invite': {
            const session = playerSessions.get(ws);
            if (!session) break;
            const invite = pendingInvites.get(data.inviteId);
            if (!invite) { send(ws, { type: 'game_invite_error', error: 'Invite no longer valid' }); break; }
            if (invite.toUserId !== session.userId) break;

            // v124: Async game invite — join existing game instead of creating new room
            if (invite.gameCode) {
                pendingInvites.delete(data.inviteId);
                try {
                    const r = await attachJoinerToAsyncGame(ws, session, invite.gameCode);
                    if (r.error) send(ws, { type: 'game_invite_error', error: r.error });
                } catch (e) {
                    console.error('[ASYNC] Accept invite error:', e.message);
                    send(ws, { type: 'game_invite_error', error: 'Failed to join game' });
                }
                break;
            }

            // Real-time invite accept — existing logic
            const fromWs = onlineUsers.get(invite.fromUserId);
            if (!fromWs || fromWs.readyState !== WebSocket.OPEN) {
                pendingInvites.delete(data.inviteId);
                send(ws, { type: 'game_invite_error', error: 'Player went offline' });
                break;
            }
            if (playerRooms.has(fromWs)) {
                pendingInvites.delete(data.inviteId);
                send(ws, { type: 'game_invite_error', error: 'Player is now in a game' });
                break;
            }
            if (playerRooms.has(ws)) {
                send(ws, { type: 'game_invite_error', error: 'You are already in a game' });
                break;
            }
            // Clean up all invites for both players
            pendingInvites.delete(data.inviteId);
            cleanupInvitesForUser(session.userId);
            cleanupInvitesForUser(invite.fromUserId);
            // Create game — randomly assign teams
            const [red, yellow] = Math.random() < 0.5 ? [fromWs, ws] : [ws, fromWs];
            const room = createRoom(red, undefined, await generateUniqueCode());
            room.players[1] = yellow;
            playerRooms.set(yellow, room.code);
            await startGame(room);
            break;
        }

        case 'deny_game_invite': {
            const session = playerSessions.get(ws);
            if (!session) break;
            const invite = pendingInvites.get(data.inviteId);
            if (!invite) break;
            pendingInvites.delete(data.inviteId);
            const fromWs = onlineUsers.get(invite.fromUserId);
            if (fromWs) send(fromWs, { type: 'game_invite_denied', inviteId: data.inviteId, byUsername: auth.nameOf(session.userId, session.username) });
            break;
        }

        case 'cancel_game_invite': {
            const session = playerSessions.get(ws);
            if (!session) break;
            const invite = pendingInvites.get(data.inviteId);
            if (!invite || invite.fromUserId !== session.userId) break;
            pendingInvites.delete(data.inviteId);
            const toWs = onlineUsers.get(invite.toUserId);
            if (toWs) send(toWs, { type: 'game_invite_cancelled', inviteId: data.inviteId });
            break;
        }

        // ---- LOBBY ----
        case 'create_room': {
            if (!requireLogin(ws)) break;
            const room = createRoom(ws, data.totalEnds, await generateUniqueCode());
            send(ws, { type: 'room_created', code: room.code });
            break;
        }

        case 'join_room': {
            if (!requireLogin(ws)) break;
            const code = (data.code || '').toUpperCase();
            const result = joinRoom(code, ws);
            if (result.error) {
                // v123b: Not a live room — maybe it's a waiting async game in the DB
                if (result.error === 'room_not_found' && db.isAvailable()) {
                    const session = playerSessions.get(ws);
                    if (session && session.userId) {
                        try {
                            const row = await auth.loadGameState(code);
                            if (row && row.phase === 'waiting') {
                                const r = await attachJoinerToAsyncGame(ws, session, code);
                                if (!r.error) break;
                                send(ws, { type: 'game_error', error: r.error });
                                break;
                            }
                            if (row && (row.red_user_id === session.userId || row.yellow_user_id === session.userId)) {
                                // It's one of my games — rejoin it
                                const room = await hydrateRoom(code);
                                if (room) {
                                    await rejoinSeat(ws, room, row.red_user_id === session.userId ? 0 : 1, session);
                                    break;
                                }
                            }
                        } catch (e) {
                            console.error('[ASYNC] join_room DB fallback error:', e.message);
                        }
                    }
                }
                send(ws, { type: result.error, code });
            } else if (result.sameUser) {
                // v115h: Same user rejoining (clicked their own invite link)
                console.log('[JOIN] Same user rejoining room ' + code + ' as ' + teamOf(result.slot));
                await rejoinSeat(ws, result.room, result.slot, playerSessions.get(ws));
            } else {
                send(ws, { type: 'room_joined', code });
                await startGame(result.room);
            }
            break;
        }

        case 'join_queue': {
            if (!requireLogin(ws)) break;
            removeFromQueue(ws);
            matchmakingQueue.push(ws);
            send(ws, { type: 'queue_waiting' });

            // Try to match
            while (matchmakingQueue.length >= 2) {
                const p1 = matchmakingQueue.shift();
                const p2 = matchmakingQueue.shift();

                // Verify both still connected
                if (p1.readyState !== WebSocket.OPEN) {
                    if (p2.readyState === WebSocket.OPEN) matchmakingQueue.unshift(p2);
                    continue;
                }
                if (p2.readyState !== WebSocket.OPEN) {
                    matchmakingQueue.unshift(p1);
                    continue;
                }

                // Verify both have sessions (logged in)
                const s1 = playerSessions.get(p1);
                const s2 = playerSessions.get(p2);
                if (!s1 || !s1.userId) {
                    send(p1, { type: 'auth_error', error: 'Session expired' });
                    matchmakingQueue.unshift(p2);
                    continue;
                }
                if (!s2 || !s2.userId) {
                    send(p2, { type: 'auth_error', error: 'Session expired' });
                    matchmakingQueue.unshift(p1);
                    continue;
                }

                // Randomly assign teams
                const [red, yellow] = Math.random() < 0.5 ? [p1, p2] : [p2, p1];
                const room = createRoom(red, undefined, await generateUniqueCode());
                room.players[1] = yellow;
                playerRooms.set(yellow, room.code);
                await startGame(room);
            }
            break;
        }

        case 'leave_queue': {
            removeFromQueue(ws);
            break;
        }

        // ---- GAMEPLAY ----
        // ============================================================
        // v112: SERVER-AUTHORITATIVE THROW HANDLER
        // Server receives throw params, runs physics, sends results
        // to BOTH players. No more client-side physics for online.
        // ============================================================
        case 'throw': {
            const code = playerRooms.get(ws);
            const room = code ? rooms.get(code) : null;
            if (!room) {
                send(ws, { type: 'throw_rejected', reason: code ? 'room_gone' : 'not_in_room' });
                return;
            }
            const idx = getPlayerIndex(room, ws);
            const team = idx === -1 ? null : teamOf(idx);
            const s = room.state;
            const reject = (reason) => {
                console.log(`[THROW REJECTED] ${reason} team=${team} turn=${s.currentTeam} phase=${s.phase} (room ${code})`);
                send(ws, {
                    type: 'throw_rejected', reason, serverCurrentTeam: s.currentTeam,
                    gameState: idx === -1 ? undefined : buildSnapshot(room, idx),
                });
            };

            // v130: Idempotent retry — same throwId we already accepted
            if (data.throwId && s.lastThrowId === data.throwId) {
                if (s.throwInProgress) send(ws, { type: 'throw_ack', throwId: data.throwId, seq: s.seq });
                else send(ws, { type: 'state', inRoom: true, roomCode: room.code, yourTeam: team, isAsync: room.isAsync, gameState: buildSnapshot(room, idx) });
                return;
            }
            if (idx === -1) return reject('not_in_room');
            if (s.phase !== 'playing') return reject(s.phase === 'throwing' ? 'throw_in_progress' : 'game_not_active');
            if (s.throwInProgress) return reject('throw_in_progress');
            if (team !== s.currentTeam) return reject('not_your_turn');
            const thrownByTeam = team === 'red' ? s.redThrown : s.yellowThrown;
            if (thrownByTeam >= 8) return reject('no_stones_left');

            // v130: Validate + clamp inputs (NaN / huge values could hang physics)
            const num = (v) => (typeof v === 'number' && Number.isFinite(v)) ? v : NaN;
            const aim = num(data.aim), weight = num(data.weight), spinAmount = num(data.spinAmount);
            const spinDir = data.spinDir === 1 || data.spinDir === -1 ? data.spinDir : NaN;
            if ([aim, weight, spinAmount, spinDir].some(Number.isNaN)) return reject('invalid_params');
            const level = ['none', 'light', 'hard'].includes(data.sweepLevel) ? data.sweepLevel : 'none';
            const throwParams = {
                aim: Math.max(-6, Math.min(6, aim)),
                weight: Math.max(0, Math.min(100, weight)),
                spinDir,
                spinAmount: Math.max(0, Math.min(6, spinAmount)),
                sweepLevel: level,
            };

            const preThrowStones = startThrow(room, team, throwParams, data.throwId);
            console.log(`[THROW OK] ${team} aim=${throwParams.aim} weight=${throwParams.weight} R${s.redThrown}/Y${s.yellowThrown} seq=${s.seq} (room ${code})`);

            send(ws, { type: 'throw_ack', throwId: data.throwId || null, seq: s.seq });
            const opponent = room.players[1 - idx];
            if (isOpen(opponent)) {
                send(opponent, { type: 'opponent_throw_started', throwParams, seq: s.seq, preThrowStones });
            }
            break;
        }

        case 'sweep_change': {
            const code = playerRooms.get(ws);
            if (!code) break;
            const room = rooms.get(code);
            if (!room || !room.state.throwInProgress) break;
            if (!['none', 'light', 'hard'].includes(data.level)) break;

            const team = getPlayerTeam(room, ws);
            // v115b: Only the THROWING team can sweep their own stone
            if (team === room.state.currentTeam) {
                room.state.liveSweepLevel = data.level;
                // v127: Record in sweep timeline for replay
                if (room.state.sweepTimeline) {
                    room.state.sweepTimeline.push({
                        step: room.state.simStepCount || 0,
                        sweeping: data.level !== 'none',
                        level: data.level
                    });
                }
                const opp = getOpponent(room, ws);
                if (isOpen(opp)) send(opp, { type: 'opponent_sweep_change', level: data.level });
            }
            break;
        }

        // Keep stone_positions and old sweep actions as no-ops to avoid errors 
        // if old clients send them
        case 'sweep_start':
        case 'sweep_stop':
        case 'stone_positions': {
            break;
        }

        case 'chat_message': {
            const allowedMessages = ['Good shot!', 'Nice!', 'Good game!', 'Good luck!', 'Thanks!'];
            if (!allowedMessages.includes(data.text)) break;
            if (Date.now() - (ws.lastChatAt || 0) < 1000) break; // no flooding
            ws.lastChatAt = Date.now();
            const code = playerRooms.get(ws);
            if (!code) break;
            const room = rooms.get(code);
            if (!room) break;
            const session = playerSessions.get(ws);
            const myIdx = getPlayerIndex(room, ws);
            if (myIdx === -1) break;
            const oppIdx = 1 - myIdx;
            const oppUserId = seatUserId(room, oppIdx);
            // v139: Saved first, so it is there whenever they look
            if (session && oppUserId && db.isAvailable()) {
                try {
                    await auth.saveMessage(code, session.userId, oppUserId, data.text);
                } catch (e) {
                    console.error('Save message error:', e.message);
                }
            }
            // In this game, in another one or on the home screen: they see it now
            const inGame = room.players[oppIdx];
            const opponent = isOpen(inGame) ? inGame : onlineUsers.get(oppUserId);
            send(opponent, { type: 'chat_message', text: data.text, from: session ? auth.nameOf(session.userId, session.username) : 'Opponent', gameCode: code });
            if (opponent !== inGame) send(opponent, { type: 'my_games_changed' });
            // v136: Away? Then the message arrives as a notification
            if (session && !isSeatActive(room, oppIdx)) {
                sendPushNotification(oppUserId, auth.nameOf(session.userId, session.username), data.text, { gameCode: room.code, kind: 'chat' });
            }
            break;
        }

        // v139: Who sent this link? Asked before the friend has an account.
        case 'get_invite': {
            const code = String(data.code || '').toUpperCase();
            if (!db.isAvailable()) break;
            const game = await auth.loadGameState(code);
            // Only an open invite tells a name
            const host = game && game.phase === 'waiting' ? await auth.getProfile(game.red_user_id) : null;
            send(ws, { type: 'invite_info', code, found: !!game, from: host ? host.name : null });
            break;
        }

        case 'get_messages':
        case 'read_messages': {
            const session = playerSessions.get(ws);
            if (!session || !db.isAvailable()) break;
            const code = String(data.code || '').toUpperCase();
            try {
                if (data.type === 'read_messages') await auth.markMessagesRead(code, session.userId);
                else send(ws, { type: 'messages', code, messages: await auth.getMessages(code, session.userId) });
            } catch (e) {
                console.error('Messages error:', e.message);
            }
            break;
        }

        case 'turn_complete': {
            // Turn switching now happens atomically when the throw is relayed.
            // This message is kept for backward compatibility but is a no-op.
            break;
        }

        // v112: game_state_sync, end_transition, throw_settled — REMOVED
        // Server is now authoritative for all game state. These messages
        // are no longer needed. Kept as no-ops for backward compatibility.
        case 'game_state_sync':
        case 'end_transition':
        case 'throw_settled': {
            break;
        }

        // ---- GAME OVER ----
        // v130: The server records results itself from its own state. A client's
        // game_over is only a nudge; its scores are ignored.
        case 'game_over': {
            const code = playerRooms.get(ws);
            const room = code ? rooms.get(code) : null;
            if (room && room.state.phase === 'finished') recordRoomResult(room);
            break;
        }

        // ---- REMATCH ----
        case 'rematch': {
            const code = playerRooms.get(ws);
            if (!code) return;
            const room = rooms.get(code);
            if (!room || room.state.phase !== 'finished') return;

            const opponent = getOpponent(room, ws);
            if (!room._rematchRequested) {
                room._rematchRequested = ws;
                send(opponent, { type: 'rematch_requested' });
            } else if (room._rematchRequested !== ws) {
                room._rematchRequested = null;
                await startGame(room);
            }
            break;
        }

        case 'leave': {
            const code = playerRooms.get(ws);
            if (!code) return;
            const room = rooms.get(code);
            if (!room) { playerRooms.delete(ws); return; }
            const idx = getPlayerIndex(room, ws);

            // v130: Signed-in games never get destroyed by leaving — the game
            // continues in My Games (forfeit is the explicit way to end it).
            if (room.persisted && idx !== -1) {
                playerRooms.delete(ws);
                detachSeat(room, idx);
                break;
            }

            const opponent = getOpponent(room, ws);
            if (isOpen(opponent)) {
                send(opponent, { type: 'opponent_left' });
                playerRooms.delete(opponent);
                const oppSession = playerSessions.get(opponent);
                if (oppSession?.userId) broadcastPresenceToFriends(oppSession.userId, 'online');
            }
            playerRooms.delete(ws);
            destroyRoom(code);
            const mySession = playerSessions.get(ws);
            if (mySession?.userId) broadcastPresenceToFriends(mySession.userId, 'online');
            break;
        }
    }
}

// --------------------------------------------------------
// CONNECTION HANDLING
// --------------------------------------------------------
wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.lastMsgAt = Date.now();

    ws.on('pong', () => {
        ws.isAlive = true;
    });

    ws.on('message', (message) => {
        ws.isAlive = true;
        ws.lastMsgAt = Date.now();
        handleMessage(ws, message.toString()).catch(err => {
            console.error('[MESSAGE ERROR]', err && err.stack ? err.stack : err);
        });
    });

    ws.on('close', () => {
        cleanupPlayer(ws);
    });

    ws.on('error', () => {
        cleanupPlayer(ws);
    });
});

// --------------------------------------------------------
// HEARTBEAT - detect dead connections
// v130: Fast detection (≈40-60s). This used to be 6+ minutes so a backgrounded
// phone wouldn't lose its seat — but rejoin is now identity-based and always
// reclaims the seat, so a quick cut-off is safe and stops zombie sockets from
// blocking the turn notification / opponent status.
// --------------------------------------------------------
const heartbeatInterval = setInterval(() => {
    wss.clients.forEach((ws) => {
        if (!ws.isAlive) {
            ws._missedPings = (ws._missedPings || 0) + 1;
            if (ws._missedPings >= 2) {
                console.log('[HEARTBEAT] Terminating dead connection');
                cleanupPlayer(ws);
                return ws.terminate();
            }
        } else {
            ws._missedPings = 0;
        }
        ws.isAlive = false;
        try { ws.ping(); } catch (_) { }
    });
}, HEARTBEAT_MS);

// --------------------------------------------------------
// STALE ROOM CLEANUP
// --------------------------------------------------------
const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms) {
        // Remove rooms older than 10 minutes with no second player
        if (room.players[1] === null && room.state.phase === 'waiting' && now - room.createdAt > 10 * 60 * 1000) {
            if (room.players[0] && room.players[0].readyState === WebSocket.OPEN) {
                send(room.players[0], { type: 'room_expired' });
            }
            destroyRoom(code);
        }
    }
    // Clean up stale game invites (older than 10 minutes)
    for (const [inviteId, invite] of pendingInvites) {
        if (now - invite.createdAt > 10 * 60 * 1000) {
            pendingInvites.delete(inviteId);
            const fromWs = onlineUsers.get(invite.fromUserId);
            if (fromWs) send(fromWs, { type: 'game_invite_denied', inviteId, byUsername: 'timeout' });
            const toWs = onlineUsers.get(invite.toUserId);
            if (toWs) send(toWs, { type: 'game_invite_cancelled', inviteId });
        }
    }
}, 60000);

// --------------------------------------------------------
// v129b: STALE GAME REMINDERS — nudge players who haven't moved in 24+ hours
// Runs every 6 hours. Sends at most one reminder per game per 24h window.
// --------------------------------------------------------
const staleReminderInterval = setInterval(async () => {
    if (!db.isAvailable()) return;
    try {
        // Find async games where it's been 24+ hours since last move, game isn't finished,
        // and both players have joined
        const result = await db.query(`
            SELECT game_code, current_team, red_user_id, yellow_user_id,
                   red_score, yellow_score, current_end, total_ends,
                   last_move_at
            FROM async_games
            WHERE phase NOT IN ('finished', 'waiting')
              AND red_user_id IS NOT NULL
              AND yellow_user_id IS NOT NULL
              AND last_move_at < NOW() - INTERVAL '24 hours'
              AND last_move_at > NOW() - INTERVAL '7 days'
              AND (reminded_at IS NULL OR reminded_at < NOW() - INTERVAL '24 hours')
        `);
        for (const game of result.rows) {
            const waitingUserId = game.current_team === 'red' ? game.red_user_id : game.yellow_user_id;
            const opponentUserId = game.current_team === 'red' ? game.yellow_user_id : game.red_user_id;
            // Look up opponent username for a friendlier message
            let oppName = 'Your opponent';
            try {
                const opp = await getPerson(opponentUserId);
                if (opp) oppName = auth.publicName(opp);
            } catch (_) { /* ignore */ }
            const score = `${game.red_score}-${game.yellow_score}`;
            const endInfo = `End ${game.current_end}/${game.total_ends}`;
            // Skip if that player is in the game right now
            const liveRoom = rooms.get(game.game_code);
            if (liveRoom && isSeatActive(liveRoom, game.current_team === 'red' ? 0 : 1)) continue;
            db.query('UPDATE async_games SET reminded_at = NOW() WHERE game_code = $1', [game.game_code]).catch(() => { });
            sendPushNotification(
                waitingUserId,
                'Your move is waiting!',
                `${oppName} is waiting — ${endInfo}, Score: ${score}`,
                { gameCode: game.game_code }
            );
        }
        if (result.rows.length > 0) {
            console.log(`[STALE] Sent ${result.rows.length} stale game reminder(s)`);
        }
    } catch (err) {
        console.error('[STALE] Reminder check failed:', err.message);
    }
}, 60 * 60 * 1000); // v130: hourly check, at most one reminder per game per day

wss.on('close', () => {
    clearInterval(heartbeatInterval);
    clearInterval(cleanupInterval);
    clearInterval(staleReminderInterval);
    clearInterval(watchdogInterval);
});

// --------------------------------------------------------
// START
// --------------------------------------------------------
db.init();
db.initSchema().then(() => {
    httpServer.listen(PORT, () => {
        console.log(`Curling server running on port ${PORT}`);
        if (db.isAvailable()) {
            console.log('Database connected — accounts enabled');
        } else {
            console.log('No database — guest mode only');
        }
    });
}).catch(() => {
    // Start even if DB fails
    httpServer.listen(PORT, () => {
        console.log(`Curling server running on port ${PORT} (no database)`);
    });
});
