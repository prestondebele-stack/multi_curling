// The ice and the rocks: curl like club ice, freezes that hold, honest hits.
const test = require('node:test');
const assert = require('node:assert/strict');
const Physics = require('../physics.js');
const Engine = require('../bot-engine.js');

const TEE = Physics.POSITIONS.farTeeLine;
const R = Physics.STONE.radius, D = 2 * R;
const FT = 0.3048;

const rock = (x, y, vx = 0, vy = 0, omega = 0) => ({ x, y, vx, vy, omega, angle: 0, active: true, moving: !!(vx || vy) });
const thrown = (weight, turns, aim = 0, spin = 1) => {
    const v = Physics.weightToSpeed(weight), a = aim * Math.PI / 180;
    return rock(0, 1, v * Math.sin(a), v * Math.cos(a), Physics.rotationsToAngularVelocity(turns, v) * spin);
};
const settle = (stones) => { while (Physics.simulate(stones, 1 / 240, 'none')) { /* roll */ } return stones; };
const gap = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) - D;

test('a draw curls about 5 ft, finishes at a gentle angle and turns as many times as asked', () => {
    for (const turns of [2.5, 3.5, 5]) {
        const s = thrown(32, turns);
        let steepest = 0;
        while (Physics.simulate([s], 1 / 240, 'none')) steepest = Math.max(steepest, Math.atan2(s.vx, s.vy) * 180 / Math.PI);
        assert.ok(s.x / FT > 4.2 && s.x / FT < 5.4, `${turns} turns: ${(s.x / FT).toFixed(1)} ft`);
        assert.ok(steepest < 23, `finishes at ${steepest.toFixed(0)} degrees`);
        assert.ok(Math.abs(s.angle / (2 * Math.PI) - turns) < 0.3, `turned ${s.angle / (2 * Math.PI)} times`);
    }
    assert.ok(settle([thrown(32, 2.5)])[0].x > settle([thrown(32, 5)])[0].x, 'more turns run straighter');
});

test('a takeout runs much straighter than a draw', () => {
    const s = thrown(62, 2.5);
    while (s.y < TEE) Physics.simulate([s], 1 / 240, 'none');
    assert.ok(s.x / FT > 0.5 && s.x / FT < 1.8, `${(s.x / FT).toFixed(1)} ft`);
});

test('a gentle touch freezes: the rocks stay together', () => {
    const [a, b] = settle([rock(0, TEE - 1, 0, 0.12), rock(0, TEE - 1 + D + 0.02)]);
    assert.ok(gap(a, b) < 0.015, `${(gap(a, b) * 1000).toFixed(0)} mm apart`);
});

test('a frozen rock is hard to remove: the hit goes through to the one behind', () => {
    const [, front, back] = settle([rock(0, TEE - 2, 0, 2.5), rock(0, TEE - D), rock(0, TEE)]);
    assert.ok(Math.abs(front.y - (TEE - D)) < 0.1, 'front rock stays');
    assert.ok(back.y > TEE + 2, 'back rock goes');
    const [, alone] = settle([rock(0, TEE - 2, 0, 2.5), rock(0, TEE - D)]);
    assert.ok(alone.y > TEE + 2, 'the same hit removes a rock on its own');
});

test('hits keep momentum, never add energy and never overlap', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let k = 0; k < 200; k++) {
        const stones = [rock(rnd() - 0.5, 0, 0, 1 + 2 * rnd(), rnd() * 2 - 1)];
        // A tight cluster: some touching, some not
        for (let i = 0; i < 5; i++) {
            for (let tries = 0; tries < 50; tries++) {
                const s = rock((rnd() - 0.5) * 1.2, 0.6 + rnd() * 0.9);
                if (stones.every(o => gap(o, s) > 0)) { stones.push(s); break; }
            }
        }
        const sum = () => stones.reduce((t, s) => [t[0] + s.vx, t[1] + s.vy, t[2] + s.vx ** 2 + s.vy ** 2 + (Physics.STONE.momentOfInertia / Physics.STONE.mass) * s.omega ** 2], [0, 0, 0]);
        for (let step = 0; step < 400; step++) {
            for (const s of stones) { s.x += s.vx / 240; s.y += s.vy / 240; }
            const arr = (key) => Float64Array.from(stones, s => s[key]);
            const X = arr('x'), Y = arr('y'), VX = arr('vx'), VY = arr('vy'), W = arr('omega');
            const before = sum();
            Physics.resolveContacts(stones.length, X, Y, VX, VY, W, new Uint8Array(9).fill(1), Uint8Array.from(stones, s => (s.vx || s.vy ? 1 : 0)), 1 / 240);
            stones.forEach((s, i) => { s.x = X[i]; s.y = Y[i]; s.vx = VX[i]; s.vy = VY[i]; s.omega = W[i]; });
            const after = sum();
            assert.ok(Math.abs(after[0] - before[0]) < 1e-9 && Math.abs(after[1] - before[1]) < 1e-9, 'momentum');
            assert.ok(after[2] <= before[2] + 1e-9, `energy ${before[2]} -> ${after[2]}`);
        }
        for (const a of stones) for (const b of stones) if (a !== b) assert.ok(gap(a, b) > -0.002, `overlap ${gap(a, b)}`);
    }
});

test('the result does not depend on which stone was thrown first', () => {
    const cluster = () => [rock(0.08, TEE - 2, 0, 2.2, 0.5), rock(0, TEE - 0.6), rock(0.15, TEE - 0.6 + Math.sqrt(D * D - 0.0225)), rock(-0.17, TEE - 0.6 + Math.sqrt(D * D - 0.0289))];
    const one = settle(cluster());
    const two = settle(cluster().reverse()).reverse();
    one.forEach((s, i) => assert.ok(Math.hypot(s.x - two[i].x, s.y - two[i].y) < 1e-6));
});

test('the computer sees the same hits the game plays', () => {
    let worst = 0, over = 0, n = 0;
    for (const [weight, off] of [[33, 0], [36, 0.1], [40, 0], [46, 0.12], [62, 0], [62, 0.13], [62, -0.2], [85, 0.1], [85, 0]]) {
        const board = [{ x: 0.2, y: TEE - 0.5, t: 0 }, { x: 0.2, y: TEE - 0.5 + D, t: 1 }, { x: -0.7, y: TEE + 0.4, t: 0 }];
        const shot = { weight, turns: 2.5, spin: 1, aim: 0 };
        // Find the aim that arrives at the target
        const probe = thrown(weight, 2.5);
        while (probe.y < TEE - 0.8 && Physics.simulate([probe], 1 / 240, 'none')) { /* roll */ }
        shot.aim = Math.atan2(0.2 + off - probe.x, TEE - 1.8) * 180 / Math.PI;
        const fast = Engine.play(board, 1, 10, shot);
        const real = settle([...board.map(s => rock(s.x, s.y)), thrown(weight, 2.5, shot.aim)])
            .filter(s => s.y < Physics.POSITIONS.farBackLine + R && Math.abs(s.x) < Physics.SHEET.width / 2 - R);
        assert.equal(fast.length, real.length, `weight ${weight}, offset ${off}: stones left`);
        fast.forEach((s, i) => { const d = Math.hypot(s.x - real[i].x, s.y - real[i].y); worst = Math.max(worst, d); n++; if (d > 0.1) over++; });
    }
    assert.ok(over / n < 0.15 && worst < 0.4, `${over} of ${n} stones over 10 cm off, worst ${worst.toFixed(2)} m`);
});
