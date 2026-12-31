// ============================================================
// Multiplayer stability tests — real server, real WebSockets.
// Run: npm test
// The server is started with an in-memory Postgres (pg-mem), push
// notifications recorded on stdout, and short "away" timers.
// ============================================================
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const WebSocket = require('ws');
const CurlingPhysics = require('../physics.js');

const PORT = 20000 + Math.floor(Math.random() * 20000);
const URL = `ws://127.0.0.1:${PORT}`;
const TIMERS = {
    AWAY_NOTIFY_MS: 400,
    AWAY_PUSH_MS: 800,
    ABANDON_MS: 2500,
    EVICT_MS: 1200,
    WATCHDOG_MS: 100,
    HEARTBEAT_MS: 60000,
    SIM_SPEED: 15,
};

let server;
const pushes = [];
let serverLog = '';

before(async () => {
    server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
        env: { ...process.env, PORT: String(PORT), DATABASE_URL: 'pg-mem', PUSH_TEST_LOG: '1', OWNER_USERNAME: 'TheOwner', ...Object.fromEntries(Object.entries(TIMERS).map(([k, v]) => [k, String(v)])) },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const onData = (buf) => {
        const text = buf.toString();
        serverLog += text;
        for (const line of text.split('\n')) {
            const i = line.indexOf('[PUSH_TEST] ');
            if (i !== -1) pushes.push(JSON.parse(line.slice(i + 12)));
        }
    };
    server.stdout.on('data', onData);
    server.stderr.on('data', onData);
    await waitUntil(() => serverLog.includes('Database connected'), 10000, 'server start');
});

after(() => {
    if (server) server.kill();
});

// ---------------- helpers ----------------
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function waitUntil(fn, timeout = 5000, label = 'condition') {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        if (fn()) return;
        await sleep(20);
    }
    throw new Error(`Timed out waiting for ${label}\n--- server log tail ---\n${serverLog.slice(-3000)}`);
}

class Client {
    constructor(name) {
        this.name = name;
        this.msgs = [];
    }
    open() {
        return new Promise((resolve, reject) => {
            this.ws = new WebSocket(URL);
            this.ws.on('message', (d) => this.msgs.push(JSON.parse(d.toString())));
            this.ws.on('open', resolve);
            this.ws.on('error', reject);
        });
    }
    send(obj) { this.ws.send(JSON.stringify(obj)); }
    // Wait for the next message of a type (optionally matching), consuming it
    async next(type, match = () => true, timeout = 8000) {
        let found;
        await waitUntil(() => {
            const i = this.msgs.findIndex(m => m.type === type && match(m));
            if (i === -1) return false;
            found = this.msgs.splice(i, 1)[0];
            return true;
        }, timeout, `${this.name} <- ${type}`);
        return found;
    }
    has(type, match = () => true) { return this.msgs.some(m => m.type === type && match(m)); }
    drop(type) { this.msgs = this.msgs.filter(m => m.type !== type); }
    // Simulate a phone killing the TCP connection without a close frame
    kill() { this.ws.terminate(); }
    close() { try { this.ws.close(); } catch (_) { } }
}

let userCounter = 0;
async function newUser(prefix) {
    const c = new Client(prefix);
    await c.open();
    const username = `${prefix}${Date.now() % 100000}${userCounter++}`.slice(0, 20);
    c.send({ type: 'register', username, password: 'pass1234', country: 'CA', securityQuestion: 'q', securityAnswer: 'a' });
    const ok = await c.next('auth_success');
    c.token = ok.token;
    c.username = ok.username;
    return c;
}

// Second socket for the same signed-in user (e.g. after an app switch)
async function reopen(c) {
    const c2 = new Client(c.name + "'");
    await c2.open();
    c2.token = c.token;
    c2.username = c.username;
    return c2;
}

async function startMatch() {
    const a = await newUser('ra');
    const b = await newUser('yb');
    a.send({ type: 'join_queue' });
    b.send({ type: 'join_queue' });
    const ga = await a.next('game_start');
    const gb = await b.next('game_start');
    // Normalize: red / yellow
    const red = ga.yourTeam === 'red' ? a : b;
    const yellow = red === a ? b : a;
    red.start = red === a ? ga : gb;
    yellow.start = yellow === a ? ga : gb;
    return { red, yellow, code: ga.roomCode };
}

