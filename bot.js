// ============================================================
// CURLING BOT — plays Yellow in 1-player games
// The thinking is in bot-engine.js. This file connects it to the page:
// reading the game, moving the sliders, throwing and sweeping.
// ============================================================

const CurlingBot = (() => {
    const Engine = CurlingEngine;
    const THINK_MS = 1600;   // longest the bot may think
    const SLICE_MS = 10;     // work this long, then let the page draw
    const BOT = 1;           // Yellow in engine terms (Red = 0)

    let difficulty = 'medium';
    let isThinking = false;
    let plan = null;         // { x, y } where the bot's stone should stop, or null for hits
    let judgement = 0;       // how badly the sweepers misread this stone

    const clamp = (val, min, max) => Math.max(min, Math.min(max, val));
    const teamIndex = (team) => team === 'yellow' ? 1 : 0;

    function readGame(gs) {
        return {
            board: gs.stones.filter(s => s.active).map(s => ({ x: s.x, y: s.y, t: teamIndex(s.team) })),
            team: BOT,
            hammer: teamIndex(gs.hammer),
            thrown: gs.redThrown + gs.yellowThrown,
            score: [gs.redScore, gs.yellowScore],
            endsLeft: Math.max(1, gs.totalEnds - gs.currentEnd + 1),
        };
    }

    // Think in short slices so the page stays smooth on phones
    function decide(game, done) {
        const started = performance.now();
        const search = Engine.think(game, {
            level: difficulty,
            deadline: () => performance.now() - started > THINK_MS,
        });
        (function slice() {
            const until = performance.now() + SLICE_MS;
            let r;
            try {
                do { r = search.next(); } while (!r.done && performance.now() < until);
            } catch (e) {
                // Never leave the player waiting: throw a plain draw instead
                console.error('[Bot] thinking failed:', e);
                r = { done: true, value: { shot: { name: 'draw', aim: 0, weight: 32, spin: 1, turns: 2.5 } } };
            }
            if (r.done) done(r.value.shot, performance.now() - started);
            else setTimeout(slice, 0);
        })();
    }

    // --------------------------------------------------------
    // SLIDER ANIMATION
    // --------------------------------------------------------
    function animateSliders(aim, weight, spin, spinAmount, callback) {
        const aimSlider = document.getElementById('aim-slider');
        const weightSlider = document.getElementById('weight-slider');
        const spinAmountSlider = document.getElementById('spin-amount-slider');

        const startAim = parseFloat(aimSlider.value);
        const startWeight = parseFloat(weightSlider.value);
        const startSpin = parseFloat(spinAmountSlider.value);

        const targetAim = clamp(aim, -5, 5);
        const targetWeight = clamp(weight, 0, 100);
        const targetSpin = clamp(spinAmount, 2.5, 5);

        // Set spin direction immediately
        if (spin >= 0) {
            document.getElementById('spin-cw').classList.add('active');
            document.getElementById('spin-ccw').classList.remove('active');
            document.getElementById('spin-value').textContent = 'In-turn';
        } else {
            document.getElementById('spin-ccw').classList.add('active');
            document.getElementById('spin-cw').classList.remove('active');
            document.getElementById('spin-value').textContent = 'Out-turn';
        }

        const duration = 600;
        const startTime = performance.now();

        function tick(now) {
            const t = Math.min(1, (now - startTime) / duration);
            // Ease in-out
            const ease = t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t;

            const curAim = startAim + (targetAim - startAim) * ease;
            const curWeight = startWeight + (targetWeight - startWeight) * ease;
            const curSpin = startSpin + (targetSpin - startSpin) * ease;

            aimSlider.value = curAim;
            weightSlider.value = curWeight;
            spinAmountSlider.value = curSpin;

            // Update display labels
            document.getElementById('aim-value').textContent = curAim.toFixed(1) + '°';
            document.getElementById('weight-value').textContent = CurlingPhysics.weightLabel(curWeight);
            document.getElementById('spin-amount-value').textContent = curSpin.toFixed(1);

            if (t < 1) {
                requestAnimationFrame(tick);
            } else {
                // Ensure final values are exact
                aimSlider.value = targetAim;
                weightSlider.value = targetWeight;
                spinAmountSlider.value = targetSpin;
                document.getElementById('aim-value').textContent = targetAim.toFixed(1) + '°';
                document.getElementById('weight-value').textContent = CurlingPhysics.weightLabel(targetWeight);
                document.getElementById('spin-amount-value').textContent = targetSpin.toFixed(1);

                if (callback) callback();
            }
        }

        requestAnimationFrame(tick);
    }

    // --------------------------------------------------------
    // SWEEPING
    // --------------------------------------------------------
    // Picture where the stone ends up with no, light and hard sweeping, and
    // call for whichever leaves the best result. Sweepers misjudge weight a
    // little, more so on the lower levels.
    const SWEEP_MISREAD = { medium: 0.025, hard: 0.01 };
    let nextSweepCheck = 0;
    let sweepCall = 'none';

    function decideSweep(bridge) {
        const gs = bridge.gameState;
        const stone = gs.deliveredStone;
        if (!stone || !stone.moving || stone.team !== 'yellow' || difficulty === 'easy') return 'none';
        // Sweep only our stone, in front of the tee line, before it hits anything
        if (stone.y < 18 || stone.y > CurlingPhysics.POSITIONS.farTeeLine || stone.hasHitStone) return 'none';

        const now = performance.now();
        if (now < nextSweepCheck) return sweepCall;
        nextSweepCheck = now + 200;

        const live = gs.stones.filter(s => s.active);
        const me = live.indexOf(stone);
        const stones = live.map(s => ({
            x: s.x, y: s.y, vx: s.vx, vy: s.vy, omega: s.omega, t: teamIndex(s.team),
        }));
        stones[me].vx *= 1 + judgement;
        stones[me].vy *= 1 + judgement;

        const game = readGame(gs);
        const ctx = { hammer: game.hammer, values: Engine.outcomeValues(game) };
        let best = -Infinity;
        for (const level of ['none', 'light', 'hard']) {
            const after = Engine.finish(stones, me, level);
            let v;
            if (plan) {
                const mine = after.find(s => s.me);
                v = mine ? -Math.hypot(mine.x - plan.x, mine.y - plan.y) : -10;
            } else {
                v = 1 - Engine.evaluate(after, ctx, game.thrown);
            }
            if (level === 'none') v += plan ? 0.1 : 0.01; // don't sweep for nothing
            if (v > best) { best = v; sweepCall = level; }
        }
        return sweepCall;
    }

    // --------------------------------------------------------
    // TAKE TURN
    // --------------------------------------------------------
    function takeTurn(bridge) {
        if (isThinking) return;
        isThinking = true;

        const thinkingEl = document.getElementById('bot-thinking');
        if (thinkingEl) thinkingEl.style.display = 'flex';

        const gs = bridge.gameState;
        const game = readGame(gs);
        // If the player leaves, restarts or switches mode meanwhile, drop the throw
        const stillOurTurn = () => {
            const g = bridge.gameState; // a new game is a new object
            return g === gs && g.botMode && !g.onlineMode &&
                g.currentTeam === 'yellow' && g.redThrown + g.yellowThrown === game.thrown;
        };
        // The player may be watching a replay: wait for it, then carry on
        const whenReady = (go) => {
            if (!stillOurTurn()) return stop();
            if (gs.phase !== 'aiming' || gs.isReplaying) return setTimeout(() => whenReady(go), 300);
            go();
        };
        const stop = () => {
            isThinking = false;
            if (thinkingEl) thinkingEl.style.display = 'none';
        };

        decide(game, (shot, ms) => whenReady(() => {
            // Draws and guards have a spot to sweep to; hits are judged on the result
            const after = Engine.play(game.board, BOT, game.thrown, shot);
            const mine = after.length === game.board.length + 1 ? after[after.length - 1] : null;
            const undisturbed = game.board.every((s, i) => after[i] && after[i].x === s.x && after[i].y === s.y);
            plan = mine && undisturbed ? { x: mine.x, y: mine.y } : null;
            judgement = (Math.random() * 2 - 1) * (SWEEP_MISREAD[difficulty] || 0);
            sweepCall = 'none';
            nextSweepCheck = 0;

            const thrown = Engine.withError(shot, Engine.throwError(Engine.SKILL[difficulty]));
            console.log(`[Bot] ${shot.name}: aim=${thrown.aim.toFixed(2)}° weight=${thrown.weight}% ` +
                `spin=${thrown.spin > 0 ? 'CW' : 'CCW'} rot=${thrown.turns} (${ms.toFixed(0)} ms)`);

            animateSliders(thrown.aim, thrown.weight, thrown.spin, thrown.turns, () => {
                setTimeout(() => whenReady(() => {
                    stop();
                    document.getElementById('throw-btn').disabled = false;
                    document.getElementById('throw-btn').click();
                }), 300);
            });
        }));
    }

    // --------------------------------------------------------
    // PUBLIC API
    // --------------------------------------------------------
    return {
        takeTurn,
        decideSweep,
        setDifficulty(d) {
            if (Engine.SKILL[d]) difficulty = d;
        },
        getDifficulty() { return difficulty; },
        isThinking() { return isThinking; },
    };
})();
