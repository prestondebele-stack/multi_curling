// ============================================================
// CURLING STRATEGY ENGINE (v134) — the bot's brain, no page code
//
// How it decides:
//   1. List every sensible shot for the stones in play.
//   2. Play each one out in the game's physics, with realistic misses,
//      then look at the opponent's best reply.
//   3. Score each result by the chance of WINNING THE GAME, given the
//      score, the ends left and who has the hammer.
//
// Because step 3 is about the game and not the end, the usual strategy
// follows from it: score two or blank with the hammer, force one or steal
// without it, keep it clean with a lead, pile up rocks when behind.
//
// Teams are 0 and 1. A board is an array of { x, y, t }.
// ============================================================

const CurlingEngine = (() => {
    const Phys = (typeof CurlingPhysics !== 'undefined') ? CurlingPhysics : require('./physics.js');
    const P = Phys.POSITIONS, H = Phys.HOUSE, R = Phys.STONE.radius;
    const TEE = P.farTeeLine, HOG = P.farHogLine, BACK = P.farBackLine;
    const WALL = Phys.SHEET.width / 2 - R;
    const HOUSE_R = H.twelveFoot + R;
    const START_Y = P.hack + 1.0;
    const G = 9.81, DEG = Math.PI / 180;

    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const teeDist = (s) => Math.hypot(s.x, s.y - TEE);
    const isGuard = (s) => s.y >= HOG && teeDist(s) > HOUSE_R;

    // --------------------------------------------------------
    // WIN PROBABILITY
    // Men's teams, 2014/15-2017/18, from Palmer, Geurts & Gunnlaugson,
    // "The Evolution of Curling Analytics" (CurlingZone, 2019), Table 3.
    // Row = ends left (1 = last end). Columns: chance for the team WITH the
    // hammer when it is down 3, 2, 1, tied, up 1, 2, 3.
    // --------------------------------------------------------
    const HAMMER_WP = [
        null,
        [0.014, 0.107, 0.413, 0.749, 0.903, 0.981, 0.998],
        [0.044, 0.137, 0.363, 0.648, 0.862, 0.952, 0.993],
        [0.067, 0.185, 0.396, 0.644, 0.835, 0.917, 0.976],
        [0.103, 0.211, 0.399, 0.638, 0.814, 0.918, 0.970],
        [0.111, 0.222, 0.417, 0.612, 0.804, 0.905, 0.960],
        [0.124, 0.249, 0.415, 0.601, 0.796, 0.891, 0.947],
        [0.130, 0.248, 0.421, 0.618, 0.797, 0.874, 0.930],
        [0.159, 0.256, 0.411, 0.623, 0.773, 0.873, 0.942],
    ];

    // Chance that the hammer team wins, leading by `diff` with `ends` to play
    function hammerWinProb(ends, diff) {
        const row = HAMMER_WP[clamp(ends, 1, HAMMER_WP.length - 1)];
        if (diff >= -3 && diff <= 3) return row[diff + 3];
        // Past the table: the odds keep shrinking by the last step's ratio
        const up = diff > 0;
        const a = up ? 1 - row[5] : row[1], b = up ? 1 - row[6] : row[0];
        const tail = b * Math.pow(clamp(b / a, 0.05, 0.6), Math.abs(diff) - 3);
        return up ? 1 - tail : tail;
    }

    // Team 0's chance of winning once this end is worth `pts` to the hammer
    // team (negative = stolen). A blank keeps the hammer.
    function winProbAfterEnd(game, pts) {
        const h = game.hammer;
        const lead0 = game.score[0] - game.score[1] + (h === 0 ? pts : -pts);
        const left = game.endsLeft - 1;
        if (left <= 0 && lead0 !== 0) return lead0 > 0 ? 1 : 0;
        const nextHammer = pts > 0 ? 1 - h : h;
        const p = hammerWinProb(Math.max(1, left), nextHammer === 0 ? lead0 : -lead0);
        return nextHammer === 0 ? p : 1 - p;
    }

    const MAXP = 5; // end results are grouped as -5..+5
    function outcomeValues(game) {
        const v = new Float64Array(2 * MAXP + 1);
        for (let k = -MAXP; k <= MAXP; k++) v[k + MAXP] = winProbAfterEnd(game, k);
        return v;
    }

    // --------------------------------------------------------
    // FAST PHYSICS (same model as physics.js)
    // The empty run from the hack to the far hog line is worked out once per
    // weight and rotation, and turned to suit the aim.
    // --------------------------------------------------------
    const RUN_Y = 30.4;
    const TURNS = [2.5, 4.5];           // rotations the bot uses: less curl, more curl
    const DT = 1 / 120;
    const F = Phys.FRICTION, C = Phys.CURL, SW = Phys.SWEEPING;

    function frictionMu(v) {
        return F.muKinetic + (F.muStatic - F.muKinetic) * Math.exp(-v / F.velocityTransition);
    }
    function curlAccel(omega, v, mu) {
        const a = Math.abs(omega);
        const eff = a < 2.5 ? a / 2.5 : a < 5 ? 1 : 5 / a;
        return C.curlCoefficient * eff * mu * G * Math.min(1 / (0.15 + v * v), 1.5);
    }

    const runs = new Map(); // "weight|turns" -> { run, path, stop } for clockwise spin, aim 0
    function getRun(weight, turns) {
        const key = weight + '|' + turns;
        let r = runs.get(key);
        if (r) return r;
        const dt = 1 / 240;
        let v = Phys.weightToSpeed(weight);
        let x = 0, y = START_Y, vx = 0, vy = v;
        let w = Phys.rotationsToAngularVelocity(turns, v);
        let run = null;
        const path = []; // x offset by range, every 0.25 m from 30 m
        let nextRange = 29;
        for (let i = 0; i < 24000; i++) {
            v = Math.hypot(vx, vy);
            if (v < 0.005 || y > BACK + 3) break;
            const mu = frictionMu(v), d = mu * G * dt / v, c = curlAccel(w, v, mu) * dt / v;
            const nx = vx - vx * d + vy * c, ny = vy - vy * d - vx * c;
            vx = nx; vy = ny;
            w -= w * 0.015 * dt;
            x += vx * dt; y += vy * dt;
            if (!run && y >= RUN_Y) run = { x, y, vx, vy, w };
            const range = Math.hypot(x, y - START_Y);
            if (range >= nextRange) { path.push(Math.atan2(x, y - START_Y)); nextRange += 0.25; }
        }
        r = { run, path, range: Math.hypot(x, y - START_Y), bend: Math.atan2(x, y - START_Y) };
        runs.set(key, r);
        return r;
    }

    // Aim (degrees) that sends the stone's centre through (tx, ty)
    function aimThrough(tx, ty, weight, spin, turns) {
        const r = getRun(weight, turns);
        const range = Math.hypot(tx, ty - START_Y);
        const i = (range - 29) / 0.25;
        const i0 = Math.floor(i);
        let bend;
        if (i0 >= 0 && i0 + 1 < r.path.length) bend = r.path[i0] + (r.path[i0 + 1] - r.path[i0]) * (i - i0);
        else bend = r.bend;
        return (Math.atan2(tx, ty - START_Y) - spin * bend) / DEG;
    }

    // Heaviest whole-number weight that stops at or short of this range
    function weightToReach(ty, tx, turns) {
        const range = Math.hypot(tx, ty - START_Y);
        let lo = 0, hi = 60;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (getRun(mid, turns).range <= range) lo = mid; else hi = mid - 1;
        }
        return lo;
    }

    // Working arrays, reused by every simulation
    const N = 18;
    const X = new Float64Array(N), Y = new Float64Array(N), VX = new Float64Array(N), VY = new Float64Array(N), W = new Float64Array(N);
    const ON = new Uint8Array(N), MOV = new Uint8Array(N);
    const D2 = 4 * R * R, D = 2 * R, REST = (1 + Phys.COLLISION.restitution) / 2;

    // Runs the working arrays until everything stops. `me` is the thrown stone.
    function settle(n, me, sweep) {
        const fm = SW.frictionReduction[sweep || 'none'], cm = SW.curlReduction[sweep || 'none'];
        let hit = false;
        for (let step = 0; step < 6000; step++) {
            let any = false;
            for (let i = 0; i < n; i++) {
                if (!MOV[i]) continue;
                let vx = VX[i], vy = VY[i];
                const v = Math.sqrt(vx * vx + vy * vy);
                if (v < 0.005) {
                    MOV[i] = 0; VX[i] = VY[i] = W[i] = 0;
                    if (i === me && !hit && Y[i] - R < HOG) ON[i] = 0; // hogged
                    continue;
                }
                any = true;
                const mu = frictionMu(v) * fm;
                const d = Math.min(1, mu * G * DT / v);
                const w = W[i];
                let c = 0;
                if (w > 0.05 || w < -0.05) c = curlAccel(w, v, mu) * cm * DT / v * (w > 0 ? 1 : -1);
                VX[i] = vx - vx * d + vy * c;
                VY[i] = vy - vy * d - vx * c;
                W[i] = w - w * 0.015 * DT;
                X[i] += VX[i] * DT; Y[i] += VY[i] * DT;
            }
            if (!any) break;
            for (let i = 0; i < n; i++) {
                if (!ON[i] || !MOV[i]) continue;
                for (let j = 0; j < n; j++) {
                    if (j === i || !ON[j] || (MOV[j] && j < i)) continue;
                    const dx = X[j] - X[i], dy = Y[j] - Y[i];
                    if (dy > D || dy < -D) continue;
                    const d2 = dx * dx + dy * dy;
                    if (d2 >= D2 || d2 < 1e-6) continue;
                    const dist = Math.sqrt(d2), nx = dx / dist, ny = dy / dist;
                    const rvx = VX[i] - VX[j], rvy = VY[i] - VY[j];
                    const vn = rvx * nx + rvy * ny;
                    if (vn <= 0) continue;
                    const q = REST * vn;
                    VX[i] -= q * nx; VY[i] -= q * ny;
                    VX[j] += q * nx; VY[j] += q * ny;
                    const vt = 0.15 * (rvx * -ny + rvy * nx) / R;
                    W[i] += vt; W[j] -= vt;
                    const sep = (D - dist) / 2 + 0.001;
                    X[i] -= nx * sep; Y[i] -= ny * sep;
                    X[j] += nx * sep; Y[j] += ny * sep;
                    MOV[j] = 1;
                    if (i === me || j === me) hit = true;
                }
            }
            for (let i = 0; i < n; i++) {
                if (!MOV[i]) continue;
                if ((Y[i] > BACK + R && VY[i] > 0) || X[i] > WALL || X[i] < -WALL || Y[i] < P.hack - 2) {
                    ON[i] = 0; MOV[i] = 0;
                }
            }
        }
    }

    // Free guard zone, as the game plays it: before the 6th stone, an
    // opponent's guard knocked out of play goes back and the thrown stone is off.
    function collect(board, team, thrown, me) {
        const out = [];
        let foul = false;
        for (let i = 0; i < board.length; i++) {
            const s = board[i];
            if (ON[i]) out.push({ x: X[i], y: Y[i], t: s.t });
            else if (thrown < 5 && s.t !== team && isGuard(s)) { out.push({ x: s.x, y: s.y, t: s.t }); foul = true; }
        }
        if (ON[me] && !foul) out.push({ x: X[me], y: Y[me], t: team });
        return out;
    }

    // Throw a shot. thrown = stones already thrown this end.
    function play(board, team, thrown, shot) {
        const weight = clamp(Math.round(shot.weight), 0, 100);
        const run = getRun(weight, shot.turns).run;
        if (!run) return board.slice(); // never reaches the hog line
        const n = board.length;
        for (let i = 0; i < n; i++) { X[i] = board[i].x; Y[i] = board[i].y; VX[i] = VY[i] = W[i] = 0; ON[i] = 1; MOV[i] = 0; }
        const a = shot.aim * DEG, ca = Math.cos(a), sa = Math.sin(a), s = shot.spin;
        const rx = s * run.x, ry = run.y - START_Y, rvx = s * run.vx;
        X[n] = rx * ca + ry * sa; Y[n] = START_Y + ry * ca - rx * sa;
        VX[n] = rvx * ca + run.vy * sa; VY[n] = run.vy * ca - rvx * sa;
        W[n] = s * run.w; ON[n] = 1; MOV[n] = 1;
        settle(n + 1, n, 'none');
        return collect(board, team, thrown, n);
    }

    // Finish a throw that is already under way (used for sweeping calls)
    function finish(stones, me, sweep) {
        const n = Math.min(stones.length, N);
        for (let i = 0; i < n; i++) {
            const s = stones[i];
            X[i] = s.x; Y[i] = s.y; VX[i] = s.vx || 0; VY[i] = s.vy || 0; W[i] = s.omega || 0;
            ON[i] = 1; MOV[i] = (VX[i] || VY[i]) ? 1 : 0;
        }
        settle(n, me, sweep);
        const out = [];
        for (let i = 0; i < n; i++) if (ON[i]) out.push({ x: X[i], y: Y[i], t: stones[i].t, me: i === me });
        return out;
    }

    // --------------------------------------------------------
    // READING THE HOUSE
    // --------------------------------------------------------
    // Points for the hammer team if the end stopped now
    function countEnd(board, hammer) {
        let best0 = Infinity, best1 = Infinity;
        for (const s of board) {
            const d = teeDist(s);
            if (d > HOUSE_R) continue;
            if (s.t === 0) { if (d < best0) best0 = d; } else if (d < best1) best1 = d;
        }
        if (best0 === Infinity && best1 === Infinity) return 0;
        const team = best0 < best1 ? 0 : 1, limit = Math.max(best0, best1);
        let pts = 0;
        for (const s of board) if (s.t === team) { const d = teeDist(s); if (d <= HOUSE_R && d < limit) pts++; }
        return team === hammer ? pts : -pts;
    }

    // What matters about a position, seen by the hammer team. The same for a
    // mirrored board. `thrown` counts stones thrown so far.
    const near = (d) => Math.max(0, 1 - d / HOUSE_R);
    function features(board, hammer, thrown) {
        const side = [[], []];
        let cg = [0, 0], wg = [0, 0], pathBlock = 0, four = [0, 0], back = [0, 0];
        for (const s of board) {
            const who = s.t === hammer ? 0 : 1;
            const d = teeDist(s);
            if (d <= HOUSE_R) {
                side[who].push({ s, d });
                if (d < H.fourFoot + R) four[who]++;
                if (s.y > TEE + 0.15) back[who]++;
            } else if (s.y < TEE) {
                if (Math.abs(s.x) < 0.55) cg[who]++; else wg[who]++;
            }
            if (s.y < TEE - 0.4 && Math.abs(s.x) < 0.45) pathBlock++;
        }
        // Cover: how well stones in front hide this one from a hit
        const cover = (e) => {
            if (!e) return 0;
            let c = 0;
            for (const o of board) if (o !== e.s && o.y < e.s.y - 0.2) c = Math.max(c, 1 - Math.abs(o.x - e.s.x) / D);
            return Math.max(0, c);
        };
        for (const list of side) list.sort((a, b) => a.d - b.d);
        const [h, o] = side;
        const count = countEnd(board, hammer);
        const left = 16 - thrown;
        return [
            count === 0 ? 1 : 0,
            Math.max(0, count) / 3, Math.max(0, -count) / 3,
            count === 1 ? 1 : 0, count === -1 ? 1 : 0, count >= 2 ? 1 : 0, count <= -2 ? 1 : 0,
            h[0] ? near(h[0].d) : 0, o[0] ? near(o[0].d) : 0,
            h[1] ? near(h[1].d) : 0, o[1] ? near(o[1].d) : 0,
            h.length / 3, o.length / 3,
            cover(h[0]), cover(o[0]), cover(h[1]), cover(o[1]),
            cg[0] / 2, cg[1] / 2, wg[0] / 2, wg[1] / 2,
            four[0] / 2, four[1] / 2, back[0] / 2, back[1] / 2,
            pathBlock ? 1 : 0, pathBlock / 3,
            left / 16, left <= 1 ? 1 : 0, left === 2 ? 1 : 0, left === 3 ? 1 : 0, thrown < 5 ? 1 : 0,
        ];
    }

    // Small network, fitted on ends the engine played against itself:
    // position -> chance of each end result, for the hammer team.
    let net = {"w1":[[0.373,-0.066,0.098,-0.28,0.42,-0.0,0.096,-1.899,0.108,-0.002,-0.295,-2.439,-0.251,-0.331,-0.274,-0.0,0.059,0.171,-0.21,-0.073,-0.142,-0.019,0.152,-0.959,-0.024,-0.085,0.045,-0.644,1.254,0.628,0.461,-0.218],[0.363,-0.382,0.303,-0.096,-0.27,0.236,0.456,0.035,-0.745,0.365,-0.217,-0.444,0.079,0.074,-0.199,-0.05,0.013,0.221,0.028,-0.131,-0.104,0.361,-0.015,-0.072,-0.337,0.406,0.308,-0.076,0.275,0.216,0.056,-0.107],[0.282,-0.279,0.294,0.243,0.057,-0.434,-0.357,-0.243,0.148,-0.343,0.345,-0.552,0.355,-0.59,0.226,-0.042,0.396,0.293,0.117,0.58,-0.574,-0.068,0.74,0.016,0.154,0.137,0.693,-0.774,0.268,0.985,-0.004,-0.128],[-0.0,0.245,-0.506,0.29,-0.561,0.427,-0.376,-0.071,0.021,0.606,0.142,0.118,-0.429,-0.284,0.156,0.245,-0.1,0.331,0.154,-0.378,-0.229,0.275,0.04,-0.073,0.202,-0.477,0.294,-0.367,-0.02,0.533,0.078,0.037],[0.273,0.214,0.196,0.305,0.404,0.427,0.018,-0.302,-0.464,-0.222,0.048,-0.03,0.702,0.019,0.238,0.5,0.088,0.772,0.295,0.817,0.024,0.352,-0.061,-0.208,0.125,0.056,-0.116,-0.181,-0.323,0.054,-0.181,-0.073],[0.031,-0.305,-0.078,0.479,0.146,-0.481,0.197,-0.0,0.142,-0.148,-0.1,-0.209,0.032,-0.27,-0.181,0.062,-0.133,0.01,-0.229,-0.257,-0.721,0.135,0.074,0.289,0.608,-0.506,0.044,0.035,-0.097,0.646,0.07,-0.028],[-0.337,-0.136,0.578,0.009,-0.316,-0.091,-0.412,-0.018,0.05,-0.909,0.13,0.37,0.172,0.201,0.002,0.04,-0.114,0.043,0.099,0.309,-0.153,0.295,0.263,0.448,-0.168,0.008,0.349,-0.65,0.38,0.102,0.149,-0.134],[-0.396,0.626,-0.015,-0.411,0.331,-0.104,-0.241,-0.025,0.225,0.151,-0.11,0.685,-0.566,-0.199,0.323,0.259,-0.087,-0.006,-0.186,0.09,-0.126,0.08,-0.092,-0.097,0.164,-0.006,-0.283,-0.856,1.338,0.399,0.834,-0.078],[0.008,-0.01,0.161,0.139,0.016,0.214,-0.002,-0.198,-0.06,-0.29,-0.027,0.265,-0.57,-0.025,-0.079,-0.463,-0.105,0.66,0.529,-0.212,0.369,-0.024,0.338,0.549,0.276,0.49,-0.249,-0.426,0.329,0.021,0.162,-0.074],[0.409,0.348,0.29,-0.401,0.0,-0.068,0.09,-0.08,-0.212,-0.254,-0.613,-0.124,-0.31,0.473,0.138,0.169,0.131,0.976,-0.053,0.291,-0.487,0.03,0.262,-0.015,0.375,0.191,0.422,-0.123,0.342,-0.192,-0.108,-0.17],[-0.088,-0.132,-0.115,0.151,0.052,-0.221,-0.081,-0.316,0.016,0.149,-0.051,-0.384,-0.109,-0.14,0.421,0.038,0.364,0.826,0.512,0.719,0.486,-0.286,-0.035,-0.472,0.147,0.174,-0.387,-0.056,-0.094,0.425,-0.04,0.211],[0.091,-0.156,0.37,-0.18,0.152,0.735,-0.191,-0.317,-0.131,0.252,-0.194,0.038,0.402,0.03,-0.027,0.112,-0.238,0.033,0.268,0.394,0.132,-0.638,0.534,-0.466,-0.29,-0.061,0.127,-0.159,-0.52,0.285,0.005,-0.212],[0.112,0.162,-0.35,0.138,-0.029,-0.042,-0.442,0.011,-0.07,0.19,0.418,0.043,-0.3,0.476,-0.083,0.17,-0.269,0.333,-0.113,0.145,0.538,-0.029,0.11,0.101,0.145,-0.376,0.093,0.551,0.55,0.212,0.367,0.156],[0.156,0.571,-0.127,-0.18,0.056,-0.244,-0.42,-0.425,-0.016,-0.139,-0.321,0.945,-0.007,0.195,-0.067,0.149,0.107,0.167,-0.036,0.074,0.373,-0.102,-0.403,0.274,-0.057,0.208,0.515,0.254,0.439,-0.087,0.49,0.123],[-0.205,0.098,-0.469,0.305,0.456,0.666,-0.77,-0.385,0.089,0.23,-0.084,0.583,0.105,-0.245,-0.537,-0.584,-0.252,-0.012,-0.419,-0.651,0.287,-0.065,-0.321,-0.419,-0.134,-0.204,-0.162,-0.551,1.401,0.027,0.724,-0.212],[0.097,0.11,0.076,0.461,0.335,0.276,0.137,0.14,0.376,-0.748,0.277,-1.153,0.311,0.021,0.029,0.005,0.136,-0.641,-0.572,-0.093,0.268,-0.058,-0.129,-0.229,-0.181,-0.001,-0.32,-0.125,0.721,1.113,0.487,-0.035],[0.252,-0.141,-0.203,0.052,-0.041,-0.208,0.168,-0.089,-0.336,-0.392,-0.051,0.017,-0.351,0.264,0.098,-0.012,0.418,-0.162,0.036,0.488,1.188,-0.202,0.628,-0.419,0.434,-0.256,0.157,0.214,-0.153,-0.239,-0.387,0.02],[-0.316,-0.194,0.238,-0.263,0.326,-0.797,0.113,-0.151,0.294,-0.073,0.223,-0.459,0.066,-0.02,-0.038,-0.01,-0.008,-0.148,0.367,0.632,-0.05,0.239,0.153,0.173,-0.055,-0.387,-0.004,-0.913,0.861,1.224,0.085,0.081],[-0.437,0.681,-0.086,-0.047,0.364,-0.102,-0.196,-0.059,0.169,0.152,0.25,0.614,-0.21,-0.087,-0.142,0.089,-0.114,-0.398,0.095,0.482,-0.445,-0.224,0.393,-0.258,-0.291,-0.285,0.316,-0.274,0.632,0.141,0.288,-0.461],[0.124,0.35,0.255,-0.009,-0.048,-0.433,0.244,0.053,-0.096,-0.14,-0.228,0.182,0.435,0.08,-0.019,-0.273,-0.295,0.199,0.159,0.203,-0.066,0.181,-0.099,0.263,-0.132,0.084,0.166,0.036,0.069,-0.15,-0.36,0.397],[-0.211,0.019,0.345,0.267,-0.164,-0.162,0.121,0.425,-0.437,0.103,-0.393,0.061,0.795,0.448,0.009,-0.297,-0.053,-0.027,0.399,0.119,-0.352,-0.394,0.061,0.15,0.396,0.26,-0.175,-0.671,0.456,-0.07,-0.109,-0.161],[-0.279,-0.045,-0.522,0.053,0.128,-0.101,0.037,0.042,0.295,0.292,-0.186,0.245,0.521,0.234,0.306,0.086,-0.023,0.345,0.369,-0.238,0.031,-0.297,-0.235,-0.029,0.345,0.116,0.035,-0.92,0.824,0.523,0.207,-0.05],[0.179,-0.394,-0.342,0.114,0.192,-0.178,0.311,0.231,0.223,-0.352,0.399,0.09,-0.522,0.131,-0.014,0.095,-0.079,0.07,0.134,-1.169,1.143,-0.248,0.15,-0.132,0.321,0.047,0.29,0.026,0.166,-0.033,0.364,-0.562],[0.346,-0.196,0.653,-0.059,0.156,-0.063,0.482,-0.958,-0.235,-0.212,-0.15,-0.708,0.051,0.501,0.328,0.656,0.151,-0.042,-0.463,-0.342,0.045,-0.041,0.15,-0.421,-0.267,0.114,0.151,-0.543,0.723,0.125,0.127,-0.156],[-0.226,0.119,-0.04,0.084,0.065,-0.147,0.091,0.055,0.123,0.205,0.281,-0.262,-0.075,-0.149,0.068,0.204,0.486,-1.107,0.148,0.171,1.078,0.207,-0.475,-0.11,-0.867,-0.091,0.38,-0.148,0.152,0.261,-0.1,-0.105],[-0.399,-0.239,0.156,0.278,-0.008,-0.617,-0.678,0.02,0.006,-0.347,0.163,-0.046,0.234,-0.09,-0.101,0.177,0.197,0.034,-0.091,0.003,-0.372,0.097,-0.131,0.302,-0.411,-0.106,0.562,-0.113,0.795,-0.128,-0.232,0.189],[0.48,-0.028,-0.034,0.495,0.554,0.007,-0.747,0.227,-0.415,-0.975,0.117,-0.99,-0.539,-0.001,0.023,-0.351,-0.282,0.159,0.072,-0.081,0.152,-0.337,0.247,-0.163,0.338,0.122,-0.367,-0.937,0.831,0.752,0.346,-0.327],[0.187,-0.178,0.019,0.197,0.428,0.208,-0.241,-0.137,-0.215,0.299,0.065,-0.109,-0.558,0.263,-0.174,-0.241,-0.199,-0.318,-0.463,0.041,-0.273,0.265,0.158,-0.11,-0.161,0.323,-0.038,-0.351,0.798,0.1,-0.01,-0.115]],"b1":[0.128,-0.043,0.091,0.148,-0.192,-0.053,-0.257,-0.242,-0.067,-0.042,0.004,0.14,-0.014,-0.198,0.018,0.334,0.017,-0.001,-0.135,-0.055,-0.321,-0.185,0.062,-0.031,0.114,-0.221,0.527,0.112],"w2":[[-0.202,0.425,0.802,-0.453,0.446,-0.209,0.422,-0.24,-0.554,0.599,0.644,0.601,-0.4,-0.344,-0.102,-1.396,0.788,0.445,0.287,0.096,0.052,-0.572,-1.198,-0.026,-0.496,-0.028,-0.259,-0.218],[-0.117,0.178,0.696,-0.71,0.336,0.024,0.507,-1.156,-0.112,0.007,-0.286,0.512,-0.472,0.029,-0.394,0.056,-0.519,0.215,-0.253,0.297,0.218,-0.412,-1.329,0.335,-1.068,0.029,-0.734,-0.384],[-0.015,0.446,0.128,-0.015,0.378,0.301,0.056,-0.825,0.028,0.129,-0.454,0.053,-0.061,-0.56,-0.809,0.223,-0.851,0.265,-0.528,0.169,0.291,-0.145,-0.436,0.291,-0.293,-0.295,-0.15,-0.452],[0.144,0.141,0.183,-0.487,-0.294,0.006,0.02,-0.224,-0.01,-0.083,0.182,-0.069,-0.344,0.211,-1.23,0.107,-0.22,0.702,0.203,0.176,-0.355,0.055,0.275,0.065,0.758,-0.472,-0.455,-0.729],[0.114,-0.023,0.101,-0.292,0.211,-0.186,0.082,0.017,0.056,0.161,0.354,-0.068,0.092,-0.032,-0.379,0.033,-0.042,0.454,-0.064,-0.111,-0.189,-0.084,0.011,0.046,0.215,-0.038,-0.058,-0.229],[0.717,-0.148,0.067,0.518,-0.429,0.055,-0.755,-0.377,-0.239,-0.163,-0.347,-0.321,-0.002,-0.36,-0.164,0.239,-0.332,-0.368,-0.252,-0.144,-0.735,-0.969,0.177,0.38,0.036,-0.003,0.683,0.687],[0.487,-0.007,0.014,-0.076,0.13,0.229,-0.205,-0.167,-0.172,-0.012,-0.077,-0.022,-0.034,-0.097,-0.403,0.153,-0.2,-0.025,-0.375,-0.013,0.307,0.05,-0.139,0.192,0.209,-0.208,0.157,-0.345],[-1.248,0.179,-0.243,0.235,-0.08,-0.322,0.269,-0.179,-0.287,-0.502,-0.302,0.296,0.079,-0.003,0.32,0.194,0.474,-0.361,-0.016,-0.254,-0.04,0.123,0.178,-0.319,-0.302,0.728,0.408,0.076],[-1.726,-0.072,-0.233,0.06,0.017,-0.041,0.034,0.34,0.265,0.07,-0.023,-0.049,0.184,0.0,0.756,-0.184,0.101,-0.799,-0.07,0.003,-0.037,0.165,0.248,-0.777,-0.07,-0.303,-0.779,0.236],[-0.872,-0.398,-0.599,-0.114,0.088,-0.116,-0.425,0.734,-0.07,-0.197,0.227,0.43,0.15,0.421,0.245,-0.751,0.521,-0.527,0.512,-0.074,0.071,0.379,0.073,-0.668,-0.329,-0.13,-2.168,0.31],[-0.129,-0.28,-1.084,0.019,0.045,-0.222,0.248,0.559,0.185,0.446,0.161,-1.197,0.263,0.743,0.305,-1.214,-0.072,-0.355,0.597,0.332,-0.096,-0.007,-0.512,-0.459,-0.344,-0.138,-1.512,-0.382]],"b2":[2.268,4.927,5.887,7.119,8.089,8.208,9.12,8.646,7.667,6.629,4.969]};
    const OUT = 2 * MAXP + 1;
    const probs = new Float64Array(OUT);

    function endOdds(board, hammer, thrown) {
        const f = features(board, hammer, thrown);
        if (!net) return roughOdds(board, hammer, thrown, f);
        const { w1, b1, w2, b2 } = net, nh = b1.length, nf = f.length;
        for (let k = 0; k < OUT; k++) probs[k] = b2[k];
        for (let j = 0; j < nh; j++) {
            let a = b1[j];
            const row = w1[j];
            for (let i = 0; i < nf; i++) a += row[i] * f[i];
            if (a <= 0) continue;
            for (let k = 0; k < OUT; k++) probs[k] += w2[k][j] * a;
        }
        let max = -Infinity, sum = 0;
        for (let k = 0; k < OUT; k++) if (probs[k] > max) max = probs[k];
        for (let k = 0; k < OUT; k++) sum += (probs[k] = Math.exp(probs[k] - max));
        for (let k = 0; k < OUT; k++) probs[k] /= sum;
        return probs;
    }

    // Hand-made stand-in, only used to start the training off
    function roughOdds(board, hammer, thrown, f) {
        const left = 16 - thrown, count = countEnd(board, hammer);
        const keep = 1 / (1 + 0.35 * left);
        const mean = count * keep + (left > 0 ? 0.7 : 0) + (1 - keep) * (0.5 * (f[11] - f[12]) * 1.5 + 0.4 * (f[13] - f[14]) + 0.35 * (f[19] - f[18]));
        const sd = 0.35 + 0.4 * Math.sqrt(left);
        let sum = 0;
        for (let k = 0; k < OUT; k++) sum += (probs[k] = Math.exp(-0.5 * ((k - MAXP - mean) / sd) ** 2));
        for (let k = 0; k < OUT; k++) probs[k] /= sum;
        return probs;
    }

    // Team 0's chance of winning the game from here
    function evaluate(board, ctx, thrown) {
        if (thrown >= 16) return ctx.values[clamp(countEnd(board, ctx.hammer), -MAXP, MAXP) + MAXP];
        const p = endOdds(board, ctx.hammer, thrown);
        let v = 0;
        for (let k = 0; k < OUT; k++) v += p[k] * ctx.values[k];
        return v;
    }

    // --------------------------------------------------------
    // EXECUTION: how far off a throw can be
    // --------------------------------------------------------
    // good = share of well-thrown stones; those miss by 15% of the full error
    const SKILL = {
        easy: { aim: 1.0, weight: 12, good: 0.20 },
        medium: { aim: 0.4, weight: 5, good: 0.60 },
        hard: { aim: 0.2, weight: 3, good: 0.75 },
    };

    function gauss() {
        let u = 0;
        while (u === 0) u = Math.random();
        return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random());
    }
    function throwError(skill) {
        const k = Math.random() < skill.good ? 0.15 : 1;
        return { aim: gauss() * skill.aim * k, weight: gauss() * skill.weight * k };
    }
    // The same spread, evenly dealt, so shots are compared under equal luck
    function errorSet(skill, n) {
        const out = [];
        const good = Math.round(n * skill.good);
        for (let i = 0; i < n; i++) {
            const k = i < good ? 0.15 : 1;
            out.push({ aim: gauss() * skill.aim * k, weight: gauss() * skill.weight * k });
        }
        return out;
    }
    const roundAim = (a) => clamp(Math.round(a * 20) / 20, -5, 5); // the aim slider's steps
    function withError(shot, e) {
        return {
            aim: roundAim(shot.aim + e.aim), weight: clamp(Math.round(shot.weight + e.weight), 0, 100),
            spin: shot.spin, turns: shot.turns,
        };
    }

    // --------------------------------------------------------
    // SHOT LIST
    // --------------------------------------------------------
    // quick = the shorter list used for the opponent's reply
    function listShots(board, team, thrown, quick) {
        const shots = [];
        const add = (name, aim, weight, spin, turns) => {
            if (Math.abs(aim) <= 5 && weight >= 0 && weight <= 100) shots.push({ name, aim: roundAim(aim), weight, spin, turns });
        };
        const draw = (name, x, y, turnsList) => {
            for (const turns of turnsList || TURNS) {
                const w = weightToReach(y, x, turns);
                for (const weight of quick ? [w] : [w, w + 1]) {
                    for (const spin of [1, -1]) {
                        const r = getRun(weight, turns);
                        add(name, (Math.atan2(x, y - START_Y) - spin * r.bend) / DEG, weight, spin, turns);
                    }
                }
            }
        };
        const hit = (name, s, off, weight, turns) => {
            const y = s.y - Math.sqrt(D2 - off * off);
            for (const spin of [1, -1]) add(name, aimThrough(s.x + off, y, weight, spin, turns), weight, spin, turns);
        };

        const house = [], guards = [];
        for (const s of board) { if (teeDist(s) <= HOUSE_R) house.push(s); else if (s.y < TEE) guards.push(s); }
        house.sort((a, b) => teeDist(a) - teeDist(b));
        const long = [TURNS[1]];

        // Draws
        draw('Draw to the button', 0, TEE);
        draw('Draw to the four-foot', 0, TEE - 0.5, quick ? long : TURNS);
        if (!quick) {
            for (const side of [-1, 1]) {
                draw('Draw to the wing', side * 0.95, TEE - 0.1, long);
                draw('Draw to the four-foot', side * 0.4, TEE - 0.15, long);
                if (!board.length || thrown < 8) draw('Corner guard', side * 1.1, TEE - 2.9, long);
            }
            draw('Draw to the top of the house', 0, TEE - 1.2, long);
            draw('Center guard', 0, TEE - 2.9, long);
            draw('Center guard', 0, TEE - 4.2, long);
        }

        // Come-arounds
        for (const g of guards) {
            if (Math.abs(g.x) > 1.4) continue;
            draw('Come-around', g.x * 0.9, TEE - 0.1, long);
            if (!quick) draw('Come-around', g.x, TEE - 0.8, long);
        }
        // Guard our counting stones
        if (!quick) {
            let k = 0;
            for (const s of house) {
                if (s.t !== team) { if (k) break; continue; }
                if (k++ >= 2) break;
                draw('Guard our stone', s.x * 0.9, Math.min(s.y - 1.2, TEE - 2.2), long);
                draw('Guard our stone', s.x * 0.95, Math.min(s.y - 2.2, TEE - 3.2), long);
            }
        }
        // Freezes, taps and raises
        for (const s of house.slice(0, quick ? 2 : 4)) {
            if (s.t !== team) draw('Freeze', s.x, s.y - D - 0.02, long);
            const w = weightToReach(s.y, s.x, TURNS[1]);
            for (const up of quick ? [4] : [2, 5]) hit(s.t === team ? 'Raise' : 'Tap back', s, 0, w + up, TURNS[1]);
        }
        if (!quick) {
            for (const g of guards) {
                if (g.t !== team) continue;
                const w = weightToReach(g.y, g.x, TURNS[1]);
                for (const up of [5, 7, 9]) hit('Raise our guard', g, 0, w + up, TURNS[1]);
            }
        }
        // Hits: full, and half-rock either side to roll
        const offs = quick ? [0, 0.7 * R, -0.7 * R] : [0, 0.45 * R, -0.45 * R, 0.9 * R, -0.9 * R, 1.35 * R, -1.35 * R];
        for (const s of board) {
            const guard = isGuard(s);
            if (guard && thrown < 5 && s.t !== team) continue; // free guard zone
            if (s.t === team && (quick || !guard)) continue;   // own stones: only run-backs
            const name = s.t === team ? 'Run-back' : guard ? 'Peel' : null;
            for (const off of offs) {
                const label = name || (off === 0 ? 'Takeout' : 'Hit and roll');
                hit(label, s, off, 62, TURNS[0]);
                if (quick) continue;
                if (Math.abs(off) < R) hit(label, s, off, 85, TURNS[0]);
                if (!guard) hit(label, s, off, 46, TURNS[1]);
            }
        }
        // Throw it away: keeps the house clean
        if (!quick || thrown === 15) {
            for (const side of [-1, 1]) add('Throw it through', aimThrough(side * 1.95, TEE, 100, -side, TURNS[0]), 100, -side, TURNS[0]);
        }
        return shots;
    }

    // --------------------------------------------------------
    // OPENING BOOK
    // Coaching advice for the first stones, where there is too much still to
    // come to calculate. Small nudges: a clearly better shot still wins.
    //   Without hammer: play to the middle, block the four-foot.
    //   With hammer: play to the sides, keep the middle open.
    //   Ahead: no guards. Behind: guards and rocks in play.
    // --------------------------------------------------------
    function openingNudge(shot, ctx, thrown) {
        if (thrown >= 5) return 0;
        const lead = ctx.lead;                       // for the team throwing
        const clean = lead >= 3 || (lead >= 2 && ctx.endsLeft <= 3) || (lead >= 1 && ctx.endsLeft === 1 && !ctx.iHaveHammer);
        const guard = shot.name === 'Center guard' || shot.name === 'Corner guard';
        let n = 0;
        if (clean) n = guard ? -1 : 0.5;
        else if (ctx.iHaveHammer) n = shot.name === 'Corner guard' ? 1 : shot.name === 'Center guard' ? -1 : shot.name === 'Draw to the wing' ? 0.5 : 0;
        else n = shot.name === 'Center guard' ? 1 : shot.name === 'Corner guard' ? -1 : 0;
        return 0.035 * n;
    }

    // --------------------------------------------------------
    // SEARCH
    // --------------------------------------------------------
    const LEVELS = {
        // Easy is for people new to curling: it knows sensible shots, but picks
        // loosely among them, misses often and never thinks ahead
        easy: { tries: 2, finalists: 5, replies: 0, pickFrom: 20 },
        medium: { tries: 8, finalists: 5, replies: 5, pickFrom: 1 },
        hard: { tries: 12, finalists: 8, replies: 10, pickFrom: 1 },
    };

    // The opponent's best answer, as team 0's chance of winning
    function bestReply(board, team, thrown, ctx, skill) {
        const sign = team === 0 ? 1 : -1;
        const top = [];
        for (const shot of listShots(board, team, thrown, true)) {
            const v = sign * evaluate(play(board, team, thrown, shot), ctx, thrown + 1);
            if (top.length < 3 || v > top[top.length - 1].v) {
                top.push({ shot, v });
                top.sort((a, b) => b.v - a.v);
                if (top.length > 3) top.pop();
            }
        }
        const errs = errorSet(skill, 5);
        let best = -Infinity;
        for (const c of top) {
            let sum = 0;
            for (const e of errs) sum += sign * evaluate(play(board, team, thrown, withError(c.shot, e)), ctx, thrown + 1);
            best = Math.max(best, sum / errs.length);
        }
        return sign * best;
    }

    // Generator: yields often, so the page can keep drawing.
    // game: { board, team, hammer, thrown, score: [a, b], endsLeft }
    // opts: { level, skill, oppSkill, deadline() -> true when out of time }
    function* think(game, opts) {
        const level = LEVELS[opts.level] || LEVELS.medium;
        const skill = opts.skill || SKILL[opts.level] || SKILL.medium;
        const oppSkill = opts.oppSkill || SKILL.medium;
        const late = opts.deadline || (() => false);
        const { board, team, thrown } = game;
        const sign = team === 0 ? 1 : -1;
        const ctx = {
            hammer: game.hammer, values: outcomeValues(game), endsLeft: game.endsLeft,
            lead: sign * (game.score[0] - game.score[1]), iHaveHammer: game.hammer === team,
        };
        const lastRock = thrown >= 15;

        // 1. Every shot, thrown perfectly
        let list = [];
        let n = 0;
        for (const shot of listShots(board, team, thrown, false)) {
            const nudge = openingNudge(shot, ctx, thrown);
            const v = sign * evaluate(play(board, team, thrown, shot), ctx, thrown + 1) + nudge;
            list.push({ shot, nudge, v });
            if (++n % 12 === 0) yield;
        }
        list.sort((a, b) => b.v - a.v);
        list = list.slice(0, 40);

        // 2. The better ones again with misses: how good is it when it goes wrong?
        const errs = errorSet(skill, lastRock ? level.tries * 3 : level.tries);
        for (const c of list) {
            let sum = 0;
            for (const e of errs) sum += sign * evaluate(play(board, team, thrown, withError(c.shot, e)), ctx, thrown + 1);
            c.v = sum / errs.length + c.nudge;
            yield;
        }
        list.sort((a, b) => b.v - a.v);

        // 3. The finalists against the opponent's best reply
        if (!lastRock && level.replies) {
            list = list.slice(0, level.finalists);
            for (const c of list) { c.sum = 0; c.n = 0; }
            const errs2 = errorSet(skill, level.replies).sort(() => Math.random() - 0.5);
            for (const e of errs2) {
                for (const c of list) {
                    const after = play(board, team, thrown, withError(c.shot, e));
                    c.sum += sign * bestReply(after, 1 - team, thrown + 1, ctx, oppSkill);
                    c.n++;
                    yield;
                }
                if (late()) break;
            }
            for (const c of list) c.v = 0.75 * (c.sum / c.n + c.nudge) + 0.25 * c.v;
            list.sort((a, b) => b.v - a.v);
        }
        const pick = list[Math.floor(Math.random() * Math.min(level.pickFrom, list.length))];
        return { shot: pick.shot, value: pick.v, ranked: list };
    }

    function thinkNow(game, opts) {
        const it = think(game, opts);
        let r = it.next();
        while (!r.done) r = it.next();
        return r.value;
    }

    return {
        think, thinkNow, play, finish, listShots, evaluate, outcomeValues, countEnd, features, endOdds,
        winProbAfterEnd, hammerWinProb, throwError, withError, teeDist, isGuard, SKILL, LEVELS, MAXP,
        setNet(n) { net = n; },
    };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = CurlingEngine;