let throwCounter = 0;
function throwStone(c, opts = {}) {
    const throwId = opts.throwId || `t${throwCounter++}`;
    c.send({ type: 'throw', aim: opts.aim ?? 0, weight: opts.weight ?? 0, spinDir: 1, spinAmount: 2.5, sweepLevel: 'none', throwId });
    return throwId;
}

// ---------------- tests ----------------

test('split time: a button draw reads 3.80 s and heavier throws are always faster', () => {
    // Where does an unswept, straight stone of this weight stop?
    const stopY = (w) => {
        const st = [{ x: 0, y: CurlingPhysics.SPLIT.startY, vx: 0, vy: CurlingPhysics.weightToSpeed(w), omega: 0, angle: 0, active: true, moving: true }];
        while (CurlingPhysics.simulate(st, 1 / 240, 'none'));
        return st[0].y;
    };
    let lo = 0, hi = 100;
    for (let i = 0; i < 25; i++) {
        const mid = (lo + hi) / 2;
        if (stopY(mid) < CurlingPhysics.POSITIONS.farTeeLine) lo = mid; else hi = mid;
    }
    assert.equal(CurlingPhysics.splitTime(lo).toFixed(2), '3.80');

    for (let w = 1; w <= 100; w++) {
        assert.ok(CurlingPhysics.splitTime(w) < CurlingPhysics.splitTime(w - 1), `weight ${w}`);
    }
    // The running clock: zero before the back line, final value from the hog line on
    assert.equal(CurlingPhysics.splitTime(32, 1.5), 0);
    assert.ok(CurlingPhysics.splitTime(32, 4) < CurlingPhysics.splitTime(32, 5));
    assert.equal(CurlingPhysics.splitTime(32, 20), CurlingPhysics.splitTime(32));
});

test('both players get the same split time with the throw result', async () => {
    const { red, yellow } = await startMatch();
    throwStone(red, { weight: 32 });
    const r = await red.next('throw_result');
    const y = await yellow.next('throw_result');
    assert.equal(r.splitTime.toFixed(2), '3.79');
    assert.equal(y.splitTime, r.splitTime);
    red.close(); yellow.close();
});

test('game start gives each player a seat token and a snapshot', async () => {
    const { red, yellow, code } = await startMatch();
    assert.equal(red.start.yourTeam, 'red');
    assert.equal(yellow.start.yourTeam, 'yellow');
    assert.ok(red.start.seatToken && yellow.start.seatToken && red.start.seatToken !== yellow.start.seatToken);
    assert.equal(red.start.gameState.currentTeam, 'red');
    assert.equal(red.start.gameState.phase, 'playing');
    assert.match(code, /^[A-Z0-9]{4}$/);
    red.close(); yellow.close();
});

test('turns alternate and a full end of 16 stones completes', async () => {
    const { red, yellow } = await startMatch();
    let thrower = red, waiter = yellow;
    let last;
    for (let i = 0; i < 16; i++) {
        throwStone(thrower);
        last = await thrower.next('throw_result');
        await waiter.next('throw_result', m => m.seq === last.seq);
        if (i < 15) {
            assert.equal(last.currentTeam, i % 2 === 0 ? 'yellow' : 'red', `after throw ${i + 1}`);
            [thrower, waiter] = [waiter, thrower];
        }
    }
    assert.equal(last.endComplete, true);
    assert.equal(last.currentEnd, 2);
    assert.equal(last.redThrown, 0);
    assert.equal(last.yellowThrown, 0);
    red.close(); yellow.close();
});

test('wrong-turn, invalid and duplicate throws are handled safely', async () => {
    const { red, yellow } = await startMatch();

    throwStone(yellow);
    const r1 = await yellow.next('throw_rejected');
    assert.equal(r1.reason, 'not_your_turn');
    assert.equal(r1.gameState.currentTeam, 'red');

    red.send({ type: 'throw', aim: 'abc', weight: 50, spinDir: 1, spinAmount: 2.5, throwId: 'bad1' });
    const r2 = await red.next('throw_rejected');
    assert.equal(r2.reason, 'invalid_params');

    // Same throwId twice (e.g. resent after a flaky connection) = one throw
    throwStone(red, { throwId: 'dup-1' });
    throwStone(red, { throwId: 'dup-1' });
    await red.next('throw_ack');
    await red.next('throw_ack');
    const res = await red.next('throw_result');
    assert.equal(res.redThrown, 1);
    assert.equal(red.has('throw_rejected'), false);
    red.close(); yellow.close();
});

