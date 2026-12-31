// ============================================================
// LEARN TO CURL: five one-minute lessons, one idea each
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

    // Why a rock isn't where it should be, in plain words
    function whatHappened(rock) {
        if (Math.abs(rock.x) > POSITIONS.halfWidth - STONE.radius - 0.05) return 'It hit the side. Aim closer to the middle.';
        if (!rock.active && rock.y < TEE) return 'It stopped short of the hog line, so it comes off. Use more weight.';
        if (isGuard(rock)) return 'It stopped in front of the rings. Use a little more weight.';
        return 'It slid through the rings. Use less weight.';
    }

    // team: the player is always red. x and y are feet from the button
    // (y negative = in front of it).
    const LESSONS = [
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
            id: 'draw', title: 'Draw', zone: 'house',
            text: 'A draw stops in the rings. In curls right, so aim about 2.5\u00B0 left. Out curls left, so aim right. Set Weight to Draw.',
            stones: [],
            judge({ rock }) {
                if (!inHouse(rock)) return { ok: false, text: whatHappened(rock) };
                return { ok: true, text: toButton(rock) <= HOUSE.fourFoot + STONE.radius ? 'Beautiful, right by the button!' : 'In the rings! The rock closest to the button scores.' };
            },
        },
        {
            id: 'takeout', title: 'Takeout',
            text: 'Knock the yellow rock out of the rings. Faster rocks curl less, so aim only about 1\u00B0 to the side. Set Weight to Takeout.',
            stones: [{ team: 'yellow', x: 0, y: 0 }],
            judge({ rock, others }) {
                if (!inHouse(others[0])) return { ok: true, text: inHouse(rock) ? 'Gone, and your rock stayed. Perfect!' : 'Gone! Nice hit.' };
                if (rock.hasHitStone) return { ok: false, text: 'You hit it, but it stayed in the rings. Use more weight.' };
                if (!rock.active && rock.y < TEE) return { ok: false, text: whatHappened(rock) };
                return { ok: false, text: rock.x > 0 ? 'You missed on the right. Aim a little more left.' : 'You missed on the left. Aim a little more right.' };
            },
        },
        {
            id: 'sweep', title: 'Sweeping', zone: 'house',
            text: 'This throw is set for you and is too light. Tap THROW, then hold SWEEP. Sweeping carries a rock farther and keeps it straighter.',
            stones: [],
            preset: { aim: -2.5, weight: 25 },
            judge({ rock }) {
                if (inHouse(rock)) return { ok: true, text: 'You swept it into the rings!' };
                if (isGuard(rock) || !rock.active) return { ok: false, text: 'It came up short. Start sweeping sooner and keep holding.' };
                return { ok: false, text: whatHappened(rock) };
            },
        },
        {
            id: 'hammer', title: 'The hammer', hammer: true,
            text: 'The last rock is called the hammer, and it is yours. Yellow is winning this end. Draw closer to the button, or knock yellow away.',
            stones: [{ team: 'yellow', x: 3, y: 1 }],
            judge({ rock, others }) {
                const yellow = inHouse(others[0]) ? toButton(others[0]) : Infinity;
                if (inHouse(rock) && toButton(rock) < yellow) return { ok: true, text: 'Closest to the button. You score!' };
                if (yellow === Infinity) return { ok: false, text: 'Yellow is gone, but your rock left too, so nobody scores. Try to keep yours in the rings.' };
                if (inHouse(rock)) return { ok: false, text: 'In the rings, but yellow is still closer. Get nearer the button.' };
                return { ok: false, text: whatHappened(rock) };
            },
        },
    ].map((l) => ({ ...l, stones: l.stones.map((s) => ({ team: s.team, x: s.x * FT, y: TEE + s.y * FT })) }));

    return { LESSONS };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = CurlingLessons;
