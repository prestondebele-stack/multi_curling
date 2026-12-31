// Learn to Curl: following a lesson's own advice must pass it, and the usual
// beginner misses must get the right hint.
const test = require('node:test');
const assert = require('node:assert/strict');
const Physics = require('../physics.js');
const { LESSONS, aimFor } = require('../lessons.js');

const { STONE, POSITIONS } = Physics;
const rock = (team, x, y) => ({ team, x, y, vx: 0, vy: 0, omega: 0, angle: 0, active: true, moving: false });

// Same rules for leaving play as the game
function play(id, { weight, aim = 0, spin = 1, sweep = 'none' }) {
    const lesson = LESSONS.find((l) => l.id === id);
    const v = Physics.weightToSpeed(weight), a = aim * Math.PI / 180;
    const thrown = { ...rock('red', 0, 1), vx: v * Math.sin(a), vy: v * Math.cos(a), omega: Physics.rotationsToAngularVelocity(2.5, v) * spin, moving: true };
    const others = lesson.stones.map((s) => rock(s.team, s.x, s.y));
    const off = (s) => { s.active = false; s.moving = false; s.vx = s.vy = 0; };
    let moving = true;
    while (moving) {
        const before = others.map((s) => s.moving);
        moving = Physics.simulate([thrown, ...others], 1 / 240, sweep);
        if (others.some((s, i) => s.moving && !before[i])) thrown.hasHitStone = true;
        for (const s of [thrown, ...others]) {
            if (s.active && (s.y > POSITIONS.farBackLine + STONE.radius || Math.abs(s.x) > POSITIONS.halfWidth - STONE.radius)) off(s);
        }
    }
    if (!thrown.hasHitStone && thrown.y - STONE.radius < POSITIONS.farHogLine) off(thrown);
    return lesson.judge({ rock: thrown, others, shot: { aim, weight, spin } });
}

test('lessons: doing what the lesson says passes it, with either handle', () => {
    for (const spin of [1, -1]) {
        for (const weight of [20, 23, 26]) assert.ok(play('guard', { weight, spin }).ok, `guard ${weight}`);
        for (const weight of [29, 32, 35]) assert.ok(play('draw', { weight, aim: -2.5 * spin, spin }).ok, `draw ${weight}`);
        for (const weight of [56, 65, 74]) assert.ok(play('takeout', { weight, aim: -1 * spin, spin }).ok, `takeout ${weight}`);
    }
    assert.ok(play('hammer', { weight: 32, aim: -2.5 }).ok);
});

test('lessons: the set throws do what the lesson says they do', () => {
    const feet = ({ aim, weight, spin }) => {
        const v = Physics.weightToSpeed(weight);
        const s = { ...rock('red', 0, 1), vy: v, omega: Physics.rotationsToAngularVelocity(2.5, v) * spin, moving: true };
        assert.equal(aim, 0);
        while (s.y < POSITIONS.farTeeLine && Physics.simulate([s], 1 / 240, 'none')) { /* slide */ }
        return s.x / 0.3048;
    };
    const [inTurn, outTurn] = LESSONS.find((l) => l.id === 'curl').steps.map((s) => feet(s.preset));
    assert.ok(inTurn > 5.5 && inTurn < 6.5 && outTurn < -5.5 && outTurn > -6.5, `${inTurn} ${outTurn}`);
    const [slow, fast] = LESSONS.find((l) => l.id === 'speed').steps.map((s) => feet(s.preset));
    assert.ok(slow > 5.5 && fast > 0.8 && fast < 2, `${slow} ${fast}`);
});

test('lessons: aiming at the broom works, and it moves in as the weight goes up', () => {
    for (const spin of [1, -1]) {
        assert.ok(play('aim', { weight: 32, aim: aimFor(32, spin), spin }).ok);
        for (const weight of [29, 32, 35]) assert.ok(play('draw', { weight, aim: aimFor(weight, spin), spin }).ok);
        for (const weight of [56, 65, 74, 90]) assert.ok(play('takeout', { weight, aim: aimFor(weight, spin), spin }).ok);
        assert.ok(Math.abs(aimFor(32, spin)) > 2 * Math.abs(aimFor(65, spin)));
        // Straight at the button misses it
        assert.ok(!play('aim', { weight: 32, aim: 0, spin }).ok);
    }
    assert.match(play('aim', { weight: 32, aim: 1.5, spin: 1 }).text, /In curls right and you aimed right/);
    assert.match(play('aim', { weight: 32, aim: -1.5, spin: -1 }).text, /Out curls left and you aimed left/);
});

test('lessons: every "Show me" throw makes the shot, and following the broom does too', () => {
    const demos = LESSONS.filter((l) => l.demo);
    assert.equal(demos.length, 4);
    for (const { id, demo: { weight, spin } } of demos) {
        // The slider moves in steps of 0.05, and nobody is perfect
        for (const off of [-0.1, 0, 0.1]) assert.ok(play(id, { weight, spin, aim: aimFor(weight, spin) + off }).ok, `${id} ${off}`);
    }
    for (const spin of [1, -1]) {
        for (const weight of [37, 42, 48]) assert.ok(play('bump', { weight, spin, aim: aimFor(weight, spin) }).ok, `bump ${weight}`);
        assert.ok(play('around', { weight: 32, spin, aim: aimFor(32, spin) }).ok);
    }
});

test('lessons: the guard setups explain what went wrong', () => {
    assert.match(play('around', { weight: 32, aim: 2, spin: -1 }).text, /wider/);
    assert.match(play('side', { weight: 32, aim: aimFor(32, 1), spin: 1 }).text, /Try Out/);
    assert.match(play('bump', { weight: 30, aim: aimFor(30, 1) }).text, /more weight/);
    assert.match(play('bump', { weight: 38, aim: 1 }).text, /Aim left/);
    assert.match(play('both', { weight: 60, aim: 0 }).text, /less weight/);
});

test('lessons: the sweeping lesson needs the sweep', () => {
    const { preset } = LESSONS.find((l) => l.id === 'sweep');
    assert.ok(!play('sweep', preset).ok);
    assert.ok(play('sweep', { ...preset, sweep: 'hard' }).ok);
});

test('lessons: a miss says what to change', () => {
    assert.match(play('guard', { weight: 5 }).text, /more weight/);
    assert.match(play('guard', { weight: 32 }).text, /less weight/);
    assert.match(play('draw', { weight: 24, aim: -2.5 }).text, /more weight/);
    assert.match(play('draw', { weight: 45, aim: -2.5 }).text, /less weight/);
    assert.match(play('takeout', { weight: 65, aim: 0.2 }).text, /more left/);
    assert.match(play('takeout', { weight: 65, aim: -4 }).text, /more right/);
    assert.match(play('takeout', { weight: 0 }).text, /more weight/);
    assert.match(play('hammer', { weight: 30, aim: -4 }).text, /closer/);
});