test('zombie socket: player returns on a new socket and gets THEIR seat back', async () => {
    const { red, yellow, code } = await startMatch();
    throwStone(red);
    await red.next('throw_result');
    await yellow.next('throw_result');

    // Yellow's phone switched apps: old socket still "open" on the server.
    const y2 = await reopen(yellow);
    y2.send({ type: 'reconnect', code, authToken: y2.token, seatToken: yellow.start.seatToken });
    const rec = await y2.next('reconnected');
    assert.equal(rec.yourTeam, 'yellow');
    assert.equal(rec.gameState.currentTeam, 'yellow');
    assert.equal(rec.gameState.redThrown, 1);
    // The stale socket is told its seat moved
    await yellow.next('seat_taken');

    // New socket can play; red is unaffected
    throwStone(y2);
    const res = await y2.next('throw_result');
    assert.equal(res.currentTeam, 'red');
    await red.next('throw_result', m => m.seq === res.seq);
    red.close(); yellow.close(); y2.close();
});

test('seat token alone (guest-style) rejoins; a stranger with only the code is refused', async () => {
    const { red, yellow, code } = await startMatch();
    const guest = new Client('stranger');
    await guest.open();
    guest.send({ type: 'reconnect', code, team: 'yellow' });
    const f = await guest.next('reconnect_failed');
    assert.equal(f.reason, 'not_your_game');

    const viaToken = new Client('tok');
    await viaToken.open();
    viaToken.send({ type: 'reconnect', code, seatToken: red.start.seatToken });
    const rec = await viaToken.next('reconnected');
    assert.equal(rec.yourTeam, 'red');
    red.close(); yellow.close(); guest.close(); viaToken.close();
});

test('thrower reconnecting mid-throw: both players still get the result', async () => {
    const { red, yellow, code } = await startMatch();
    throwStone(red, { weight: 60 }); // a long throw (several seconds)
    await red.next('throw_ack');
    red.kill();
    const r2 = await reopen(red);
    r2.send({ type: 'reconnect', code, authToken: r2.token });
    const rec = await r2.next('reconnected');
    assert.equal(rec.gameState.throwInProgress, true);
    const res = await r2.next('throw_result', () => true, 20000);
    const resY = await yellow.next('throw_result', () => true, 20000);
    assert.equal(res.seq, resY.seq);
    assert.equal(res.currentTeam, 'yellow');
    r2.close(); yellow.close();
});

test('turn push goes to the next player only when they are away, exactly once', async () => {
    const { red, yellow } = await startMatch();
    const yUid = () => pushes.filter(p => p.kind === 'turn' && p.gameCode && p.title.includes(red.username));

    // Yellow is looking at the game → no push
    throwStone(red);
    const res1 = await red.next('throw_result');
    await sleep(TIMERS.AWAY_PUSH_MS + 300);
    assert.equal(yUid().filter(p => p.seq === res1.seq).length, 0, 'no push while yellow is watching');

    throwStone(yellow);
    await yellow.next('throw_result');
    await red.next('throw_result');

    // Yellow switches apps → hidden
    yellow.send({ type: 'presence', visible: false });
    await sleep(50);
    throwStone(red);
    const res2 = await red.next('throw_result');
    await waitUntil(() => yUid().some(p => p.seq === res2.seq), 3000, 'turn push to yellow');
    await sleep(TIMERS.AWAY_PUSH_MS + 500);
    assert.equal(yUid().filter(p => p.seq === res2.seq).length, 1, 'pushed exactly once');
    // Red (who just threw) was never told it's their turn
    assert.equal(pushes.filter(p => p.kind === 'turn' && p.title.includes(yellow.username) && p.seq === res2.seq).length, 0);
    red.close(); yellow.close();
});

test('player going away ON their turn gets pushed after the away delay', async () => {
    const { red, yellow } = await startMatch();
    red.send({ type: 'presence', visible: false });
    await waitUntil(() => pushes.some(p => p.kind === 'turn' && p.title.includes(yellow.username) && p.seq === red.start.gameState.seq), 3000, 'push to red');
    // Opponent sees red as away
    await yellow.next('opponent_presence', m => m.online === false);
    red.send({ type: 'presence', visible: true });
    await yellow.next('opponent_presence', m => m.online === true);
    red.close(); yellow.close();
});

