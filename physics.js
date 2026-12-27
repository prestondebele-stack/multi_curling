// ============================================================
// REALISTIC CURLING PHYSICS ENGINE
// Based on published research from Nature Scientific Reports,
// World Curling Federation specifications, and peer-reviewed
// curling dynamics papers.
// ============================================================

const CurlingPhysics = (() => {
    // --------------------------------------------------------
    // REAL DIMENSIONS (all in meters)
    // World Curling Federation official specifications
    // --------------------------------------------------------
    const SHEET = {
        length: 45.72,          // 150 ft total sheet length
        width: 4.75,            // 15 ft 7 in maximum width
        teeToTee: 34.75,        // 114 ft between tee lines
        hogToHog: 24.94,        // ~72 ft timing distance
        teeToHog: 6.40,         // 21 ft tee line to near hog
        teeToBack: 1.83,        // 6 ft tee line to back line
        hackToTee: 3.66,        // 12 ft hack to tee line
    };

    // House ring radii (meters)
    const HOUSE = {
        button: 0.0635,         // 2.5 in radius (5 in diameter)
        fourFoot: 0.610,        // 2 ft radius (4 ft diameter)
        eightFoot: 1.220,       // 4 ft radius (8 ft diameter)
        twelveFoot: 1.830,      // 6 ft radius (12 ft diameter)
    };

    // Stone specifications
    const STONE = {
        mass: 19.1,             // kg (typical ~42 lb)
        radius: 0.1455,         // ~291 mm diameter / 2
        height: 0.130,          // ~130 mm
        runningBandRadius: 0.065, // ~130 mm diameter / 2
        runningBandWidth: 0.006,  // ~6 mm
        // Moment of inertia: approximated as hollow cylinder at running band
        // I = m * r_rb^2  (simplified ring of mass at running band radius)
        // More accurate: I ≈ 0.5 * m * (r_outer^2 + r_rb^2) for annular shape
        get momentOfInertia() {
            return 0.5 * this.mass * (this.radius * this.radius + this.runningBandRadius * this.runningBandRadius);
        }
    };

    // Friction model parameters
    // Based on velocity-dependent friction from published measurements
    const FRICTION = {
        muStatic: 0.016,         // static/low-speed friction
        muKinetic: 0.008,        // high-speed kinetic friction
        velocityTransition: 0.3, // m/s - transition velocity between regimes
        // Velocity-dependent friction: mu(v) = muKinetic + (muStatic - muKinetic) * exp(-v/vt)
        // This models the three friction regimes: wet, mixed, dry
        getMu(speed) {
            if (speed < 0.001) return this.muStatic;
            return this.muKinetic + (this.muStatic - this.muKinetic) *
                Math.exp(-speed / this.velocityTransition);
        }
    };

    // Curl model
    // Targets from club ice: a draw curls about 6 ft and finishes at a gentle
    // angle; a takeout curls about 1 ft. More turns curl slightly less.
    // Sideways pull = friction x a share that peaks at a slow glide and fades
    // again as the stone stops, so stones never hook at the end.
    const CURL = {
        strength: 0.314,        // peak share is half of this
        peakSpeed: 0.6,         // m/s, where the pull is strongest
        fullSpin: 0.3,          // rad/s: slower spin than this loses its curl
        spinFade: 0.36,         // how much extra turns straighten the path

        // Sideways acceleration (m/s^2), before direction and sweeping
        accel(omega, speed, frictionDecel) {
            const spin = Math.abs(omega);
            const u = speed / this.peakSpeed;
            return frictionDecel * this.strength * (u / (1 + u * u)) *
                Math.min(1, spin / this.fullSpin) * (1.25 / (1 + this.spinFade * spin));
        }
    };

    // Collision parameters
    const COLLISION = {
        maxRestitution: 0.92,   // granite on granite is lively on a real hit
        softSpeed: 0.25,        // m/s: gentler touches than this lose their bounce
        grip: 0.10,             // stone-on-stone friction (the "drag effect")
        touchGap: 0.0005,       // m: closer than this counts as touching
        restitution(approach) {
            return this.maxRestitution * (1 - Math.exp(-approach / this.softSpeed));
        }
    };

    // Sweeping parameters
    const SWEEPING = {
        // v115d: Tuned for ~6ft extra (light) and ~10ft extra (hard) at draw weight
        // Previous values (0.85/0.70) added ~28ft/~68ft — way too much
        frictionReduction: {
            none: 1.0,
            light: 0.96,
            hard: 0.94
        },
        // Sweeping also reduces curl (straightens the stone)
        curlReduction: {
            none: 1.0,
            light: 0.95,
            hard: 0.90
        }
    };

    // How fast stones are played back, for the game and the server alike.
    // 1 = real time (a draw takes about 28 s). The physics and the split times
    // stay true to life; only the waiting is shorter.
    const PLAY_SPEED = 2.5;

    // Delivery speed mapping (weight slider 0-100 -> m/s)
    // Guard: ~2.0 m/s, Draw: ~2.7 m/s, Takeout: ~3.5 m/s, Peel: ~3.8 m/s
    function weightToSpeed(weightPercent) {
        const minSpeed = 2.0;  // guard weight (must reach past hog line)
        const maxSpeed = 3.8;  // hard peel
        // Non-linear: more precision at draw weight range
        const t = weightPercent / 100;
        return minSpeed + (maxSpeed - minSpeed) * (t * t * 0.3 + t * 0.7);
    }

    // v130: thresholds match where an unswept stone actually stops
    // (<18% short of the hog line, 18-28% guard zone, 28-35.5% in the house,
    // above that through the back). Sweeping carries a stone further.
    function weightLabel(weightPercent) {
        if (weightPercent < 18) return 'Too light';
        if (weightPercent < 28) return 'Guard';
        if (weightPercent < 35.5) return 'Draw';
        if (weightPercent < 55) return 'Hack';
        if (weightPercent < 75) return 'Takeout';
        return 'Peel';
    }

    // v131: "Split" — the stopwatch time curlers take at delivery, from the back
    // line to the near hog line. Our delivery end is shorter than a real sheet,
    // so the raw time is scaled to make a button draw read 3.80 s; the rest of
    // the weight range then lines up with typical club splits.
    // The split depends only on the thrown weight, so server and clients agree.
    const SPLIT = {
        startY: 1.0,            // where a delivered stone starts (hack + 1.0)
        backLine: 1.83,         // near back line, 6 ft behind the near tee
        scale: 1.697,
        buttonTime: 3.80
    };

    // Stopwatch reading (s) when the stone reaches y; defaults to the hog line,
    // which gives the final split.
    function splitTime(weightPercent, y) {
        const endY = y === undefined ? POSITIONS.nearHogLine : Math.min(y, POSITIONS.nearHogLine);
        if (!(endY > SPLIT.backLine)) return 0;
        const dt = 1 / 240;
        const stone = { x: 0, y: SPLIT.startY, vx: 0, vy: weightToSpeed(weightPercent), omega: 0, angle: 0, active: true, moving: true };
        // Time at which the stone crosses line, interpolated within the step
        let t = 0;
        const timeAt = (line) => {
            while (stone.y < line && t < 30) {
                simulate([stone], dt, 'none');
                t += dt;
            }
            return t - (stone.y - line) / stone.vy;
        };
        const start = timeAt(SPLIT.backLine);
        return Math.max(0, (timeAt(endY) - start) * SPLIT.scale);
    }

    // Starting spin that turns the stone `totalRotations` times on its way to
    // the tee line, or to where it stops if that is sooner.
    const SPIN_DECAY = 0.015; // share of spin lost per second
    const spinTime = new Map();
    function rotationsToAngularVelocity(totalRotations, linearSpeed) {
        const key = Math.round(linearSpeed * 1000);
        let time = spinTime.get(key);
        if (time === undefined) {
            const dt = 0.01;
            let v = key / 1000, y = SPLIT.startY, t = 0;
            while (v > 0.005 && y < POSITIONS.farTeeLine && t < 120) {
                v -= FRICTION.getMu(v) * 9.81 * dt;
                y += v * dt;
                t += dt;
            }
            time = Math.max(1, (1 - Math.exp(-SPIN_DECAY * t)) / SPIN_DECAY);
            if (spinTime.size > 500) spinTime.clear();
            spinTime.set(key, time);
        }
        return (2 * Math.PI * totalRotations) / time;
    }

    // --------------------------------------------------------
    // PHYSICS SIMULATION STEP
    // --------------------------------------------------------
    function simulate(stones, dt, sweepLevel) {
        const g = 9.81;
        const sweepKey = sweepLevel || 'none';
        const frictionMult = SWEEPING.frictionReduction[sweepKey];
        const curlMult = SWEEPING.curlReduction[sweepKey];

        let anyMoving = false;

        for (const stone of stones) {
            if (!stone.active) continue;

            const speed = Math.sqrt(stone.vx * stone.vx + stone.vy * stone.vy);

            if (speed < 0.005) {
                // Trigger settle animation if stone was previously moving
                if (stone.moving && !stone.settleTime) {
                    stone.settleTime = 150; // ms for settle bounce
                }
                stone.vx = 0;
                stone.vy = 0;
                stone.omega = 0;
                stone.moving = false;
                continue;
            }

            stone.moving = true;
            anyMoving = true;

            // Velocity-dependent friction coefficient
            const mu = FRICTION.getMu(speed) * frictionMult;

            // Friction deceleration (opposing motion)
            const frictionDecel = mu * g;

            if (speed > 0.005) {
                const fx = -(stone.vx / speed) * frictionDecel;
                const fy = -(stone.vy / speed) * frictionDecel;

                // Curl force (perpendicular to motion, in direction of spin)
                let curlFx = 0, curlFy = 0;
                if (stone.omega !== 0) {
                    const curlAccel = CURL.accel(stone.omega, speed, frictionDecel) * curlMult;
                    // Perpendicular to velocity, direction matches spin sign
                    // For stone moving in +y direction (toward house):
                    //   positive omega (CW viewed from top) -> curl in +x (right)
                    //   negative omega (CCW) -> curl in -x (left)
                    // Right perpendicular of (vx, vy) is (vy, -vx)
                    const perpX = stone.vy / speed;
                    const perpY = -stone.vx / speed;
                    const sign = stone.omega > 0 ? 1 : -1;
                    curlFx = sign * perpX * curlAccel;
                    curlFy = sign * perpY * curlAccel;
                }

                // Apply friction (deceleration along direction of motion)
                const oldVx = stone.vx;
                const oldVy = stone.vy;
                stone.vx += fx * dt;
                stone.vy += fy * dt;

                // Check if friction reversed the velocity direction (overshooting to zero)
                if (stone.vx * oldVx + stone.vy * oldVy < 0) {
                    stone.vx = 0;
                    stone.vy = 0;
                }

                // Apply curl force separately (lateral, doesn't fight friction)
                stone.vx += curlFx * dt;
                stone.vy += curlFy * dt;
            }

            // Angular deceleration (spin friction)
            // The running band is extremely narrow (5-8mm) on pebbled ice,
            // so spin friction torque is very small. In real curling, a stone
            // maintains most of its rotation throughout its entire travel.
            // A stone with 2.5 rotations over ~15 seconds barely loses spin.
            // We model this as a very gentle exponential decay.
            stone.omega -= stone.omega * SPIN_DECAY * dt;

            // Update position
            stone.x += stone.vx * dt;
            stone.y += stone.vy * dt;

            // Update rotation angle (for visual)
            stone.angle += stone.omega * dt;
        }

        collideStones(stones, dt);

        return anyMoving;
    }

    // --------------------------------------------------------
    // COLLISIONS
    // Works on plain arrays, so the game and the computer player's look-ahead
    // share it. Always settles the hardest contact first and passes the hit on
    // through touching stones, so the result doesn't depend on the order the
    // stones were thrown in.
    // Returns a bitmask of the stones that were hit.
    // --------------------------------------------------------
    const DIAMETER = 2 * STONE.radius;
    const TOUCH = DIAMETER + COLLISION.touchGap;
    const TOUCH2 = TOUCH * TOUCH;
    const INERTIA = STONE.momentOfInertia / STONE.mass;
    const GRIP_MASS = 2 * (1 + STONE.radius * STONE.radius / INERTIA);

    function resolveContacts(n, X, Y, VX, VY, W, ON, MOV, dt) {
        let hit = 0;
        for (let pass = 0; pass < 200; pass++) {
            let a = -1, b = -1, hardest = 1e-4;
            for (let i = 0; i < n; i++) {
                if (!ON[i]) continue;
                for (let j = i + 1; j < n; j++) {
                    if (!ON[j] || (!MOV[i] && !MOV[j])) continue;
                    const dx = X[j] - X[i], dy = Y[j] - Y[i];
                    const d2 = dx * dx + dy * dy;
                    if (d2 >= TOUCH2 || d2 < 1e-6) continue;
                    const vn = ((VX[i] - VX[j]) * dx + (VY[i] - VY[j]) * dy) / Math.sqrt(d2);
                    if (vn > hardest) { hardest = vn; a = i; b = j; }
                }
            }
            if (a < 0) break;

            // Step back to the moment of contact, so the angle of the hit is exact
            const rvx = VX[a] - VX[b], rvy = VY[a] - VY[b];
            let dx = X[b] - X[a], dy = Y[b] - Y[a];
            const inside = DIAMETER * DIAMETER - dx * dx - dy * dy;
            let back = 0;
            if (inside > 0) {
                const rv2 = rvx * rvx + rvy * rvy, dv = dx * rvx + dy * rvy;
                back = Math.min(dt, (Math.sqrt(dv * dv + rv2 * inside) - dv) / rv2);
                X[a] -= VX[a] * back; Y[a] -= VY[a] * back;
                X[b] -= VX[b] * back; Y[b] -= VY[b] * back;
                dx = X[b] - X[a]; dy = Y[b] - Y[a];
            }
            const dist = Math.sqrt(dx * dx + dy * dy), nx = dx / dist, ny = dy / dist;

            // Bounce along the line between the centres (equal masses)
            const vn = rvx * nx + rvy * ny;
            const push = (1 + COLLISION.restitution(vn)) * vn / 2;
            // Grip where the edges rub: turns the stones and drags them sideways
            const slip = rvx * ny - rvy * nx + STONE.radius * (W[a] + W[b]);
            const limit = COLLISION.grip * push;
            const drag = Math.max(-limit, Math.min(limit, slip / GRIP_MASS));
            const ix = push * nx + drag * ny, iy = push * ny - drag * nx;
            VX[a] -= ix; VY[a] -= iy;
            VX[b] += ix; VY[b] += iy;
            W[a] -= drag * STONE.radius / INERTIA;
            W[b] -= drag * STONE.radius / INERTIA;

            X[a] += VX[a] * back; Y[a] += VY[a] * back;
            X[b] += VX[b] * back; Y[b] += VY[b] * back;
            MOV[a] = MOV[b] = 1;
            hit |= (1 << a) | (1 << b);
        }

        // Stones can touch but never overlap
        for (let pass = 0; hit && pass < 8; pass++) {
            let clean = true;
            for (let i = 0; i < n; i++) {
                if (!ON[i]) continue;
                for (let j = i + 1; j < n; j++) {
                    if (!ON[j]) continue;
                    const dx = X[j] - X[i], dy = Y[j] - Y[i];
                    const d2 = dx * dx + dy * dy;
                    if (d2 >= DIAMETER * DIAMETER - 1e-9 || d2 < 1e-6) continue;
                    const dist = Math.sqrt(d2), apart = (DIAMETER - dist) / 2 / dist;
                    X[i] -= dx * apart; Y[i] -= dy * apart;
                    X[j] += dx * apart; Y[j] += dy * apart;
                    clean = false;
                }
            }
            if (clean) break;
        }
        return hit;
    }

    // Runs resolveContacts on the game's stone objects
    const MAX = 30;
    const cx = new Float64Array(MAX), cy = new Float64Array(MAX), cvx = new Float64Array(MAX), cvy = new Float64Array(MAX), cw = new Float64Array(MAX);
    const con = new Uint8Array(MAX), cmov = new Uint8Array(MAX);
    function collideStones(stones, dt) {
        const list = stones.filter(s => s.active).slice(0, MAX);
        const n = list.length;
        if (n < 2) return;
        for (let i = 0; i < n; i++) {
            const s = list[i];
            cx[i] = s.x; cy[i] = s.y; cvx[i] = s.vx; cvy[i] = s.vy; cw[i] = s.omega;
            con[i] = 1; cmov[i] = s.moving ? 1 : 0;
        }
        const hit = resolveContacts(n, cx, cy, cvx, cvy, cw, con, cmov, dt);
        if (!hit) return;
        for (let i = 0; i < n; i++) {
            const s = list[i];
            s.x = cx[i]; s.y = cy[i];
            if (!(hit & (1 << i))) continue;
            s.vx = cvx[i]; s.vy = cvy[i]; s.omega = cw[i];
            s.moving = true;
            // Hog-line exception: a stone that hit another one stays in play
            s.hasHitStone = true;
        }
    }

    // --------------------------------------------------------
    // COORDINATE SYSTEM
    // --------------------------------------------------------
    // The game uses a coordinate system where:
    //   x = 0 is the center line of the sheet
    //   y = 0 is the delivery hack position
    //   y increases toward the far end
    //
    // Key y positions (from hack = 0):
    //   Delivery hog line: hackToTee + teeToHog - hogToHog...
    //   Let's define based on far-end house:
    //
    //   Far end tee line: y_tee = hackToTee + teeToTee = 3.66 + 34.75 = 38.41
    //   Far end hog line: y_hog = y_tee - teeToHog = 38.41 - 6.40 = 32.01
    //   Far end back line: y_back = y_tee + teeToBack = 38.41 + 1.83 = 40.24
    //   Near hog line: y_nearHog = y_hog - hogToHog = 32.01 - 24.94 = 7.07

    const POSITIONS = {
        hack: 0,
        nearHogLine: 7.07,
        farHogLine: 32.01,
        farTeeLine: 38.41,
        farBackLine: 40.24,
        sheetEnd: 45.72,
        halfWidth: SHEET.width / 2,
    };

    return {
        SHEET,
        HOUSE,
        STONE,
        FRICTION,
        CURL,
        COLLISION,
        SWEEPING,
        PLAY_SPEED,
        SPLIT,
        POSITIONS,
        simulate,
        resolveContacts,
        SPIN_DECAY,
        TOUCH,
        weightToSpeed,
        weightLabel,
        splitTime,
        rotationsToAngularVelocity,
    };
})();

// Node.js module support (for server-side physics)
if (typeof module !== 'undefined' && module.exports) {
    module.exports = CurlingPhysics;
}
