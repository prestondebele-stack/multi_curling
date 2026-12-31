// ============================================================
// LEARN TO CURL: short lessons, one idea each. First why rocks curl and where to
// aim, then the shots.
// What each lesson says, how the ice is set up, and how a shot is judged.
// The screen side (startLesson, finishLesson) is in game.js.
// ============================================================
const CurlingLessons = (() => {
    'use strict';
    const Physics = typeof CurlingPhysics !== 'undefined' ? CurlingPhysics : require('./physics.js');
    const { HOUSE, STONE, POSITIONS } = Physics;
    const FT = 0.3048;
    const TEE = POSITIONS.farTeeLine;
    const RINGS = HOUSE.twelveFoot + STONE.radius; // touching the rings counts

    const toButton = (s) => Math.hypot(s.x, s.y - TEE);
    const inHouse = (s) => s.active && toButton(s) <= RINGS;
    const isGuard = (s) => s.active && !inHouse(s) && s.y < TEE;

    // Where to aim (degrees) so a rock of this weight curls back to the middle.
    // Found by throwing one straight and seeing how far it curls by the tee line.
    const aims = new Map();
    function aimFor(weight, spin) {
        if (!aims.has(weight)) {
            const v = Physics.weightToSpeed(weight);
            const s = { x: 0, y: 1, vx: 0, vy: v, omega: Physics.rotationsToAngularVelocity(2.5, v), angle: 0, active: true, moving: true };
            while (s.y < TEE && Physics.simulate([s], 1 / 240, 'none')) { /* slide */ }
            aims.set(weight, Math.atan2(s.x, s.y - 1) * 180 / Math.PI);
        }
        return -spin * aims.get(weight);
    }

    // Aimed to the side the rock curls toward: the most common beginner mistake
    function wrongSide({ aim, spin }) {
        if (aim * spin < 0.3) return null;
        return spin > 0
            ? 'In curls right and you aimed right, so it went even farther right. Aim left and let it curl back.'
            : 'Out curls left and you aimed left, so it went even farther left. Aim right and let it curl back.';
    }

    // Missed to one side
    const aimMore = (rock) => rock.x > 0 ? 'It finished too far right. Aim a little more left.' : 'It finished too far left. Aim a little more right.';

    // Why a rock isn't where it should be, in plain words
    function whatHappened(rock) {
        if (Math.abs(rock.x) > POSITIONS.halfWidth - STONE.radius - 0.05) return 'It hit the side. Aim closer to the middle.';
        if (!rock.active && rock.y < TEE) return 'It stopped short of the hog line, so it comes off. Use more weight.';
        if (isGuard(rock)) return 'It stopped in front of the rings. Use a little more weight.';
        return 'It slid through the rings. Use less weight.';
    }

    // Did the shot touch the guard (always the first rock in these setups)?
    const guardMoved = (lesson, others) => !others[0].active ||
        Math.hypot(others[0].x - lesson.stones[0].x, others[0].y - lesson.stones[0].y) > 0.02;

    // Bumping the yellow rock off the button and lying there instead
    function judgeBump(rock, yellow, shot) {
        if (inHouse(rock) && (!inHouse(yellow) || toButton(rock) < toButton(yellow))) return null; // made it
        if (Math.hypot(yellow.x, yellow.y - TEE) < 0.02) { // never touched
            if (wrongSide(shot)) return wrongSide(shot);
            if (inHouse(rock) && rock.y < TEE - STONE.radius) return 'It stopped before it reached yellow. Use a little more weight.';
            return isGuard(rock) || (!rock.active && rock.y < TEE) ? whatHappened(rock) : aimMore(rock);
        }
        if (inHouse(rock)) return 'You touched it, but yellow is still closer. Use a little more weight.';
        return 'You hit it off-center, so your rock rolled away. Point the dashed line right at the broom.';
    }

    // demo:   a throw the lesson can make first ("Show me")
    // team: the player is always red. x and y are feet from the button
    // (y negative = in front of it).
    // steps:  throws that are set up for the player, to watch and compare
    // lock:   controls set for the player; broom: show where to aim
    const LESSONS = [
        {
            id: 'curl', title: 'How a rock curls', stones: [],
            steps: [
                {
                    preset: { aim: 0, weight: 32, spin: 1 }, label: 'In',
                    text: 'Curling rocks do not go straight. The slow turn of the handle makes them bend, or curl. This one turns In and is aimed right at the button. Tap THROW and watch.',
                    after: 'You aimed along the dashed line, but In curled it about 6 feet to the right.',
                },
                {
                    preset: { aim: 0, weight: 32, spin: -1 }, label: 'Out',
                    text: 'Now the same throw, but turning Out. Which way will it go?',
                    after: 'Out curls left. In curls right. So if you aim straight at your target, you will miss it!',
                },
            ],
        },
        {
            id: 'aim', title: 'Where to aim', stones: [], broom: true,
            preset: { weight: 32 }, lock: ['weight'],
            text: 'Aim to one side and let the rock curl back. Pick In or Out and a broom shows you where to aim. Move Aim until the dashed line points at the broom, then throw.',
            judge({ rock, shot }) {
                if (toButton(rock) <= HOUSE.fourFoot + STONE.radius) return { ok: true, text: 'It curled right back to the button. That is how every shot works: aim to the side, let it curl.' };
                return { ok: false, text: wrongSide(shot) || aimMore(rock) };
            },
        },
        {
            id: 'speed', title: 'Speed changes curl', stones: [],
            steps: [
                {
                    preset: { aim: 0, weight: 32, spin: 1 }, label: 'Slow',
                    text: 'Speed matters too. First a slow rock, turning In and aimed straight. Tap THROW.',
                    after: 'A slow rock has a lot of time to curl: about 6 feet.',
                },
                {
                    preset: { aim: 0, weight: 65, spin: 1 }, label: 'Fast',
                    text: 'Now a fast rock with the same aim and the same turn.',
                    after: 'The fast one curled less than 2 feet. Slow shot: aim well to the side. Fast shot: aim close to your target.',
                },
            ],
        },
        {
            id: 'guard', title: 'Guard', zone: 'guard',
            text: 'A guard sits in front of the rings and protects what is behind it. Pick In or Out, set Weight to Guard, and throw.',
            stones: [],
            judge({ rock }) {
                if (isGuard(rock)) return { ok: true, text: 'That is a guard! The other team now has to get around it.' };
                if (inHouse(rock)) return { ok: false, text: 'It reached the rings. Use a little less weight.' };
                return { ok: false, text: whatHappened(rock) };
            },
        },
        {
            id: 'draw', title: 'Draw to the button', zone: 'house', broom: true,
            text: 'A draw is a slow rock that stops in the rings, so it curls a lot. Pick In or Out, set Weight to Draw, then aim at the broom, well to the side.',
            stones: [],
            judge({ rock, shot }) {
                if (!inHouse(rock)) return { ok: false, text: wrongSide(shot) || whatHappened(rock) };
                return { ok: true, text: toButton(rock) <= HOUSE.fourFoot + STONE.radius ? 'Beautiful, right by the button!' : 'In the rings! The rock closest to the button scores.' };
            },
        },
        {
            id: 'takeout', title: 'Takeout', broom: true,
            text: 'Knock the yellow rock out. Pick In or Out, then raise Weight to Takeout and watch the broom move in: a fast rock curls less, so you aim closer.',
            stones: [{ team: 'yellow', x: 0, y: 0 }],
            judge({ rock, others, shot }) {
                if (!inHouse(others[0])) return { ok: true, text: inHouse(rock) ? 'Gone, and your rock stayed. Perfect!' : 'Gone! Nice hit.' };
                if (rock.hasHitStone) return { ok: false, text: 'You hit it, but it stayed in the rings. Use more weight.' };
                if (!rock.active && rock.y < TEE) return { ok: false, text: whatHappened(rock) };
                return { ok: false, text: wrongSide(shot) || (rock.x > 0 ? 'You missed on the right. Aim a little more left.' : 'You missed on the left. Aim a little more right.') };
            },
        },
        {
            id: 'sweep', title: 'Sweeping', zone: 'house',
            text: 'This throw is set for you and is too light. Tap THROW, then hold SWEEP. Sweeping carries a rock farther and keeps it straighter.',
            stones: [],
            preset: { aim: -2.5, weight: 25, spin: 1 }, lock: ['aim', 'spin', 'weight'],
            judge({ rock }) {
                if (inHouse(rock)) return { ok: true, text: 'You swept it into the rings!' };
                if (isGuard(rock) || !rock.active) return { ok: false, text: 'It came up short. Start sweeping sooner and keep holding.' };
                return { ok: false, text: whatHappened(rock) };
            },
        },
        {
            id: 'around', title: 'Curl around a guard', broom: true,
            text: 'A yellow guard blocks the straight path to the button. That is why curl matters: aim at the broom, slide past the guard, and curl in behind it. Draw weight.',
            stones: [{ team: 'yellow', x: 0, y: -11 }],
            demo: { spin: 1, weight: 32, after: 'It started left of the guard, then curled in behind it as it slowed down. Rocks curl most near the end. Now you try.' },
            judge({ rock, others, shot }) {
                if (guardMoved(this, others)) return { ok: false, text: wrongSide(shot) || 'You hit the guard. Aim a little wider, so the rock has room to pass before it curls.' };
                if (inHouse(rock)) return { ok: true, text: 'You went around it! Now that guard protects your rock.' };
                return { ok: false, text: wrongSide(shot) || whatHappened(rock) };
            },
        },
        {
            id: 'side', title: 'Pick the open side', broom: true,
            text: 'This guard sits a little to the left. In starts out left and curls right. Out starts right and curls left. Which one has a clear path? Draw to the rings.',
            stones: [{ team: 'yellow', x: -1.5, y: -11 }],
            demo: { spin: -1, weight: 32, after: 'The guard is on the left, so go right: Out starts on the open side and curls back in. Now you try.' },
            judge({ rock, others, shot }) {
                if (guardMoved(this, others)) {
                    return { ok: false, text: shot.spin > 0 ? 'In starts out to the left, right where the guard is. Try Out: it starts on the open side.' : 'You hit the guard. Aim a little more right.' };
                }
                if (inHouse(rock)) return { ok: true, text: 'Clear path, and into the rings. Good players look for the open side first.' };
                return { ok: false, text: wrongSide(shot) || whatHappened(rock) };
            },
        },
        {
            id: 'bump', title: 'Bump it back', broom: true,
            text: 'Yellow is on the button. You do not have to blast it: bump it back and take its place. Set Weight to Hack, a little faster than a draw, and aim at the broom.',
            stones: [{ team: 'yellow', x: 0, y: 0 }],
            demo: { spin: 1, weight: 38, after: 'Hit it full and yellow takes the speed and slides back, while your rock nearly stops where they met. Now you try.' },
            judge({ rock, others, shot }) {
                const miss = judgeBump(rock, others[0], shot);
                return miss ? { ok: false, text: miss } : { ok: true, text: 'Bumped! Yellow moved back and your rock is closest now.' };
            },
        },
        {
            id: 'both', title: 'Around and bump', broom: true,
            text: 'Put it together. Yellow is on the button behind a guard. Curl In around the guard, with a little more than Draw weight, and bump yellow back.',
            stones: [{ team: 'yellow', x: 0.5, y: -11 }, { team: 'yellow', x: 0, y: 0 }],
            demo: { spin: 1, weight: 36, after: 'Slow enough to curl around the guard, fast enough to move yellow. Too fast and it would not curl enough. Now you try.' },
            judge({ rock, others, shot }) {
                if (guardMoved(this, others)) return { ok: false, text: wrongSide(shot) || (shot.spin < 0 ? 'The guard blocks that side. Try In, which starts on the left.' : 'You hit the guard. Aim a little wider, or use less weight so it curls more.') };
                const miss = judgeBump(rock, others[1], shot);
                return miss ? { ok: false, text: miss } : { ok: true, text: 'Around the guard and yellow is bumped. That is a shot good teams play!' };
            },
        },
        {
            id: 'hammer', title: 'The hammer', hammer: true,
            text: 'The last rock is called the hammer, and it is yours. Yellow is winning this end. Draw closer to the button, or knock yellow away. No broom this time: remember which way it curls!',
            stones: [{ team: 'yellow', x: 3, y: 1 }],
            judge({ rock, others, shot }) {
                const yellow = inHouse(others[0]) ? toButton(others[0]) : Infinity;
                if (inHouse(rock) && toButton(rock) < yellow) return { ok: true, text: 'Closest to the button. You score!' };
                if (yellow === Infinity) return { ok: false, text: 'Yellow is gone, but your rock left too, so nobody scores. Try to keep yours in the rings.' };
                if (inHouse(rock)) return { ok: false, text: 'In the rings, but yellow is still closer. Get nearer the button.' };
                return { ok: false, text: wrongSide(shot) || whatHappened(rock) };
            },
        },
    ].map((l) => ({ ...l, stones: l.stones.map((s) => ({ team: s.team, x: s.x * FT, y: TEE + s.y * FT })) }));

    return { LESSONS, aimFor };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = CurlingLessons;