test('abandoned live game becomes async; staying player keeps playing; returner resumes', async () => {
    const { red, yellow, code } = await startMatch();
    throwStone(red);
    await red.next('throw_result');
    await yellow.next('throw_result');
    throwStone(yellow);
    await yellow.next('throw_result');
    await red.next('throw_result');

    // Yellow's connection dies and they don't come back
    yellow.kill();
    const keepAlive = setInterval(() => red.send({ type: 'ping' }), 300);
    const mode = await red.next('game_mode_changed', m => m.mode === 'async', TIMERS.ABANDON_MS + 3000);
    assert.equal(mode.awayTeam, 'yellow');

    // Red can still take their turn
    throwStone(red);
    const res = await red.next('throw_result');
    assert.equal(res.mode, 'async');
    assert.equal(res.currentTeam, 'yellow');
    await waitUntil(() => pushes.some(p => p.kind === 'turn' && p.seq === res.seq), 3000, 'push to absent yellow');

    // Yellow comes back later (e.g. from the push) and gets the exact board
    const y2 = await reopen(yellow);
    y2.send({ type: 'resume_game', code, authToken: y2.token });
    const rec = await y2.next('reconnected');
    assert.equal(rec.yourTeam, 'yellow');
    assert.equal(rec.gameState.seq, res.seq);
    assert.equal(rec.gameState.currentTeam, 'yellow');
    assert.equal(rec.gameState.redThrown, 2);
    assert.equal(rec.gameState.yellowThrown, 1);
    // Both are here again → back to live
    await red.next('game_mode_changed', m => m.mode === 'live', 3000);
    clearInterval(keepAlive);
    red.close(); y2.close();
});

test('evicted game reloads from the database with identical state', async () => {
    const { red, yellow, code } = await startMatch();
    throwStone(red, { weight: 45 });
    const res = await red.next('throw_result', () => true, 20000);
    red.send({ type: 'leave_current_game' });
    yellow.send({ type: 'leave_current_game' });
    await red.next('game_left');
    await yellow.next('game_left');
    await waitUntil(() => serverLog.includes(`[EVICT] room ${code}`), 6000, 'eviction');

    const r2 = await reopen(red);
    r2.send({ type: 'resume_game', code, authToken: r2.token });
    const rec = await r2.next('reconnected');
    assert.equal(rec.gameState.seq, res.seq);
    assert.equal(rec.gameState.currentTeam, 'yellow');
    assert.deepEqual(rec.gameState.settledStones.map(s => [s.team, s.x.toFixed(4), s.y.toFixed(4)]),
        res.stones.map(s => [s.team, s.x.toFixed(4), s.y.toFixed(4)]));
    r2.close(); red.close(); yellow.close();
});

test('jumping straight between games keeps both games and tells the opponents', async () => {
    const { red: me, yellow: ann, code: codeA } = await startMatch();
    assert.equal(me.start.gameState.persisted, true);

    // Step out of game A on MY turn: Ann is told, and I'm not pinged about it
    me.send({ type: 'leave_current_game' });
    await me.next('game_left');
    await ann.next('game_mode_changed', m => m.mode === 'async');

    // Start game B with Bob
    const bob = await newUser('bob');
    me.send({ type: 'join_queue' });
    bob.send({ type: 'join_queue' });
    const startB = await me.next('game_start');
    await bob.next('game_start');
    const codeB = startB.roomCode;
    assert.notEqual(codeB, codeA);
    const keepAlive = setInterval(() => { for (const c of [me, ann, bob]) c.send({ type: 'ping' }); }, 300);
    if (startB.yourTeam === 'red') {
        throwStone(me);
        await me.next('throw_result');
        await bob.next('throw_result');
    }

    // Jump B -> A without leaving first
    me.send({ type: 'resume_game', code: codeA, authToken: me.token });
    const inA = await me.next('reconnected');
    assert.equal(inA.roomCode, codeA);
    assert.equal(inA.gameState.currentTeam, 'red');
    await bob.next('game_mode_changed', m => m.mode === 'async');
    assert.equal(pushes.some(p => p.kind === 'turn' && p.gameCode === codeA), false, 'no push for a turn I walked away from');

    // Bob plays in B while I'm in A: my list is refreshed, my board is not touched
    me.drop('throw_result');
    throwStone(bob);
    await bob.next('throw_result');
    await me.next('my_games_changed');
    assert.equal(me.has('throw_result'), false);

    // Both games are listed, and A still plays normally
    me.send({ type: 'get_my_games' });
    const list = await me.next('my_games');
    assert.deepEqual(list.games.map(g => g.gameCode).sort(), [codeA, codeB].sort());
    throwStone(me);
    assert.equal((await me.next('throw_result')).redThrown, 1);

    // ...and jump back to B on my turn there
    me.send({ type: 'resume_game', code: codeB, authToken: me.token });
    const inB = await me.next('reconnected');
    assert.equal(inB.roomCode, codeB);
    assert.equal(inB.gameState.currentTeam, startB.yourTeam);
    clearInterval(keepAlive);
    me.close(); ann.close(); bob.close();
});

