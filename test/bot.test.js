// The computer player: rules, physics and textbook calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const Engine = require('../bot-engine.js');
const Physics = require('../physics.js');

const TEE = Physics.POSITIONS.farTeeLine;
const HOG = Physics.POSITIONS.farHogLine;
const R = Physics.STONE.radius;
const BOT = 1, HUMAN = 0;

const game = (over) => ({ board: [], team: BOT, hammer: BOT, thrown: 15, score: [0, 0], endsLeft: 1, ...over });
const call = (g, level = 'hard') => {
    const { shot } = Engine.thinkNow(g, { level });
    return { shot, after: Engine.play(g.board, g.team, g.thrown, shot) };
};
// Good calls should not depend on luck: ask several times
const often = (n, min, fn) => {
    let ok = 0;
    const seen = [];
    for (let i = 0; i < n; i++) { const r = fn(); if (r.ok) ok++; seen.push(r.name); }
    assert.ok(ok >= min, `${ok}/${n} good calls: ${seen.join(', ')}`);
};

test('bot physics lands where the game physics lands', () => {
    for (const [aim, weight, spin, turns] of [[0, 32, 1, 2.5], [1.2, 25, -1, 4.5], [-0.8, 33, 1, 4.5]]) {
        const [fast] = Engine.play([], BOT, 0, { aim, weight, spin, turns });
        const v = Physics.weightToSpeed(weight), a = aim * Math.PI / 180;
        const s = {
            x: 0, y: 1, vx: v * Math.sin(a), vy: v * Math.cos(a), angle: 0, active: true, moving: true,
            omega: Physics.rotationsToAngularVelocity(turns, v) * spin,
        };
        while (Physics.simulate([s], 1 / 240, 'none')) { /* roll */ }
        assert.ok(Math.hypot(fast.x - s.x, fast.y - s.y) < 0.05, `off by ${Math.hypot(fast.x - s.x, fast.y - s.y)} m`);
    }
});

test('scoring: only stones closer than the best opposing stone count', () => {
    const at = (d, t) => ({ x: d, y: TEE, t });
    assert.equal(Engine.countEnd([], BOT), 0);
    assert.equal(Engine.countEnd([at(0.2, BOT), at(0.6, BOT), at(1, HUMAN), at(1.5, BOT)], BOT), 2);
    assert.equal(Engine.countEnd([at(0.2, HUMAN), at(0.6, BOT)], BOT), -1);
    assert.equal(Engine.countEnd([{ x: 0, y: HOG + 1, t: BOT }], BOT), 0);
});

test('free guard zone: a guard knocked out before the 6th stone goes back', () => {
    const guard = { x: 0, y: TEE - 3, t: HUMAN };
    const peel = Engine.listShots([guard], BOT, 5, false).find(s => s.name === 'Peel' &&
        !Engine.play([guard], BOT, 5, s).some(o => o.t === HUMAN));
    assert.ok(peel, 'a legal peel exists on the 6th stone');
    assert.deepEqual(Engine.play([guard], BOT, 4, peel), [guard]);
    assert.ok(!Engine.listShots([guard], BOT, 4, false).some(s => s.name === 'Peel'));
});

test('win probability follows the score, the hammer and the ends left', () => {
    const wp = (score, pts, endsLeft = 1) => Engine.winProbAfterEnd({ score, hammer: 0, endsLeft }, pts);
    assert.equal(wp([0, 0], 1), 1);
    assert.equal(wp([0, 0], -1), 0);
    assert.equal(wp([0, 1], 1), 1 - 0.749);                 // extra end, without hammer
    assert.ok(wp([0, 0], 0, 2) > wp([0, 0], 1, 2));         // tied, 2 to go: blank beats one
    assert.ok(wp([0, 0], 2, 2) > wp([0, 0], 0, 2));         // but two beats a blank
    for (let e = 1; e <= 10; e++) for (let d = -7; d < 7; d++) {
        assert.ok(Engine.hammerWinProb(e, d) <= Engine.hammerWinProb(e, d + 1));
    }
});

test('tied, last end, last stone: scores the winning point', () => {
    often(5, 5, () => {
        const { shot, after } = call(game({ board: [{ x: 0.7, y: TEE + 0.2, t: HUMAN }] }));
        return { ok: Engine.countEnd(after, BOT) > 0, name: shot.name };
    });
});

test('tied, two ends left, empty house, last stone: blanks to keep the hammer', () => {
    often(5, 5, () => {
        const { shot, after } = call(game({ endsLeft: 2 }));
        return { ok: Engine.countEnd(after, BOT) === 0, name: shot.name };
    });
});

test('down one with two ends left and a chance for two: goes for two, not one', () => {
    // Bot lies one; one open human stone sits second
    const board = [{ x: -0.5, y: TEE, t: BOT }, { x: 0.9, y: TEE - 0.2, t: HUMAN }];
    often(5, 5, () => {
        const { shot, after } = call(game({ board, score: [1, 0], endsLeft: 2 }));
        return { ok: Engine.countEnd(after, BOT) >= 2, name: shot.name };
    });
});

test('lead stones: guards when behind, no guards when protecting a lead', () => {
    const isGuard = (s) => /guard/i.test(s.name);
    often(6, 5, () => {
        const { shot } = call(game({ thrown: 0, hammer: HUMAN, score: [0, 3], endsLeft: 1 }));
        return { ok: !isGuard(shot), name: shot.name };
    });
    often(6, 5, () => {
        const { shot } = call(game({ thrown: 0, hammer: HUMAN, score: [1, 0], endsLeft: 1 }));
        return { ok: isGuard(shot), name: shot.name };
    });
});

test('does not leave an open shot stone sitting there with a lead', () => {
    // Up two in the last end: hit the open counter rather than play around it
    const board = [{ x: 0.3, y: TEE - 0.2, t: HUMAN }];
    often(5, 4, () => {
        const { shot, after } = call(game({ board, thrown: 9, score: [0, 2], endsLeft: 1 }));
        return { ok: !after.some(s => s.t === HUMAN), name: shot.name };
    });
});