test('old socket closing late does not mark the user offline', async () => {
    const { red, yellow } = await startMatch();
    const r2 = await reopen(red);
    r2.send({ type: 'token_login', token: r2.token });
    await r2.next('auth_success');
    red.close(); // late close of the OLD socket
    await sleep(300);
    yellow.send({ type: 'get_my_games' });
    const mg = await yellow.next('my_games');
    const g = mg.games.find(x => x.opponentName === red.username);
    assert.ok(g, 'live game appears in My Games');
    assert.equal(g.opponentOnline, true);
    r2.close(); yellow.close();
});

test('get_state returns the authoritative snapshot; pong carries seq', async () => {
    const { red, yellow } = await startMatch();
    throwStone(red);
    const res = await red.next('throw_result');
    yellow.send({ type: 'get_state' });
    const st = await yellow.next('state');
    assert.equal(st.inRoom, true);
    assert.equal(st.yourTeam, 'yellow');
    assert.equal(st.gameState.seq, res.seq);
    yellow.send({ type: 'ping' });
    const pong = await yellow.next('pong');
    assert.equal(pong.seq, res.seq);
    red.close(); yellow.close();
});

// ---- v136: accounts, invites, nominating, messages ----
async function newAsyncGame(owner) {
    owner.send({ type: 'create_async_game', totalEnds: 4 });
    return (await owner.next('async_game_created')).code;
}

test('accounts: username and password are enough; half a recovery question is refused', async () => {
    const c = new Client('quick');
    await c.open();
    const username = `quick${Date.now() % 100000}`;
    c.send({ type: 'register', username, password: 'pass1234', securityQuestion: 'q', securityAnswer: '' });
    assert.match((await c.next('auth_error')).error, /recovery/);
    c.send({ type: 'register', username, password: 'pass1234' });
    assert.ok((await c.next('auth_success')).token);
    c.send({ type: 'get_security_question', username });
    assert.match((await c.next('auth_error')).error, /No security question/);
    c.close();
});

test('accounts: an invite link needs a login, then goes straight into the game', async () => {
    const owner = await newUser('own');
    const code = await newAsyncGame(owner);
    const friend = new Client('friend');
    await friend.open();
    for (const msg of [{ type: 'join_room', code }, { type: 'join_queue' }, { type: 'create_room' }]) {
        friend.send(msg);
        assert.equal((await friend.next('auth_error')).error, 'Not logged in');
    }
    friend.send({ type: 'register', username: `fr${Date.now() % 100000}`, password: 'pass1234' });
    await friend.next('auth_success');
    friend.send({ type: 'join_room', code });
    const start = await friend.next('game_start');
    assert.equal(start.roomCode, code);
    assert.equal(start.yourTeam, 'yellow');

    // A failed join is a game error, never a sign-out
    const late = await newUser('late');
    late.send({ type: 'join_async_game', code });
    await late.next('game_error');
    assert.ok(!late.has('auth_error'));
    owner.close(); friend.close(); late.close();
});

test('nominate: either player, once per shot, credited to the thrower', async () => {
    const { red, yellow } = await startMatch();
    yellow.send({ type: 'submit_shot' });
    assert.equal((await yellow.next('shot_submit_result')).error, 'No shot yet');
    throwStone(red, { weight: 32, aim: 0.7 });
    await yellow.next('throw_result');
    // Data sent by the client is ignored: the server uses its own record
    yellow.send({ type: 'submit_shot', throwParams: { aim: 99 }, throwerTeam: 'yellow' });
    assert.ok((await yellow.next('shot_submit_result')).success);
    red.send({ type: 'submit_shot' });
    assert.ok((await red.next('shot_submit_result')).already);
    red.send({ type: 'get_best_shots' });
    const mine = (await red.next('best_shots')).shots.filter(s => s.username === red.username);
    assert.equal(mine.length, 1);
    assert.equal(mine[0].throwParams.aim, 0.7);
    assert.equal(mine[0].throwerTeam, 'red');
    red.close(); yellow.close();
});

test('nominate: the last shot of an end can still be replayed and nominated', async () => {
    const { red, yellow } = await startMatch();
    let r;
    for (let i = 0; i < 16; i++) {
        const c = i % 2 === 0 ? red : yellow;
        throwStone(c, { weight: 0 });
        r = await red.next('throw_result');
        await yellow.next('throw_result');
    }
    assert.ok(r.endComplete);
    red.send({ type: 'get_state' });
    const { gameState } = await red.next('state');
    assert.equal(gameState.lastThrowerTeam, 'yellow');
    assert.ok(gameState.lastThrowParams && gameState.lastPreThrowStones);
    red.send({ type: 'submit_shot' });
    assert.ok((await red.next('shot_submit_result')).success);
    red.close(); yellow.close();
});

test('messages: delivered in the game, and as a notification when the player is away', async () => {
    const { red, yellow, code } = await startMatch();
    red.send({ type: 'chat_message', text: 'Nice!' });
    assert.equal((await yellow.next('chat_message')).text, 'Nice!');
    assert.ok(!pushes.some(p => p.kind === 'chat' && p.gameCode === code));
    yellow.send({ type: 'presence', visible: false });
    await sleep(1100);
    red.send({ type: 'chat_message', text: 'Good luck!' });
    await waitUntil(() => pushes.some(p => p.kind === 'chat' && p.gameCode === code && p.body === 'Good luck!'), 3000, 'chat push');
    red.close(); yellow.close();
});

// ---- v138: home screen, invites that open the game ----
const userIdOf = async (asker, username) => {
    asker.send({ type: 'search_users', query: username });
    return (await asker.next('search_results')).results.find(u => u.username === username).id;
};
const myGames = async (c) => {
    c.drop('my_games');
    c.send({ type: 'get_my_games' });
    return (await c.next('my_games')).games;
};

test('invites: listed at once, alert opens the game, a "no thanks" reaches the sender', async () => {
    const host = await newUser('host');
    const pal = await newUser('pal');
    const palId = await userIdOf(host, pal.username);
    const code = await newAsyncGame(host);

    host.send({ type: 'send_game_invite', toUserId: palId, gameCode: code });
    await pal.next('game_invite_received', m => m.gameCode === code);
    assert.ok((await myGames(pal)).some(g => g.gameCode === code && g.isPendingInvite && g.opponentName === host.username));
    await waitUntil(() => pushes.some(p => p.userId === palId && p.kind === 'invite' && p.gameCode === code), 3000, 'invite push');

    pal.send({ type: 'decline_invite', code });
    assert.equal((await host.next('game_invite_denied')).byUsername, pal.username);
    assert.ok(!(await myGames(pal)).some(g => g.gameCode === code));

    // Asked again, they can change their mind
    host.send({ type: 'send_game_invite', toUserId: palId, gameCode: code });
    await pal.next('game_invite_received');
    pal.send({ type: 'join_room', code }); // what tapping the alert or "Play" sends
    assert.equal((await pal.next('game_start')).roomCode, code);
    assert.equal((await host.next('game_start')).roomCode, code);
    host.close(); pal.close();
});

test('invites: cancelling the game takes the invite off the other list', async () => {
    const host = await newUser('host');
    const pal = await newUser('pal');
    const code = await newAsyncGame(host);
    host.send({ type: 'send_game_invite', toUserId: await userIdOf(host, pal.username), gameCode: code });
    await pal.next('game_invite_received');
    pal.drop('my_games_changed');
    host.send({ type: 'cancel_game', code });
    await pal.next('my_games_changed');
    assert.equal((await myGames(pal)).length, 0);
    host.close(); pal.close();
});

test('taking an invite in the middle of a game keeps that game', async () => {
    const { red, yellow, code } = await startMatch();
    const host = await newUser('host');
    const second = await newAsyncGame(host);
    red.send({ type: 'join_room', code: second });
    assert.equal((await red.next('game_start')).roomCode, second);
    await yellow.next('game_mode_changed', m => m.mode === 'async');

    const games = await myGames(red);
    assert.deepEqual(games.map(g => g.gameCode).sort(), [code, second].sort());
    red.send({ type: 'resume_game', code });
    assert.equal((await red.next('reconnected')).yourTeam, 'red');
    red.close(); yellow.close(); host.close();
});

test('presence: only the game on screen gets the online dot', async () => {
    const { red, yellow } = await startMatch();
    const host = await newUser('host');
    const second = await newAsyncGame(host);
    yellow.send({ type: 'join_room', code: second }); // yellow now looks at another game
    await yellow.next('game_start');
    await sleep(200);
    yellow.msgs = [];
    const again = await reopen(red); // red comes back online elsewhere
    again.send({ type: 'token_login', token: red.token });
    await yellow.next('my_games_changed');
    assert.ok(!yellow.has('opponent_presence'));
    red.close(); again.close(); yellow.close(); host.close();
});

// ---- v139: saved messages ----
const messagesIn = async (c, code) => {
    c.send({ type: 'get_messages', code });
    return (await c.next('messages', m => m.code === code)).messages;
};

test('messages: kept with the game, unread until opened, and private to its players', async () => {
    const { red, yellow, code } = await startMatch();
    yellow.send({ type: 'leave_current_game' });
    await yellow.next('game_left');
    yellow.drop('my_games_changed');

    red.send({ type: 'chat_message', text: 'Nice!' });
    // Yellow is on the home screen: shown at once, and listed with the game
    assert.equal((await yellow.next('chat_message')).gameCode, code);
    await yellow.next('my_games_changed');
    assert.deepEqual((await myGames(yellow)).find(g => g.gameCode === code).unread, ['Nice!']);
    assert.deepEqual((await myGames(red)).find(g => g.gameCode === code).unread, []);

    await sleep(1100);
    red.send({ type: 'chat_message', text: 'Good luck!' });
    await yellow.next('chat_message');
    yellow.close();
    const back = await reopen(yellow); // closed the app, opened it later
    back.send({ type: 'token_login', token: yellow.token });
    await back.next('auth_success');
    assert.deepEqual((await messagesIn(back, code)).map(m => [m.text, m.mine, m.unread]),
        [['Nice!', false, true], ['Good luck!', false, true]]);

    back.send({ type: 'read_messages', code });
    assert.ok((await messagesIn(back, code)).every(m => !m.unread));
    assert.deepEqual((await myGames(back)).find(g => g.gameCode === code).unread, []);
    assert.ok((await messagesIn(red, code)).every(m => m.mine && !m.unread));

    const stranger = await newUser('nosy');
    assert.deepEqual(await messagesIn(stranger, code), []);
    stranger.send({ type: 'read_messages', code });
    red.close(); back.close(); stranger.close();
});

test('invite link: says who sent it before signing up, and when the game is gone', async () => {
    const host = await newUser('host');
    host.send({ type: 'create_async_game', totalEnds: 4 });
    const { code } = await host.next('async_game_created');
    const friend = new Client('friend'); // no account yet
    await friend.open();
    friend.send({ type: 'get_invite', code });
    const info = await friend.next('invite_info');
    assert.deepEqual([info.found, info.from], [true, host.username]);
    host.send({ type: 'cancel_game', code });
    await host.next('game_cancelled');
    friend.send({ type: 'get_invite', code });
    assert.equal((await friend.next('invite_info')).found, false);
    host.close(); friend.close();
});

// ---- v140: names, flags and friend requests ----

async function newPerson(username, firstName, lastName, country) {
    const c = new Client(username);
    await c.open();
    c.username = username + Date.now() % 100000;
    c.send({ type: 'register', username: c.username, password: 'pass1234', firstName, lastName, country });
    await c.next('auth_success');
    c.send({ type: 'get_profile' });
    c.profile = (await c.next('profile_data')).profile;
    return c;
}

test('names: two Brian D.s are told apart, and the last name stays private', async () => {
    const one = await newPerson('brianone', 'Brian', 'Dahl', 'CA');
    const two = await newPerson('briantwo', 'Brian', 'Dunn', 'SC');
    assert.equal(one.profile.name, 'Brian D.');
    const me = await newUser('se');
    me.send({ type: 'search_users', query: 'brian d' });
    const { results } = await me.next('search_results');
    const found = [one, two].map(p => results.find(r => r.username === p.username));
    assert.deepEqual(found.map(r => [r.name, r.country]), [['Brian D.', 'CA'], ['Brian D.', 'SC']]);
    assert.ok(!/Dahl|Dunn/.test(JSON.stringify(results)));
    me.send({ type: 'search_users', query: '@' + two.username });
    assert.equal((await me.next('search_results')).results[0].username, two.username);
    [one, two, me].forEach(c => c.close());
});

test('names: an older account can add its name and flag; markup and bad countries are refused', async () => {
    const c = await newPerson('older', '', '', '');
    assert.equal(c.profile.name, c.username);
    const save = async (firstName, lastName, country) => {
        c.send({ type: 'update_profile', firstName, lastName, country });
        return c.next('profile_saved');
    };
    assert.ok((await save('<>', 'X', 'US')).error);
    assert.ok((await save('Ann', 'X', '"><')).error);
    assert.equal((await save('<b>Ann-Li</b>', "O'Neil", 'US')).profile.name, 'bAnn-Lib O.');
    const { profile } = await save('Åsa', 'öberg', 'SE');
    assert.deepEqual([profile.name, profile.country], ['Åsa Ö.', 'SE']);
    c.close();
});

test('messages about friends: request and acceptance are clear on screen and as alerts', async () => {
    const a = await newPerson('asker', 'Brian', 'Dahl', 'CA');
    const b = await newPerson('answerer', 'Kari', 'Moe', 'NO');
    a.send({ type: 'send_friend_request', username: b.username });
    assert.equal((await a.next('friend_request_sent')).name, 'Kari M.');
    const req = await b.next('friend_request_received');
    assert.deepEqual([req.name, req.username, req.country], ['Brian D.', a.username, 'CA']);
    await waitUntil(() => pushes.some(p => p.kind === 'friend' && p.body.includes(`Brian D. (@${a.username}) from Canada wants to be your friend`)), 3000, 'request alert');
    b.send({ type: 'get_pending_requests' });
    assert.equal((await b.next('pending_requests')).incoming[0].name, 'Brian D.');
    b.send({ type: 'accept_friend_request', fromUserId: req.fromUserId });
    assert.equal((await a.next('friend_request_accepted')).name, 'Kari M.');
    assert.equal((await b.next('friend_request_accepted')).name, 'Brian D.');
    await waitUntil(() => pushes.some(p => p.kind === 'friend' && p.body.includes(`(@${b.username}) from Norway accepted`)), 3000, 'accepted alert');
    a.send({ type: 'get_friends_list' });
    assert.deepEqual((await a.next('friends_list')).friends.map(f => [f.name, f.country]), [['Kari M.', 'NO']]);
    a.close(); b.close();
});

// ---- v142: link previews and visitor counts ----

test('invite link: the preview names who is inviting, and only while the invite is open', async () => {
    const page = async (query) => (await fetch(`http://127.0.0.1:${PORT}/${query}`)).text();
    const host = await newPerson('previewhost', 'Brian', "D'Arcy", 'CA');
    host.send({ type: 'create_async_game', totalEnds: 4 });
    const { code } = await host.next('async_game_created');
    assert.match(await page('?join=' + code.toLowerCase()), /og:title" content="Brian D\. wants to play you at curling!"/);
    for (const other of ['', '?join=ZZZZ', '?game=' + code]) assert.match(await page(other), /og:title" content="Online Curling"/);
    const friend = await newUser('fr');
    friend.send({ type: 'join_room', code });
    await friend.next('game_start');
    assert.match(await page('?join=' + code), /og:title" content="Online Curling"/);
    host.close(); friend.close();
});

test('accounts: visitor counts add up, and only the owner can see them', async () => {
    const hit = (body) => fetch(`http://127.0.0.1:${PORT}/count`, { method: 'POST', body });
    for (const e of ['new', 'new', 'back', 'made_up', 'x'.repeat(500)]) assert.equal((await hit(e)).status, 204);
    const other = await newUser('nosy');
    other.send({ type: 'get_counts' });
    const owner = await newUser('ow');
    owner.send({ type: 'register', username: 'theowner', password: 'pass1234' });
    await owner.next('auth_success');
    owner.send({ type: 'get_profile' });
    assert.equal((await owner.next('profile_data')).profile.isOwner, true);
    owner.send({ type: 'get_counts' });
    const { days } = await owner.next('counts');
    assert.equal(days.length, 1);
    assert.deepEqual([days[0].counts.new, days[0].counts.back, days[0].counts.made_up], [2, 1, undefined]);
    assert.ok(days[0].counts.signup >= 2);
    assert.ok(!other.has('counts'));
    other.close(); owner.close();
});
