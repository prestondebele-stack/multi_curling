// ============================================================
// CURLING GAME - Main game logic and rendering
// ============================================================

(function () {
    const canvas = document.getElementById('curling-canvas');
    const ctx = canvas.getContext('2d');

    // --------------------------------------------------------
    // SCALING & VIEWPORT
    // --------------------------------------------------------
    // We show from just before the far hog line to past the back line
    // This gives the best view of the house and incoming stones
    const VIEW = {
        // Meters of sheet visible vertically
        yMin: 28,       // show from ~28m (a bit before far hog)
        yMax: 41.5,     // past the back line
        xPadding: 0.5,  // extra meters on sides

        // Full sheet view for delivery
        yMinFull: -1,
        yMaxFull: 42,

        // Current view (interpolated during delivery)
        currentYMin: 28,
        currentYMax: 41.5,

        // Camera tracking
        followStone: false,
        targetYMin: 28,
        targetYMax: 41.5,
    };

    let scale = 1; // pixels per meter
    let offsetX = 0;
    let offsetY = 0;

    function isMobile() {
        return window.innerWidth <= 768;
    }

    function isLandscapeMobile() {
        return window.innerHeight <= 500 && window.innerWidth <= 900;
    }

    function resizeCanvas() {
        pebblePattern = null; // invalidate cached pattern on canvas resize

        if (isMobile() && !isLandscapeMobile()) {
            // Portrait mobile: canvas on top, UI below
            const uiPanel = document.getElementById('ui-overlay');
            canvas.width = window.innerWidth;
            // Let flexbox handle the height — measure after layout
            // Use a percentage of viewport minus estimated UI height
            const uiHeight = uiPanel.offsetHeight || (window.innerHeight * 0.4);
            canvas.height = document.getElementById('game-container').clientHeight - uiHeight;
        } else if (isLandscapeMobile()) {
            // Landscape mobile: side panel at 260px
            canvas.width = window.innerWidth - 260;
            canvas.height = window.innerHeight;
        } else {
            // Desktop
            canvas.width = window.innerWidth - 300;
            canvas.height = window.innerHeight;
        }

        updateScale();
    }

    function updateScale() {
        const viewHeight = VIEW.currentYMax - VIEW.currentYMin;
        const viewWidth = CurlingPhysics.SHEET.width + VIEW.xPadding * 2;

        const scaleX = canvas.width / viewWidth;
        const scaleY = canvas.height / viewHeight;
        scale = Math.min(scaleX, scaleY);

        offsetX = (canvas.width - viewWidth * scale) / 2 + VIEW.xPadding * scale;
        offsetY = canvas.height; // y=0 at bottom, increases upward
    }

    // Convert real coordinates to canvas pixels
    function toCanvasX(realX) {
        return offsetX + (realX + CurlingPhysics.SHEET.width / 2) * scale;
    }

    function toCanvasY(realY) {
        return offsetY - (realY - VIEW.currentYMin) * scale;
    }

    function toCanvasLen(meters) {
        return meters * scale;
    }

    window.addEventListener('resize', () => {
        resizeCanvas();
    });

    // --------------------------------------------------------
    // GAME STATE
    // --------------------------------------------------------
    const P = CurlingPhysics.POSITIONS;
    const HOUSE = CurlingPhysics.HOUSE;
    const STONE_R = CurlingPhysics.STONE.radius;

    const TEAMS = {
        RED: 'red',
        YELLOW: 'yellow'
    };

    let gameState = {
        stones: [],
        currentTeam: TEAMS.RED,
        hammer: TEAMS.YELLOW, // team with last stone advantage
        redThrown: 0,
        yellowThrown: 0,
        currentEnd: 1,
        totalEnds: 4,
        redScore: 0,
        yellowScore: 0,
        endScores: [],
        phase: 'aiming',    // 'aiming', 'delivering', 'settling', 'scoring', 'gameover', 'waitingNextTurn'
        sweepLevel: 'none',
        isSweeping: false,
        deliveredStone: null,
        simSpeed: 3.0,       // simulation speed multiplier for faster gameplay
        houseZoom: false,    // toggled by zoom button for close-up house view
        botMode: true,       // 1-player mode (bot plays Yellow)
        onlineMode: false,   // online multiplayer mode
        myTeam: null,        // 'red' or 'yellow' (assigned by server)
        roomCode: null,
        opponentConnected: true,
        opponentInfo: null, // { username, rank: { name, color, rating } }
        lastOpponentShot: null,         // { aim, weight, spinDir, spinAmount }
        lastOpponentShotStones: null,   // snapshot of stone positions before the shot
        _nomination: '',                // this shot's nomination: '', 'sending', 'done'
        isReplaying: false,             // true during replay animation
        _nextTurnScheduled: false,      // guard: prevents double nextTurn() calls
        isAsync: false,                 // My Games (async) vs live game — UI only; server owns state
        _lastSeq: -1,                   // v130: last applied server state version
        _lastEpoch: null,               // v130: server boot id (seq resets if server restarted)
        _turnNotifiedKey: null,         // v130: ding/flash once per turn, not on every refresh
        _opponentThrowPending: false,   // true while waiting for opponent's throw to settle
        _myThrowInFlight: false,        // v115b: true while my own throw is in flight (for sweep)
        // Legacy fields kept for local/bot mode
        _preThrowSnapshot: null,
        _throwSweepLevel: 'none',
        _sweepTimeline: [],
        _simStepCount: 0,
        _workerActive: false,           // v105: only used for local/bot mode now
    };

    // --------------------------------------------------------
    // GAME STATE BRIDGE (read-only access for bot)
    // --------------------------------------------------------
    window._curlingBridge = {
        get gameState() { return gameState; },
        TEAMS,
    };

    // --------------------------------------------------------
    // TAB NOTIFICATION (title flash + sound when it's your turn)
    // --------------------------------------------------------
    const TabNotify = (() => {
        const ORIG_TITLE = document.title;
        let flashTimer = null;
        let audioCtx = null;

        function getCtx() {
            if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
            return audioCtx;
        }

        // Unlock audio on first user gesture (iOS Safari requirement)
        document.addEventListener('click', function unlock() {
            const ctx = getCtx();
            if (ctx.state === 'suspended') ctx.resume();
            document.removeEventListener('click', unlock);
        }, { once: true });

        let _pendingDing = false; // true if we tried to ding but audio was suspended

        function playTone() {
            try {
                const ctx = getCtx();
                if (ctx.state === 'suspended') {
                    _pendingDing = true;
                    ctx.resume(); // will play when tab returns and context resumes
                    return;
                }
                _pendingDing = false;
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.connect(gain);
                gain.connect(ctx.destination);
                gain.gain.setValueAtTime(0.3, ctx.currentTime);
                osc.frequency.setValueAtTime(523, ctx.currentTime);        // C5
                osc.frequency.setValueAtTime(659, ctx.currentTime + 0.15); // E5
                gain.gain.setValueAtTime(0, ctx.currentTime + 0.3);
                osc.start(ctx.currentTime);
                osc.stop(ctx.currentTime + 0.3);
            } catch (_) { /* ignore audio errors */ }
        }

        function startFlash() {
            if (flashTimer) return;
            let on = false;
            flashTimer = setInterval(() => {
                document.title = on ? ORIG_TITLE : '\u{1F534} Your Turn!';
                on = !on;
            }, 1000);
        }

        function stopFlash() {
            if (flashTimer) { clearInterval(flashTimer); flashTimer = null; }
            document.title = ORIG_TITLE;
        }

        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) {
                stopFlash();
                // Play the ding we couldn't play while tab was hidden
                if (_pendingDing) playTone();
            }
        });

        return {
            notify() {
                playTone(); // always try to ding
                if (document.hidden) startFlash(); // title flash only when hidden
            },
            stop() { stopFlash(); _pendingDing = false; },
        };
    })();

    // --------------------------------------------------------
    // ON-SCREEN DEBUG LOG (for mobile debugging)
    // Triple-tap on the version number (settings menu) to activate.
    // --------------------------------------------------------
    const DebugPanel = (() => {
        const MAX_LINES = 500;
        let _enabled = false;
        const _lines = [];

        // Triple-tap gesture on the version number (settings menu) to toggle
        let _tapCount = 0;
        let _tapTimer = null;
        const versionEl = document.getElementById('app-version');
        if (versionEl) {
            versionEl.addEventListener('click', () => {
                _tapCount++;
                if (_tapTimer) clearTimeout(_tapTimer);
                _tapTimer = setTimeout(() => { _tapCount = 0; }, 600);
                if (_tapCount >= 3) {
                    _tapCount = 0;
                    toggle();
                }
            });
        }

        function toggle() {
            _enabled = !_enabled;
            document.getElementById('debug-toggle').style.display = _enabled ? 'block' : 'none';
            if (!_enabled) {
                document.getElementById('debug-panel').style.display = 'none';
            }
        }

        // Hook console.log/warn/error to capture entries
        const origLog = console.log;
        const origWarn = console.warn;
        const origError = console.error;

        function addLine(level, args) {
            const ts = new Date().toTimeString().split(' ')[0]; // HH:MM:SS
            const text = Array.from(args).map(a => {
                if (typeof a === 'object') {
                    try { return JSON.stringify(a); } catch { return String(a); }
                }
                return String(a);
            }).join(' ');

            _lines.push({ ts, level, text });
            if (_lines.length > MAX_LINES) _lines.shift();

            if (_enabled && document.getElementById('debug-panel').style.display !== 'none') {
                appendToDOM({ ts, level, text });
            }
        }

        function appendToDOM(entry) {
            const logEl = document.getElementById('debug-log');
            if (!logEl) return;
            const div = document.createElement('div');
            div.className = entry.level === 'error' ? 'debug-error' : entry.level === 'warn' ? 'debug-warn' : '';
            div.textContent = '[' + entry.ts + '] ' + entry.text;
            logEl.appendChild(div);
            logEl.scrollTop = logEl.scrollHeight;
            // Trim DOM nodes
            while (logEl.children.length > MAX_LINES) logEl.removeChild(logEl.firstChild);
        }

        console.log = function () { origLog.apply(console, arguments); addLine('log', arguments); };
        console.warn = function () { origWarn.apply(console, arguments); addLine('warn', arguments); };
        console.error = function () { origError.apply(console, arguments); addLine('error', arguments); };

        // v111: Direct log entry (bypasses console to avoid double-capture)
        function log(msg) {
            addLine('info', [msg]);
        }

        // v111: Copy full log buffer to clipboard with diagnostic header
        function copyLogs() {
            const header = '=== Online Curling Debug Log ===\n'
                + 'Exported: ' + new Date().toISOString() + '\n'
                + 'Version: ' + (document.getElementById('app-version')?.textContent || '?') + '\n'
                + 'UA: ' + navigator.userAgent + '\n'
                + 'Lines: ' + _lines.length + '/' + MAX_LINES + '\n'
                + '======================================\n\n';
            const text = header + _lines.map(e =>
                '[' + e.ts + '] ' + (e.level === 'error' ? 'ERROR ' : e.level === 'warn' ? 'WARN ' : '') + e.text
            ).join('\n');

            if (navigator.clipboard && navigator.clipboard.writeText) {
                return navigator.clipboard.writeText(text).then(() => true).catch(() => _fallbackCopy(text));
            }
            return Promise.resolve(_fallbackCopy(text));
        }

        function _fallbackCopy(text) {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            try { document.execCommand('copy'); } catch (e) { return false; }
            document.body.removeChild(ta);
            return true;
        }

        // Wire up toggle button and close button
        document.getElementById('debug-toggle')?.addEventListener('click', () => {
            const panel = document.getElementById('debug-panel');
            if (panel.style.display === 'none') {
                panel.style.display = 'flex';
                // Render buffered lines
                const logEl = document.getElementById('debug-log');
                logEl.innerHTML = '';
                _lines.forEach(entry => appendToDOM(entry));
            } else {
                panel.style.display = 'none';
            }
        });

        document.getElementById('debug-close')?.addEventListener('click', () => {
            document.getElementById('debug-panel').style.display = 'none';
        });

        // v111: Copy logs button
        document.getElementById('debug-copy')?.addEventListener('click', () => {
            copyLogs().then(ok => {
                const btn = document.getElementById('debug-copy');
                if (btn) {
                    const orig = btn.textContent;
                    btn.textContent = ok ? 'Copied!' : 'Failed';
                    setTimeout(() => { btn.textContent = orig; }, 1500);
                }
            });
        });

        return { toggle, isEnabled: () => _enabled, log, copyLogs };
    })();

    // --------------------------------------------------------
    // GLOBAL ERROR HANDLERS (v111 — feed into DebugPanel buffer)
    // --------------------------------------------------------
    window.onerror = function (message, source, lineno, colno, error) {
        const file = (source || '').split('/').pop();
        console.error('[UNCAUGHT] ' + message + ' @ ' + file + ':' + lineno + ':' + colno);
        if (error && error.stack) {
            console.error('[STACK] ' + error.stack.substring(0, 400));
        }
        return false;
    };

    window.addEventListener('unhandledrejection', function (event) {
        const reason = event.reason;
        const msg = reason instanceof Error
            ? reason.message + (reason.stack ? ' | ' + reason.stack.substring(0, 400) : '')
            : String(reason);
        console.error('[UNHANDLED_PROMISE] ' + msg);
    });

    // --------------------------------------------------------
    // PUSH NOTIFICATION SETUP
    // --------------------------------------------------------
    const PushSetup = (() => {
        let vapidKey = null;
        let wantPrompt = false; // user tapped "Turn alerts" — prompt once key arrives

        function urlBase64ToUint8Array(base64String) {
            const padding = '='.repeat((4 - base64String.length % 4) % 4);
            const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
            const rawData = atob(base64);
            const outputArray = new Uint8Array(rawData.length);
            for (let i = 0; i < rawData.length; i++) {
                outputArray[i] = rawData.charCodeAt(i);
            }
            return outputArray;
        }

        function supported() {
            return ('serviceWorker' in navigator) && ('PushManager' in window) && ('Notification' in window);
        }

        // iOS only delivers web push to an installed (Home Screen) web app
        function isIOS() {
            return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
                (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
        }
        function isStandalone() {
            return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
        }

        function updateButtons() {
            const perm = supported() ? Notification.permission : 'unsupported';
            const signedIn = !!localStorage.getItem('curling_token');
            document.querySelectorAll('.turn-alerts-btn').forEach(btn => {
                btn.style.display = signedIn ? '' : 'none';
                btn.classList.toggle('enabled', perm === 'granted');
                if (perm === 'granted') btn.textContent = '\u{1F514} Turn alerts on';
                else if (perm === 'denied') btn.textContent = '\u{1F515} Alerts blocked';
                else btn.textContent = '\u{1F514} Turn on turn alerts';
            });
        }

        async function subscribe() {
            if (!vapidKey || !supported()) return;
            try {
                if (Notification.permission !== 'granted') {
                    if (!wantPrompt) return;
                    const permission = await Notification.requestPermission();
                    updateButtons();
                    if (permission !== 'granted') return;
                }
                const registration = await navigator.serviceWorker.ready;
                let sub = await registration.pushManager.getSubscription();
                if (!sub) {
                    sub = await registration.pushManager.subscribe({
                        userVisibleOnly: true,
                        applicationServerKey: urlBase64ToUint8Array(vapidKey),
                    });
                }
                CurlingNetwork.sendPushSubscribe(sub.toJSON());
                localStorage.setItem('curling_push_ok', '1');
            } catch (err) {
                console.warn('Push subscription failed:', err);
            } finally {
                wantPrompt = false;
                updateButtons();
            }
        }

        // Tap handler for every "Turn alerts" button
        function onAlertsTap() {
            if (!supported()) {
                if (isIOS() && !isStandalone()) {
                    alert('To get turn alerts on iPhone/iPad: tap Share \u2192 "Add to Home Screen", then open Curling from your Home Screen and turn alerts on there.');
                } else {
                    alert('This browser does not support notifications.');
                }
                return;
            }
            if (Notification.permission === 'denied') {
                alert('Notifications are blocked for this site. Allow them in your browser/site settings to get turn alerts.');
                return;
            }
            wantPrompt = true;
            if (vapidKey) subscribe(); else CurlingNetwork.sendGetVapidKey();
        }

        document.addEventListener('click', (e) => {
            const btn = e.target.closest && e.target.closest('.turn-alerts-btn');
            if (btn) { e.preventDefault(); onAlertsTap(); }
        });

        return {
            // After login: refresh our subscription silently if already allowed
            init() {
                updateButtons();
                if (supported() && Notification.permission === 'granted') CurlingNetwork.sendGetVapidKey();
            },
            setup() { this.init(); },
            onVapidKey(key) {
                vapidKey = key;
                subscribe();
            },
            updateButtons,
        };
    })();

    // v130: Service worker → page messages (notification tapped while app is open)
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', (event) => {
            const msg = event.data || {};
            if (msg.type === 'push_resubscribe') {
                PushSetup.init();
                return;
            }
            if (msg.type === 'open_game' && msg.gameCode) {
                const code = String(msg.gameCode).toUpperCase();
                if (gameState.onlineMode && gameState.roomCode === code) {
                    CurlingNetwork.requestState();
                } else if (CurlingNetwork.isConnected()) {
                    CurlingNetwork.sendResumeGame(code);
                } else {
                    _pendingResumeCode = code;
                    CurlingNetwork.verifyConnection();
                }
            }
        });
    }

    // --------------------------------------------------------
    // BOT HELPERS
    // --------------------------------------------------------
    function isBotTurn() {
        return gameState.botMode && gameState.currentTeam === TEAMS.YELLOW;
    }

    function disableControlsForBot() {
        document.getElementById('controls-panel').classList.add('bot-disabled');
    }

    function enableControlsForHuman() {
        document.getElementById('controls-panel').classList.remove('bot-disabled');
    }

    // Set up throw controls based on whose turn it is.
    // v130: Online — THROW is enabled only when it's really our turn, nothing is
    // in flight, and the socket is up. No more "verify" gate that could stick.
    function setupTurnControls() {
        const throwBtn = document.getElementById('throw-btn');
        if (gameState.onlineMode) {
            const canThrow = isMyTurn() && gameState.phase === 'aiming'
                && !gameState._myThrowInFlight && !gameState._opponentThrowPending;
            if (canThrow) {
                const connected = CurlingNetwork.isConnected();
                enableControlsForHuman();
                throwBtn.style.display = '';
                throwBtn.disabled = !connected;
                throwBtn.textContent = connected ? 'THROW' : 'RECONNECTING...';
                throwBtn.classList.toggle('connecting', !connected);
                const key = gameState._lastEpoch + ':' + gameState._lastSeq;
                if (gameState._turnNotifiedKey !== key) {
                    gameState._turnNotifiedKey = key;
                    TabNotify.notify();
                }
                refreshShotTools();
            } else {
                disableControlsForBot();
                throwBtn.disabled = true;
                throwBtn.textContent = 'THROW';
                throwBtn.classList.remove('connecting');
            }
            return;
        }
        disableControlsForBot();
        throwBtn.disabled = true;
        throwBtn.textContent = 'THROW';
        throwBtn.classList.remove('connecting');
    }

    // ============================================================
    // v130: AUTHORITATIVE SNAPSHOT — the single way online state is applied
    // ============================================================
    function applyServerSnapshot(snap, opts) {
        if (!snap) return false;
        opts = opts || {};
        const sameEpoch = !!snap.epoch && snap.epoch === gameState._lastEpoch;
        if (!opts.force && sameEpoch && typeof snap.seq === 'number' && snap.seq < gameState._lastSeq) {
            console.log('[SNAPSHOT] ignoring stale seq ' + snap.seq + ' < ' + gameState._lastSeq);
            return false;
        }

        // A replay must never be "restored" over fresh server state
        if (gameState.isReplaying && gameState._replayRestore) gameState._replayRestore();
        if (gameState._autoReplayTimeout) {
            clearTimeout(gameState._autoReplayTimeout);
            gameState._autoReplayTimeout = null;
        }

        if (typeof snap.seq === 'number') gameState._lastSeq = snap.seq;
        if (snap.epoch) gameState._lastEpoch = snap.epoch;

        const src = snap.throwInProgress && Array.isArray(snap.liveStones) ? snap.liveStones : (snap.settledStones || []);
        gameState.stones = src.map(s => {
            const st = createStone(s.team, s.x, s.y, 0, 0, 0);
            st.active = s.active !== false;
            st.moving = !!s.moving;
            st.angle = s.angle || 0;
            return st;
        });
        if (snap.currentTeam) gameState.currentTeam = snap.currentTeam;
        gameState.redThrown = snap.redThrown || 0;
        gameState.yellowThrown = snap.yellowThrown || 0;
        gameState.currentEnd = snap.currentEnd || 1;
        if (snap.totalEnds) gameState.totalEnds = snap.totalEnds;
        gameState.redScore = snap.redScore || 0;
        gameState.yellowScore = snap.yellowScore || 0;
        gameState.hammer = snap.hammer || TEAMS.YELLOW;
        gameState.endScores = snap.endScores || [];
        if (snap.mode) gameState.isAsync = snap.mode === 'async';
        if (typeof snap.persisted === 'boolean') gameState.persisted = snap.persisted;
        if (typeof snap.opponentOnline === 'boolean') gameState.opponentConnected = snap.opponentOnline;

        if (snap.lastThrowParams && snap.lastPreThrowStones) {
            gameState.lastOpponentShot = { ...snap.lastThrowParams };
            gameState.lastOpponentShot.sweepLevel = snap.lastThrowParams.sweepLevel || 'none';
            gameState.lastOpponentShotStones = snap.lastPreThrowStones.map(s => ({
                team: s.team, x: s.x, y: s.y, vx: 0, vy: 0, omega: 0, active: true, moving: false,
            }));
            gameState._lastShotThrower = snap.lastThrowerTeam || null;
        } else {
            gameState.lastOpponentShot = null;
            gameState.lastOpponentShotStones = null;
        }

        // Reset all transient delivery state
        physicsAccumulator = 0;
        stoneTrail = [];
        gameState.deliveredStone = null;
        gameState.isSweeping = false;
        gameState.sweepLevel = 'none';
        gameState._opponentThrowPending = false;
        gameState._myThrowInFlight = false;
        gameState._nextTurnScheduled = false;
        const sweepBtn = document.getElementById('sweep-toggle-btn');
        sweepBtn.style.display = 'none';
        sweepBtn.classList.remove('sweeping', 'opponent-sweeping');
        hideDisconnectOverlay();
        updateModeUI();
        updateScoreboardNames();

        const lastWeight = snap.lastThrowParams ? snap.lastThrowParams.weight : null;
        if (lastWeight === null) SplitWatch.hide();
        else if (snap.throwInProgress) SplitWatch.start(lastWeight);
        else SplitWatch.settle(lastWeight, snap.splitTime);

        if (snap.phase === 'finished') {
            gameState.phase = 'gameover';
            VIEW.followStone = false;
            updateUI();
            if (document.getElementById('game-over-screen').style.display !== 'flex') showGameOver();
            return true;
        }
        if (document.getElementById('game-over-screen').style.display === 'flex') {
            document.getElementById('game-over-screen').style.display = 'none';
        }

        if (snap.throwInProgress) {
            gameState.phase = 'delivering';
            const last = gameState.stones[gameState.stones.length - 1];
            if (last && last.moving) {
                gameState.deliveredStone = last;
                VIEW.followStone = true;
            }
            if (snap.currentTeam === gameState.myTeam) {
                gameState._myThrowInFlight = true;
                sweepBtn.style.display = 'block';
                sweepBtn.textContent = 'HOLD TO SWEEP';
            } else {
                gameState._opponentThrowPending = true;
            }
            updateUI();
            setupTurnControls();
            return true;
        }

        VIEW.followStone = false;
        gameState.phase = 'aiming';
        updateUI();
        setupTurnControls();
        refreshShotTools();
        return true;
    }

    // v132: The exit button and game switcher live outside the controls panel,
    // so they keep working while the controls are locked for the other player.
    let myGamesList = [];

    function updateModeUI() {
        document.getElementById('exit-game-label').textContent =
            !gameState.onlineMode ? 'Menu' : gameState.persisted ? 'My Games' : 'Leave';
        document.body.classList.toggle('online-game', gameState.onlineMode);
        document.getElementById('local-new-game').style.display = gameState.onlineMode ? 'none' : '';
        refreshShotTools();
        renderGameSwitcher();
    }

    function renderGameSwitcher() {
        const bar = document.getElementById('game-switcher');
        const others = !gameState.onlineMode || !gameState.persisted ? [] : myGamesList
            .filter(g => !g.isWaiting && !g.isPendingInvite && g.gameCode !== gameState.roomCode)
            .sort((a, b) => Number(b.isMyTurn) - Number(a.isMyTurn));
        bar.innerHTML = '';
        for (const g of others) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'switch-game-btn' + (g.isMyTurn ? ' my-turn' : '');
            btn.textContent = (g.opponentName || 'Opponent') + (g.isMyTurn ? ' \u00B7 your turn' : '');
            btn.addEventListener('click', () => {
                btn.disabled = true;
                if (!CurlingNetwork.sendResumeGame(g.gameCode)) {
                    // Connection is down: the reconnect picks up the game we just chose
                    ConnStatus.show('Reconnecting\u2026');
                    CurlingNetwork.verifyConnection();
                }
            });
            bar.appendChild(btn);
        }
        bar.classList.toggle('visible', others.length > 0);
    }

    // Leave the game on screen. Works at any time: our turn, theirs, mid-throw,
    // even with the connection down (nothing waits for a server reply).
    function exitGame() {
        if (!gameState.onlineMode) { showWelcome(); return; }
        if (gameState.persisted) {
            CurlingNetwork.sendLeaveCurrentGame();
            returnToMyGames();
            return;
        }
        // Guest games can't be resumed, so leaving ends them
        if (gameState.phase !== 'gameover' &&
            !confirm('Leave this game? Guest games can\u2019t be resumed. Sign in to keep games going and jump between them.')) return;
        clearOnlineMode('exit-button');
        resetGame();
        updateModeUI();
        showWelcome();
    }

    function returnToMyGames() {
        CurlingNetwork.forgetGame();
        SeatTaken.hide();
        hideDisconnectOverlay();
        gameState.onlineMode = false;
        gameState.myTeam = null;
        gameState.roomCode = null;
        gameState.opponentInfo = null;
        gameState.isAsync = false;
        for (const id of ['online-team-badge', 'chat-btn', 'chat-popup', 'sync-btn', 'sweep-toggle-btn', 'end-summary-overlay', 'game-over-screen']) {
            document.getElementById(id).style.display = 'none';
        }
        document.getElementById('sweep-toggle-btn').classList.remove('sweeping', 'opponent-sweeping');
        document.getElementById('red-player-name').textContent = '';
        document.getElementById('yellow-player-name').textContent = '';
        VIEW.followStone = false;
        resetGame();
        updateModeUI();
        showLobbyScreen();
        showLobbyPanel('lobby-my-games-panel');
        CurlingNetwork.sendGetMyGames();
    }

    // Small status pill: "Reconnecting…" / "Synced"
    const ConnStatus = (() => {
        let el = null;
        let hideTimer = null;
        function ensure() {
            if (el) return el;
            el = document.createElement('div');
            el.id = 'conn-status';
            el.setAttribute('role', 'status');
            el.setAttribute('aria-live', 'polite');
            document.body.appendChild(el);
            return el;
        }
        return {
            show(text, autoHideMs) {
                const e = ensure();
                e.textContent = text;
                e.className = 'visible pending';
                if (hideTimer) clearTimeout(hideTimer);
                hideTimer = autoHideMs ? setTimeout(() => { e.className = ''; }, autoHideMs) : null;
            },
            ok(text) {
                const e = ensure();
                if (hideTimer) clearTimeout(hideTimer);
                if (!e.classList.contains('visible') && !text) return;
                e.textContent = text || 'Synced \u2713';
                e.className = 'visible ok';
                hideTimer = setTimeout(() => { e.className = ''; }, 1400);
            },
        };
    })();

    // v131: Split stopwatch — starts itself at the back line, stops at the hog
    // line, and adds a plain-words note once the shot is over. The reading comes
    // from the stone's position, so it survives sync corrections and replays.
    const SplitWatch = (() => {
        const TIP_KEY = 'curling_split_tip_seen';
        const OFF_KEY = 'curling_split_off';
        const el = document.getElementById('split-watch');
        const timeEl = document.getElementById('split-time');
        const noteEl = document.getElementById('split-note');
        const toggle = document.getElementById('split-toggle');
        let weight = null;
        let running = false;

        // On by default; the choice is remembered on this device. The clock keeps
        // running while hidden, so switching it back on shows the current shot.
        let enabled = true;
        try { enabled = localStorage.getItem(OFF_KEY) !== '1'; } catch (_) { }
        toggle.checked = enabled;
        document.body.classList.toggle('split-off', !enabled);
        toggle.addEventListener('change', () => {
            enabled = toggle.checked;
            document.body.classList.toggle('split-off', !enabled);
            try {
                if (enabled) localStorage.removeItem(OFF_KEY);
                else localStorage.setItem(OFF_KEY, '1');
            } catch (_) { }
        });

        const isWeight = (w) => typeof w === 'number' && Number.isFinite(w);

        function note(w, split) {
            // Compare what the player sees (hundredths)
            if (Math.abs(Math.round(split * 100) - Math.round(CurlingPhysics.SPLIT.buttonTime * 100)) <= 1) {
                return '\u{1F3AF} Button weight!';
            }
            const label = CurlingPhysics.weightLabel(w);
            return label === 'Too light' ? label : label + ' weight';
        }

        function showTipOnce() {
            try {
                if (localStorage.getItem(TIP_KEY)) return;
                localStorage.setItem(TIP_KEY, '1');
            } catch (_) { return; }
            showGameToast('That\u2019s your split! Curlers time the stone from the back line to the hog line. About 3.8 seconds is a draw to the button.', 9000);
        }

        return {
            start(w) {
                if (!isWeight(w)) { this.hide(); return; }
                weight = w;
                running = true;
                timeEl.textContent = '0.00 s';
                noteEl.textContent = '';
                el.className = 'visible running';
            },
            // Called every frame with the delivered stone
            update(stone) {
                if (!running || !stone) return;
                const done = stone.y >= P.nearHogLine;
                timeEl.textContent = CurlingPhysics.splitTime(weight, stone.y).toFixed(2) + ' s';
                if (!done) return;
                running = false;
                el.className = 'visible';
                if (enabled && !gameState.isReplaying) showTipOnce();
            },
            // Shot over: final time (the server's, when online) plus the note
            settle(w, officialSplit) {
                if (!isWeight(w)) w = weight;
                if (!isWeight(w)) return;
                weight = w;
                running = false;
                const split = isWeight(officialSplit) ? officialSplit : CurlingPhysics.splitTime(w);
                timeEl.textContent = split.toFixed(2) + ' s';
                noteEl.textContent = note(w, split);
                el.className = 'visible';
            },
            hide() {
                weight = null;
                running = false;
                el.className = '';
            },
        };
    })();

    // In-game toast (lobby toasts live in the lobby container)
    function showGameToast(message, ms) {
        let container = document.getElementById('game-toast-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'game-toast-container';
            document.body.appendChild(container);
        }
        // v133: Sit over the ice, never over the controls (on phones they are
        // below the ice, so a bottom toast used to cover the sweep button)
        const ice = canvas.getBoundingClientRect();
        if (ice.width > 0) {
            container.style.left = (ice.left + ice.width / 2) + 'px';
            container.style.width = Math.min(440, ice.width - 24) + 'px';
            container.style.bottom = (window.innerHeight - ice.bottom + 12) + 'px';
        }
        const toast = document.createElement('div');
        toast.className = 'game-toast';
        toast.textContent = message;
        container.appendChild(toast);
        setTimeout(() => { toast.remove(); }, ms || 3500);
    }

    // "This game is open on another device" prompt
    const SeatTaken = (() => {
        let el = null;
        function ensure() {
            if (el) return el;
            el = document.createElement('div');
            el.id = 'seat-taken-overlay';
            el.innerHTML = '<div class="seat-taken-content"><p>This game is open on another device or tab.</p>' +
                '<button id="seat-taken-play-here" class="lobby-btn">Play here</button></div>';
            document.body.appendChild(el);
            el.querySelector('#seat-taken-play-here').addEventListener('click', () => {
                el.style.display = 'none';
                ConnStatus.show('Syncing…', 4000);
                CurlingNetwork.rejoin();
            });
            return el;
        }
        return {
            show() { ensure().style.display = 'flex'; },
            hide() { if (el) el.style.display = 'none'; },
        };
    })();

    function triggerBotTurn() {
        if (!isBotTurn()) return;
        disableControlsForBot();
        document.getElementById('throw-btn').disabled = true;
        setTimeout(() => {
            if (gameState.phase !== 'aiming' || !isBotTurn()) return;
            // Still winding up thoughts about a game we left? Ask again shortly
            if (CurlingBot.isThinking()) triggerBotTurn();
            else CurlingBot.takeTurn(window._curlingBridge);
        }, 600);
    }

    // If the bot should be playing but nothing is happening, start its turn again
    let botIdleTime = 0;
    function checkBotIdle(dt) {
        const idle = isBotTurn() && gameState.phase === 'aiming' && !gameState.isReplaying && !CurlingBot.isThinking();
        botIdleTime = idle ? botIdleTime + dt : 0;
        if (botIdleTime > 4) {
            botIdleTime = 0;
            triggerBotTurn();
        }
    }

    // ============================================================
    // v136: LOCAL GAMES ARE SAVED
    // The game against the computer and the Pass & Play game are saved on this
    // device after every stone. Closing the app or playing online doesn't lose them.
    // ============================================================
    const LocalGame = (() => {
        const KEY = 'curling_local_';
        let mode = null; // '1p' or '2p' while that game is on the board
        const isTeam = (t) => t === TEAMS.RED || t === TEAMS.YELLOW;
        const isCount = (n) => Number.isInteger(n) && n >= 0;

        function read(m) {
            try {
                const s = JSON.parse(localStorage.getItem(KEY + m));
                const ok = s && s.v === 1 && isTeam(s.currentTeam) && isTeam(s.hammer) &&
                    [s.redThrown, s.yellowThrown, s.currentEnd, s.totalEnds, s.redScore, s.yellowScore].every(isCount) &&
                    Array.isArray(s.endScores) && Array.isArray(s.stones) &&
                    s.stones.every(st => isTeam(st.team) && Number.isFinite(st.x) && Number.isFinite(st.y));
                return ok ? s : null;
            } catch (_) { return null; }
        }

        function clear() {
            if (mode) try { localStorage.removeItem(KEY + mode); } catch (_) { }
        }

        const started = () => gameState.redThrown + gameState.yellowThrown > 0 || gameState.currentEnd > 1;

        // Only called between stones, so the saved board is always at rest
        function save() {
            if (!mode || gameState.onlineMode || gameState.isReplaying) return;
            if (gameState.phase === 'gameover' || !started()) return clear();
            const { currentTeam, hammer, redThrown, yellowThrown, currentEnd, totalEnds, redScore, yellowScore, endScores } = gameState;
            try {
                localStorage.setItem(KEY + mode, JSON.stringify({
                    v: 1, currentTeam, hammer, redThrown, yellowThrown, currentEnd, totalEnds, redScore, yellowScore, endScores,
                    difficulty: CurlingBot.getDifficulty(),
                    stones: gameState.stones.filter(s => s.active).map(s => ({ team: s.team, x: s.x, y: s.y, angle: s.angle })),
                }));
            } catch (_) { /* storage full or blocked: play on without saving */ }
        }

        // Finish any stone still moving, save, and let go of the board
        function park() {
            if (!mode || gameState.onlineMode) return;
            if (gameState.isReplaying && gameState._replayRestore) gameState._replayRestore();
            settleLocalThrow();
            save();
            mode = null;
        }

        // Put this mode's game on the board: the saved one, or a new one
        function open(m) {
            if (mode === m && !gameState.onlineMode) return;
            park();
            mode = m;
            gameState.totalEnds = parseInt(document.querySelector('.ends-local-btn.active').dataset.ends);
            document.getElementById('game-over-screen').style.display = 'none';
            document.getElementById('end-summary-overlay').style.display = 'none';
            const s = read(m);
            resetGame();
            if (!s) return;
            const { currentTeam, hammer, redThrown, yellowThrown, currentEnd, totalEnds, redScore, yellowScore, endScores } = s;
            Object.assign(gameState, { currentTeam, hammer, redThrown, yellowThrown, currentEnd, totalEnds, redScore, yellowScore, endScores });
            gameState.stones = s.stones.map(st => {
                const stone = createStone(st.team, st.x, st.y);
                stone.angle = st.angle || 0;
                return stone;
            });
            if (m === '1p') selectDifficulty(s.difficulty);
            updateUI();
            checkEndOfEndStuck(); // closed while an end was being scored
        }

        // Start over
        function restart() {
            clear();
            gameState.totalEnds = parseInt(document.querySelector('.ends-local-btn.active').dataset.ends);
            document.getElementById('game-over-screen').style.display = 'none';
            resetGame();
        }

        function confirmRestart() {
            if (!mode || !started() || gameState.phase === 'gameover') return true;
            return confirm('Start a new game? The one you are playing will be lost.');
        }

        function describe(m, fallback) {
            const s = read(m);
            return s ? `Continue \u00B7 End ${s.currentEnd} \u00B7 ${s.redScore}\u2013${s.yellowScore}` : fallback;
        }

        return { open, park, save, clear, restart, confirmRestart, describe };
    })();

    function selectDifficulty(level) {
        const btn = document.getElementById('diff-' + level);
        if (!btn) return;
        document.querySelectorAll('.diff-btn').forEach(b => b.classList.toggle('active', b === btn));
        CurlingBot.setDifficulty(level);
    }

    // Jump a stone in motion to where it stops and move on to the next turn
    function settleLocalThrow() {
        if (gameState.onlineMode || gameState.isReplaying) return;
        if (gameState.phase === 'delivering' || gameState.phase === 'settling') {
            if (physicsWorker && gameState._workerActive) {
                physicsWorker.postMessage({ type: 'stop' });
                gameState._workerActive = false;
            }
            fastForwardPhysics();
            checkFGZViolation();
            gameState.phase = 'waitingNextTurn';
            gameState.isSweeping = false;
            document.getElementById('sweep-toggle-btn').style.display = 'none';
            VIEW.followStone = false;
            nextTurn();
        } else if (gameState.phase === 'waitingNextTurn') {
            nextTurn();
        }
    }

    // Score the end after a short pause, unless the player has moved on by then
    function scheduleEndEnd() {
        const gs = gameState;
        setTimeout(() => {
            if (gameState === gs && !gs.onlineMode && gs.phase === 'scoring') endEnd();
        }, 1500);
    }

    // --------------------------------------------------------
    // ONLINE HELPERS
    // --------------------------------------------------------
    function isMyTurn() {
        return gameState.onlineMode && gameState.currentTeam === gameState.myTeam;
    }

    function isOnlineOpponentTurn() {
        return gameState.onlineMode && gameState.currentTeam !== gameState.myTeam;
    }

    // --------------------------------------------------------
    // STONE CREATION
    // --------------------------------------------------------
    function createStone(team, x, y, vx, vy, omega) {
        return {
            team,
            x,
            y,
            vx: vx || 0,
            vy: vy || 0,
            omega: omega || 0,
            angle: 0,
            active: true,
            moving: false,
            hasHitStone: false, // tracks if this stone has contacted another stone
        };
    }

    // --------------------------------------------------------
    // DELIVERY
    // --------------------------------------------------------
    // Trail for showing curl path
    let stoneTrail = [];

    // Hog-line violation indicator
    let hogLineViolation = null; // { x, y, timer }

    // Free Guard Zone (FGZ) violation indicator
    let fgzViolation = null; // { timer }
    let extraEndNotice = null; // { timer }

    // FGZ snapshots — saved positions of protected stones before each throw
    let fgzSnapshots = []; // [{ stone, x, y }]

    // --------------------------------------------------------
    // FREE GUARD ZONE (5-Rock Rule)
    // --------------------------------------------------------
    // The FGZ is the area between the far hog line and the front of the house
    // (12-foot ring), NOT including inside the house.
    // During the first 5 stones of each end, opponent stones in the FGZ
    // cannot be removed. If they are, the thrown stone is removed and
    // displaced stones are restored.

    function isInFreeGuardZone(stone) {
        if (!stone.active) return false;
        const distToTee = Math.sqrt(stone.x * stone.x + (stone.y - P.farTeeLine) ** 2);
        // In FGZ: past the far hog line, but NOT inside the house (12-foot ring)
        return stone.y >= P.farHogLine && distToTee > HOUSE.twelveFoot + STONE_R;
    }

    function getTotalStonesThrown() {
        return gameState.redThrown + gameState.yellowThrown;
    }

    function snapshotFGZStones() {
        // Only protect during first 5 stones of the end
        // Snapshot is taken BEFORE the current throw (throw count already incremented)
        // So we check if total thrown <= 5 (this is the 1st through 5th stone)
        const totalThrown = getTotalStonesThrown();
        if (totalThrown > 5) {
            fgzSnapshots = [];
            return;
        }

        // Snapshot all opponent's stones currently in the FGZ
        fgzSnapshots = [];
        for (const stone of gameState.stones) {
            if (stone === gameState.deliveredStone) continue; // skip the just-thrown stone
            if (stone.team === gameState.currentTeam) continue; // only protect opponent's stones
            if (isInFreeGuardZone(stone)) {
                fgzSnapshots.push({ stone, x: stone.x, y: stone.y });
            }
        }
    }

    function checkFGZViolation() {
        if (fgzSnapshots.length === 0) return;

        let violated = false;
        for (const snap of fgzSnapshots) {
            const stone = snap.stone;
            // FGZ rule: a protected guard stone can be HIT and moved — that's
            // legal and the stone stays wherever it ends up (even into the house).
            // The violation ONLY occurs if the guard is knocked completely OUT
            // OF PLAY (deactivated / out of bounds). Moving it is fine.
            if (!stone.active) {
                // Stone was removed from play — restore it to pre-throw position
                stone.active = true;
                stone.x = snap.x;
                stone.y = snap.y;
                stone.vx = 0;
                stone.vy = 0;
                stone.omega = 0;
                stone.moving = false;
                stone.fadeOut = undefined;
                violated = true;
            }
        }

        if (violated && gameState.deliveredStone) {
            // Remove the thrown stone from play
            deactivateStone(gameState.deliveredStone, true);
            fgzViolation = { timer: 2000 }; // show indicator for 2s
        }

        fgzSnapshots = [];
    }

    function deliverStoneWithParams(aimDeg, weightPct, spinDir, spinAmount) {
        const speed = CurlingPhysics.weightToSpeed(weightPct);
        const aimRad = aimDeg * Math.PI / 180;

        // Stone starts at hack, center line, moving toward far end
        const startX = 0;
        const startY = P.hack + 1.0; // just past the hack

        const vx = speed * Math.sin(aimRad);
        const vy = speed * Math.cos(aimRad);

        const omega = CurlingPhysics.rotationsToAngularVelocity(spinAmount, speed) * spinDir;

        const stone = createStone(gameState.currentTeam, startX, startY, vx, vy, omega);
        stone.moving = true;
        stoneTrail = [{ x: startX, y: startY }];
        gameState.stones.push(stone);
        gameState.deliveredStone = stone;

        // Update throw count
        if (gameState.currentTeam === TEAMS.RED) {
            gameState.redThrown++;
        } else {
            gameState.yellowThrown++;
        }

        gameState.phase = 'delivering';
        SplitWatch.start(weightPct);
        document.getElementById('throw-btn').disabled = true;
        document.getElementById('sweep-toggle-btn').style.display = 'block';
        document.getElementById('sweep-toggle-btn').textContent = 'SWEEP';
        document.getElementById('throw-btn').style.display = 'none';

        // Camera follows stone
        VIEW.followStone = true;

        // Snapshot FGZ-protected stones before this throw resolves
        snapshotFGZStones();

        // v112: Online throws no longer use Worker — server runs physics.
        // Worker is only used for local/bot mode replay.
    }

    // --------------------------------------------------------
    // LINE BAR (v135) — timing the release
    // --------------------------------------------------------
    // THROW starts a marker that runs out along a bar and back. Stop it in the
    // green for a perfect line; outside it the stone goes slightly off line, to
    // the side of the miss. Weight is never touched. The aim line swings with
    // the marker, so what you see is where the stone will go.
    // Medium and Hard against the computer, and Pass & Play. Not Easy or online.
    const LineBar = (() => {
        const OFF_KEY = 'curling_line_bar_off';
        // half: half-width of the green (bar runs -1..1); pass: ms per crossing;
        // miss: aim error at the end of the bar (0.22 deg = half a stone at the
        // house, 0.55 deg = a stone and a quarter)
        const FEEL = {
            medium: { half: 0.16, pass: 1500, miss: 0.22 },
            hard: { half: 0.09, pass: 1050, miss: 0.55 },
        };
        const bar = document.getElementById('line-bar');
        const text = document.getElementById('line-bar-text');
        const zone = document.getElementById('line-bar-zone');
        const marker = document.getElementById('line-bar-marker');
        const toggle = document.getElementById('line-bar-toggle');
        const panel = document.getElementById('controls-panel');
        let run = null;
        let hideTimer = null;

        let enabled = true;
        try { enabled = localStorage.getItem(OFF_KEY) !== '1'; } catch (_) { }
        toggle.checked = enabled;
        toggle.addEventListener('change', () => {
            enabled = toggle.checked;
            try {
                if (enabled) localStorage.removeItem(OFF_KEY);
                else localStorage.setItem(OFF_KEY, '1');
            } catch (_) { }
        });

        function feel() {
            if (!enabled || gameState.onlineMode) return null;
            return gameState.botMode ? FEEL[CurlingBot.getDifficulty()] || null : FEEL.medium;
        }

        // Out and back: -1 -> 1 -> -1
        function positionAt(now) {
            const t = (now - run.started) / run.feel.pass;
            return t <= 1 ? -1 + 2 * t : 1 - 2 * (t - 1);
        }

        function missAt(pos) {
            const past = Math.abs(pos) - run.half;
            return past <= 0 ? 0 : Math.sign(pos) * run.feel.miss * past / (1 - run.half);
        }

        function start(weight, onThrow) {
            const f = feel();
            if (!f) return false;
            if (run) return true;
            // Big weight is harder to throw on line
            const half = f.half * (1 - 0.35 * Math.max(0, Math.min(1, (weight - 45) / 55)));
            const g = gameState;
            const thrown = getTotalStonesThrown();
            run = {
                feel: f, half, onThrow, offset: 0, started: performance.now(),
                valid: () => gameState === g && g.phase === 'aiming' && !g.onlineMode && getTotalStonesThrown() === thrown,
            };
            clearTimeout(hideTimer);
            zone.style.left = (50 - half * 50) + '%';
            zone.style.width = (half * 100) + '%';
            marker.style.left = '0%';
            bar.className = 'show';
            text.textContent = 'Tap in the green';
            panel.classList.add('timing');
            requestAnimationFrame(tick);
            return true;
        }

        function tick(now) {
            if (!run) return;
            if (!run.valid()) return cancel();
            if (now - run.started >= 2 * run.feel.pass) return release(null);
            const pos = positionAt(Math.max(now, run.started));
            marker.style.left = ((pos + 1) * 50) + '%';
            run.offset = missAt(pos);
            requestAnimationFrame(tick);
        }

        // pos null = never tapped: a moderate miss to either side
        function release(pos) {
            const { onThrow } = run;
            const late = pos === null;
            const at = late ? (Math.random() < 0.5 ? -0.65 : 0.65) : pos;
            const miss = missAt(at);
            marker.style.left = ((at + 1) * 50) + '%';
            const side = miss < 0 ? 'left' : 'right';
            const far = Math.abs(miss) > run.feel.miss * 0.5;
            text.textContent = miss === 0 ? 'On the broom!'
                : (late ? 'Too late: ' : '') + (far ? 'Off to the ' : 'A bit ') + side;
            bar.className = 'show ' + (miss === 0 ? 'good' : 'off');
            run = null;
            panel.classList.remove('timing');
            hideTimer = setTimeout(() => { bar.className = ''; }, 1500);
            onThrow(miss);
        }

        function cancel() {
            run = null;
            panel.classList.remove('timing');
            bar.className = '';
        }

        // The second tap counts anywhere on the screen, the moment the finger
        // lands. The exit button and settings still work, and call the throw off.
        document.addEventListener('pointerdown', (e) => {
            if (!run) return;
            if (e.target.closest && e.target.closest('#settings-wrapper')) return cancel();
            if (!run.valid()) return cancel();
            e.preventDefault();
            e.stopPropagation();
            release(positionAt(Math.min(performance.now(), run.started + 2 * run.feel.pass)));
        }, true);
        document.addEventListener('keydown', (e) => {
            if (!run || (e.code !== 'Space' && e.code !== 'Enter')) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            if (!e.repeat && run.valid()) release(positionAt(Math.min(performance.now(), run.started + 2 * run.feel.pass)));
        }, true);
        document.addEventListener('visibilitychange', () => { if (document.hidden && run) cancel(); });

        return {
            start,
            offset: () => run ? run.offset : 0,
            state: () => !run ? null : run.offset === 0 ? 'good' : 'off',
        };
    })();

    // The player's throw: through the line bar when it's in play
    function throwStone() {
        if (isBotTurn()) return deliverStone();
        const weight = parseFloat(document.getElementById('weight-slider').value);
        if (!LineBar.start(weight, (miss) => deliverStone(miss))) deliverStone();
    }

    // lineMiss: degrees off the chosen aim, from the line bar
    function deliverStone(lineMiss = 0) {
        const aimDeg = parseFloat(document.getElementById('aim-slider').value) + lineMiss;
        const weightPct = parseFloat(document.getElementById('weight-slider').value);
        const spinAmount = parseFloat(document.getElementById('spin-amount-slider').value);
        const spinDir = document.getElementById('spin-cw').classList.contains('active') ? 1 : -1;

        console.log('[DELIVER] Throwing! currentTeam=' + gameState.currentTeam + ' myTeam=' + gameState.myTeam + ' redThrown=' + gameState.redThrown + ' yellowThrown=' + gameState.yellowThrown);

        // v107: Cancel any pending auto-replay — player wants to throw, not watch replay
        if (gameState._autoReplayTimeout) {
            clearTimeout(gameState._autoReplayTimeout);
            gameState._autoReplayTimeout = null;
        }
        // v107: Cancel any in-progress replay (restores real stone state first)
        if (gameState.isReplaying && gameState._replayRestore) {
            console.log('[DELIVER] Cancelling in-progress replay before throw');
            gameState._replayRestore();
        }

        // v113: Online mode — send throw to server, server runs physics
        // Sweep is controlled by the NON-throwing player, not the thrower
        if (gameState.onlineMode) {
            // v130: throwId makes a resend after a flaky connection idempotent
            const throwId = 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
            const sent = CurlingNetwork.sendThrow({
                aim: aimDeg,
                weight: weightPct,
                spinDir,
                spinAmount,
                sweepLevel: 'none',
                throwId,
            });
            if (!sent) {
                console.error('[DELIVER] sendThrow failed — WS dead');
                const throwBtn = document.getElementById('throw-btn');
                throwBtn.disabled = true;
                throwBtn.textContent = 'RECONNECTING...';
                throwBtn.classList.add('connecting');
                ConnStatus.show('Reconnecting…');
                CurlingNetwork.verifyConnection();
                return;
            }

            // v113d: Create local stone immediately for visual feedback.
            // sync_positions from server will update position every ~100ms.
            const stoneSpeed = CurlingPhysics.weightToSpeed(weightPct);
            const aimRad = aimDeg * Math.PI / 180;
            const startX = 0;
            const startY = P.hack + 1.0;
            const vx = stoneSpeed * Math.sin(aimRad);
            const vy = stoneSpeed * Math.cos(aimRad);
            const omega = CurlingPhysics.rotationsToAngularVelocity(spinAmount, stoneSpeed) * spinDir;

            const stone = createStone(gameState.currentTeam, startX, startY, vx, vy, omega);
            stone.moving = true;
            gameState.stones.push(stone);
            gameState.deliveredStone = stone;
            stoneTrail = [{ x: startX, y: startY }];

            gameState.phase = 'delivering';
            SplitWatch.start(weightPct);
            gameState._myThrowInFlight = true; // v115b: thrower can sweep their own stone
            VIEW.followStone = true;
            document.getElementById('throw-btn').disabled = true;
            document.getElementById('throw-btn').style.display = 'none';
            // v115b: Show sweep button for the thrower
            const sweepBtn = document.getElementById('sweep-toggle-btn');
            sweepBtn.style.display = 'block';
            sweepBtn.textContent = 'HOLD TO SWEEP';
            sweepBtn.classList.remove('sweeping', 'opponent-sweeping');
            gameState.isSweeping = false;
            gameState.sweepLevel = 'none';
            updateUI();
            return; // Server will send sync_positions + throw_result
        }

        // Local/bot mode — run physics on client (unchanged)
        // Reset sweep tracking for local throw
        gameState._throwSweepLevel = 'none';
        gameState._sweepTimeline = [];
        gameState._simStepCount = 0;
        deliverStoneWithParams(aimDeg, weightPct, spinDir, spinAmount);
    }

    // --------------------------------------------------------
    // SCORING
    // --------------------------------------------------------
    function calculateEndScore() {
        // Find the stone closest to the button
        const teeX = 0;
        const teeY = P.farTeeLine;

        const activeStones = gameState.stones.filter(s => s.active);

        if (activeStones.length === 0) return { team: null, points: 0 };

        // Sort all stones by distance to button
        const scored = activeStones.map(s => ({
            stone: s,
            dist: Math.sqrt((s.x - teeX) ** 2 + (s.y - teeY) ** 2),
        })).sort((a, b) => a.dist - b.dist);

        // Only stones within the 12-foot house score
        const inHouse = scored.filter(s => s.dist <= HOUSE.twelveFoot + STONE_R);

        if (inHouse.length === 0) return { team: null, points: 0 };

        const closestTeam = inHouse[0].stone.team;

        // Count consecutive stones of the closest team
        // that are closer than the nearest stone of the other team
        let points = 0;
        const otherTeamClosest = inHouse.find(s => s.stone.team !== closestTeam);
        const otherDist = otherTeamClosest ? otherTeamClosest.dist : Infinity;

        for (const s of inHouse) {
            if (s.stone.team === closestTeam && s.dist < otherDist) {
                points++;
            }
        }

        return { team: closestTeam, points };
    }

    function endEnd() {
        // v112: In online mode, scoring is handled by the server. endEnd() only runs for local/bot.
        const result = calculateEndScore();

        gameState.endScores.push(result);

        if (result.team === TEAMS.RED) {
            gameState.redScore += result.points;
        } else if (result.team === TEAMS.YELLOW) {
            gameState.yellowScore += result.points;
        }

        document.getElementById('red-total').textContent = gameState.redScore;
        document.getElementById('yellow-total').textContent = gameState.yellowScore;

        if (gameState.currentEnd >= gameState.totalEnds) {
            if (gameState.redScore === gameState.yellowScore) {
                gameState.totalEnds++;
                extraEndNotice = { timer: 2500 };
            } else {
                gameState.phase = 'gameover';
                LocalGame.clear();
                showGameOver();
                return;
            }
        }

        gameState.currentEnd++;
        document.getElementById('current-end').textContent = gameState.currentEnd;

        if (result.team && result.points > 0) {
            gameState.currentTeam = result.team;
            gameState.hammer = result.team === TEAMS.RED ? TEAMS.YELLOW : TEAMS.RED;
        }

        stopPhysicsWorker();
        gameState.redThrown = 0;
        gameState.yellowThrown = 0;
        gameState.stones = [];
        gameState.phase = 'aiming';
        gameState.deliveredStone = null;
        gameState._nextTurnScheduled = false;
        gameState._opponentThrowPending = false;
        gameState._myThrowInFlight = false;
        LocalGame.save();

        updateUI();

        const gs = gameState;
        setTimeout(() => {
            if (gameState !== gs || gs.onlineMode) return;
            if (isBotTurn()) {
                triggerBotTurn();
            } else {
                enableControlsForHuman();
                document.getElementById('throw-btn').disabled = false;
            }
        }, 500);
    }

    // v115: End summary popup — shown when an end completes in online (or local/bot) mode
    function showEndSummary(endNumber, scoringTeam, points, hammerTeam) {
        const overlay = document.getElementById('end-summary-overlay');
        const title = document.getElementById('end-summary-title');
        const result = document.getElementById('end-summary-result');
        const hammer = document.getElementById('end-summary-hammer');

        title.textContent = 'End ' + endNumber + ' Complete';

        if (!scoringTeam || points === 0) {
            // Blank end — no score
            result.textContent = 'Blank End \u2014 No Score';
            result.style.color = '#888';
        } else {
            // A team scored
            let teamName;
            if (gameState.onlineMode) {
                teamName = (scoringTeam === gameState.myTeam) ? 'You scored' : 'Opponent scored';
            } else if (gameState.botMode) {
                teamName = (scoringTeam === TEAMS.RED) ? 'You scored' : 'Bot scored';
            } else {
                teamName = scoringTeam.charAt(0).toUpperCase() + scoringTeam.slice(1) + ' scored';
            }
            result.textContent = teamName + ' ' + points + (points === 1 ? ' point' : ' points') + '!';
            result.style.color = (scoringTeam === TEAMS.RED) ? '#e53935' : '#fdd835';
        }

        // Hammer info for next end
        let hammerName;
        if (gameState.onlineMode) {
            hammerName = (hammerTeam === gameState.myTeam) ? 'You have' : 'Opponent has';
        } else if (gameState.botMode) {
            hammerName = (hammerTeam === TEAMS.RED) ? 'You have' : 'Bot has';
        } else {
            hammerName = hammerTeam.charAt(0).toUpperCase() + hammerTeam.slice(1) + ' has';
        }
        hammer.textContent = hammerName + ' the hammer \u{1F528}';

        overlay.style.display = 'flex';
    }

    // Continue button dismisses the end summary and sets up next turn
    document.getElementById('end-summary-continue').addEventListener('click', () => {
        document.getElementById('end-summary-overlay').style.display = 'none';
        if (gameState.onlineMode) {
            // A throw may already be underway (opponent didn't wait for us)
            if (gameState._opponentThrowPending || gameState._myThrowInFlight) return;
            gameState.phase = 'aiming';
            updateUI();
            setupTurnControls();
            return;
        }
        gameState.phase = 'aiming';
        updateUI();
        setupTurnControls();

        // For local/bot mode, trigger bot turn if applicable
        if (!gameState.onlineMode && isBotTurn()) {
            triggerBotTurn();
        } else if (!gameState.onlineMode) {
            enableControlsForHuman();
            document.getElementById('throw-btn').disabled = false;
        }
    });

    // v116: Quick guide popup — shown once after first online login
    function showQuickGuide() {
        document.getElementById('quick-guide-overlay').style.display = 'flex';
    }

    document.getElementById('quick-guide-dismiss').addEventListener('click', () => {
        document.getElementById('quick-guide-overlay').style.display = 'none';
    });

    function showGameOver() {
        // Game is over — clear the active session so page refresh doesn't try to rejoin
        CurlingNetwork.clearActiveSession();

        const screen = document.getElementById('game-over-screen');
        const winnerText = document.getElementById('winner-text');
        const finalScores = document.getElementById('final-scores');

        let winner;
        if (gameState.redScore > gameState.yellowScore) {
            if (gameState.onlineMode) {
                winner = gameState.myTeam === TEAMS.RED ? 'You Win!' : 'You Lose!';
            } else {
                winner = gameState.botMode ? 'You Win!' : 'Red Wins!';
            }
        } else if (gameState.yellowScore > gameState.redScore) {
            if (gameState.onlineMode) {
                winner = gameState.myTeam === TEAMS.YELLOW ? 'You Win!' : 'You Lose!';
            } else {
                winner = gameState.botMode ? 'Bot Wins!' : 'Yellow Wins!';
            }
        } else {
            winner = "It's a Tie!";
        }

        winnerText.textContent = winner;

        // Build score labels — show player names in online mode
        let redLabel = 'Red';
        let yellowLabel = 'Yellow';
        if (gameState.onlineMode) {
            const myName = localStorage.getItem('curling_username') || 'You';
            const oppName = gameState.opponentInfo ? gameState.opponentInfo.username : 'Guest';
            if (gameState.myTeam === TEAMS.RED) {
                redLabel = myName;
                yellowLabel = oppName;
            } else {
                redLabel = oppName;
                yellowLabel = myName;
            }
        }

        finalScores.innerHTML = `
            <div style="color:#e53935">${redLabel}: ${gameState.redScore}</div>
            <div style="color:#fdd835">${yellowLabel}: ${gameState.yellowScore}</div>
            <br>
            <div style="font-size:16px; color:#888">
                ${gameState.endScores.map((s, i) =>
            `End ${i + 1}: ${s.team ? (s.team === 'red' ? redLabel : yellowLabel) + ' +' + s.points : 'Blank'}`
        ).join('<br>')}
            </div>
        `;

        showMatchupOnGameOver();
        screen.style.display = 'flex';

        // Show rematch/leave buttons in online mode, hide new-game
        const newGameBtn = document.getElementById('new-game-btn');
        const rematchBtn = document.getElementById('rematch-btn');
        const leaveBtn = document.getElementById('leave-btn');
        if (gameState.onlineMode) {
            newGameBtn.style.display = 'none';
            rematchBtn.style.display = 'inline-block';
            rematchBtn.textContent = 'Rematch';
            rematchBtn.disabled = false;
            leaveBtn.style.display = 'inline-block';
            // Record game result for win/loss tracking
            CurlingNetwork.sendGameOver(gameState.redScore, gameState.yellowScore, gameState.currentEnd);
            // Reset rating update display (will be populated by rating_update message)
            const ratingInfo = document.getElementById('rating-update-info');
            if (ratingInfo) ratingInfo.style.display = 'none';
        } else {
            newGameBtn.style.display = 'inline-block';
            rematchBtn.style.display = 'none';
            leaveBtn.style.display = 'none';
        }

        // v111: Show copy debug logs button in online mode
        const copyLogsBtn = document.getElementById('gameover-copy-logs');
        if (copyLogsBtn) {
            copyLogsBtn.style.display = gameState.onlineMode ? 'inline-block' : 'none';
            copyLogsBtn.textContent = '\u{1F4CB} Copy Debug Logs';
        }
    }

    // --------------------------------------------------------
    // END-OF-END SAFETY NET
    // --------------------------------------------------------
    // Detects if the game is stuck with all 16 stones thrown but not in scoring.
    // This catches edge cases from reconnects, cached code, or timing issues.
    function checkEndOfEndStuck() {
        if (gameState.redThrown >= 8 && gameState.yellowThrown >= 8 &&
            gameState.phase !== 'scoring' && gameState.phase !== 'gameover' &&
            gameState.phase !== 'delivering' && gameState.phase !== 'settling') {
            console.log('[SAFETY] End-of-end stuck detected! phase=' + gameState.phase +
                ' redThrown=' + gameState.redThrown + ' yellowThrown=' + gameState.yellowThrown +
                ' — forcing scoring');
            gameState.phase = 'scoring';
            gameState.deliveredStone = null;
            VIEW.followStone = false;
            scheduleEndEnd();
            return true;
        }
        return false;
    }

    // Periodic safety: auto-detect stuck end-of-end in the game loop.
    // Only triggers when the game is in a PASSIVE phase (aiming/waitingNextTurn)
    // with all 16 stones thrown — never during active delivery or settling.
    // v112: Safety: if _opponentThrowPending or _myThrowInFlight stays true for too long
    // (e.g. throw_result was lost), recover after 10 seconds via ping.
    let _throwPendingTimer = 0;
    function checkOpponentThrowPendingTimeout(dt) {
        if ((gameState._opponentThrowPending || gameState._myThrowInFlight) && !document.hidden) {
            _throwPendingTimer += dt;
            if (_throwPendingTimer > 12.0) {
                // v130: Don't guess — ask the server. A long throw just stays "delivering";
                // a missed result gets fixed by the snapshot.
                _throwPendingTimer = 0;
                console.log('[SAFETY] throw pending for 12s — requesting server state');
                if (!CurlingNetwork.requestState()) CurlingNetwork.verifyConnection();
            }
        } else {
            _throwPendingTimer = 0;
        }
    }

    let _endOfEndStuckTimer = 0;
    function checkEndOfEndStuckPeriodic(dt) {
        if (gameState.redThrown >= 8 && gameState.yellowThrown >= 8 &&
            gameState.phase !== 'scoring' && gameState.phase !== 'gameover' &&
            gameState.phase !== 'delivering' && gameState.phase !== 'settling') {
            _endOfEndStuckTimer += dt;
            if (_endOfEndStuckTimer > 5.0) {
                _endOfEndStuckTimer = 0;
                checkEndOfEndStuck();
            }
        } else {
            _endOfEndStuckTimer = 0;
        }
    }

    // v112: checkNobodysTurnStuck removed — server owns turns, no more stuck state

    // --------------------------------------------------------
    // PERIODIC STATE SNAPSHOT (v111 — for debug log export)
    // --------------------------------------------------------
    let _lastSnapshotSec = 0;
    function logStateSnapshot(timestampMs) {
        if (!gameState.onlineMode) return;
        const sec = timestampMs / 1000;
        if (sec - _lastSnapshotSec < 8) return;
        _lastSnapshotSec = sec;

        const active = gameState.stones.filter(s => s.active).length;
        DebugPanel.log(
            '[STATE] p=' + gameState.phase
            + ' turn=' + gameState.currentTeam
            + ' me=' + gameState.myTeam
            + ' end=' + gameState.currentEnd + '/' + gameState.totalEnds
            + ' thr=R' + gameState.redThrown + '/Y' + gameState.yellowThrown
            + ' sc=' + gameState.redScore + '-' + gameState.yellowScore
            + ' st=' + active
            + ' wkr=' + gameState._workerActive
            + ' opp=' + gameState._opponentThrowPending
            + ' seq=' + gameState._lastSeq
            + ' hid=' + document.hidden
            + ' ws=' + CurlingNetwork.isConnected()
        );
    }

    // --------------------------------------------------------
    // UI
    // --------------------------------------------------------
    function updateUI() {
        refreshShotTools();
        const teamLabel = document.getElementById('current-team-label');
        const stonesLabel = document.getElementById('stones-remaining');

        if (gameState.onlineMode) {
            teamLabel.textContent = isMyTurn() ? "Your Turn" : "Opponent's Turn";
        } else if (gameState.botMode) {
            teamLabel.textContent = gameState.currentTeam === TEAMS.RED ? "Your Turn" : "Bot's Turn";
        } else {
            teamLabel.textContent = gameState.currentTeam === TEAMS.RED ? "Red's Turn" : "Yellow's Turn";
        }
        teamLabel.style.color = gameState.currentTeam === TEAMS.RED ? '#e53935' : '#fdd835';

        // Trigger turn change pulse animation
        teamLabel.classList.remove('team-change-pulse');
        void teamLabel.offsetWidth; // force reflow to restart animation
        teamLabel.classList.add('team-change-pulse');

        const thrown = gameState.currentTeam === TEAMS.RED ? gameState.redThrown : gameState.yellowThrown;
        stonesLabel.textContent = `Stone ${Math.min(thrown + 1, 8)} of 8`;

        // v115b: Only show throw/sweep buttons based on current state
        if (gameState._myThrowInFlight) {
            // Thrower's stone is in flight — show sweep, hide throw
            document.getElementById('throw-btn').style.display = 'none';
            document.getElementById('sweep-toggle-btn').style.display = 'block';
        } else if (gameState._opponentThrowPending) {
            // Watching opponent's throw — hide both (opponent sweeps their own)
            document.getElementById('throw-btn').style.display = 'none';
            document.getElementById('sweep-toggle-btn').style.display = 'none';
        } else {
            // Default: aiming phase — show throw, hide sweep
            document.getElementById('throw-btn').style.display = 'block';
            document.getElementById('sweep-toggle-btn').style.display = 'none';
        }

        // Update scores and end number (v115: was missing — only local endEnd() updated these)
        document.getElementById('red-total').textContent = gameState.redScore;
        document.getElementById('yellow-total').textContent = gameState.yellowScore;
        document.getElementById('current-end').textContent = gameState.currentEnd;

        // Update total ends display
        document.getElementById('total-ends-display').textContent = '/ ' + gameState.totalEnds;

        // Hammer indicator
        const redHammer = document.getElementById('red-hammer');
        const yellowHammer = document.getElementById('yellow-hammer');
        if (gameState.hammer === TEAMS.RED) {
            redHammer.style.display = 'inline';
            redHammer.textContent = '\u{1F528}';
            yellowHammer.style.display = 'none';
        } else {
            yellowHammer.style.display = 'inline';
            yellowHammer.textContent = '\u{1F528}';
            redHammer.style.display = 'none';
        }
    }

    // v112: applyAuthoritativeState removed — server sends throw_result directly

    function scheduleNextTurn(delayMs) {
        if (gameState._nextTurnScheduled) {
            console.log('[SCHEDULE] nextTurn already scheduled — skipping duplicate');
            return;
        }
        gameState._nextTurnScheduled = true;
        setTimeout(() => {
            gameState._nextTurnScheduled = false;
            if (gameState.phase === 'waitingNextTurn') {
                nextTurn();
            } else {
                console.log('[SCHEDULE] nextTurn fired but phase changed to ' + gameState.phase + ' — skipping');
            }
        }, delayMs);
    }

    function nextTurn() {
        // Clear the scheduling guard
        gameState._nextTurnScheduled = false;

        // v112: In online mode, server handles turn switching — nextTurn is only for local/bot
        // (online mode uses throw_result from server to advance turns)

        // Toggle teams
        const prevTeam = gameState.currentTeam;
        gameState.currentTeam = (gameState.currentTeam === TEAMS.RED) ? TEAMS.YELLOW : TEAMS.RED;
        console.log('[NEXT-TURN] Switched ' + prevTeam + ' -> ' + gameState.currentTeam + ' myTeam=' + gameState.myTeam + ' isMyTurn=' + isMyTurn() + ' redThrown=' + gameState.redThrown + ' yellowThrown=' + gameState.yellowThrown);

        // Check if all 16 stones have been thrown
        if (gameState.redThrown >= 8 && gameState.yellowThrown >= 8) {
            gameState.phase = 'scoring';
            LocalGame.save();
            scheduleEndEnd();
            return;
        }

        // If current team has thrown all 8, switch
        if (gameState.currentTeam === TEAMS.RED && gameState.redThrown >= 8) {
            gameState.currentTeam = TEAMS.YELLOW;
        } else if (gameState.currentTeam === TEAMS.YELLOW && gameState.yellowThrown >= 8) {
            gameState.currentTeam = TEAMS.RED;
        }

        gameState.phase = 'aiming';
        gameState.deliveredStone = null;
        LocalGame.save();
        updateUI();

        document.getElementById('aim-slider').value = 0;
        document.getElementById('aim-value').textContent = '0.0°';

        if (isBotTurn()) {
            triggerBotTurn();
        } else {
            enableControlsForHuman();
            document.getElementById('throw-btn').disabled = false;
        }
    }

    // --------------------------------------------------------
    // RENDERING
    // --------------------------------------------------------

    // Ice texture colors
    const ICE_COLOR = '#e8eef5';
    const ICE_LIGHT = '#edf2f8';
    const LINE_COLOR = '#c0392b';
    const CENTER_LINE = '#444';

    function drawSheet() {
        // Background
        ctx.fillStyle = '#1a1a2e';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        // Ice surface
        const leftEdge = toCanvasX(-CurlingPhysics.SHEET.width / 2);
        const rightEdge = toCanvasX(CurlingPhysics.SHEET.width / 2);
        const topEdge = toCanvasY(VIEW.currentYMax);
        const bottomEdge = toCanvasY(VIEW.currentYMin);

        // Main ice with subtle gradient (cooler edges, warmer center)
        const iceGrad = ctx.createRadialGradient(
            toCanvasX(0), toCanvasY(P.farTeeLine), 0,
            toCanvasX(0), toCanvasY(P.farTeeLine), Math.max(rightEdge - leftEdge, bottomEdge - topEdge) * 0.7
        );
        iceGrad.addColorStop(0, '#eef3fa');  // slightly brighter center
        iceGrad.addColorStop(0.6, ICE_COLOR);
        iceGrad.addColorStop(1, '#dde3ec');  // cooler edges
        ctx.fillStyle = iceGrad;
        ctx.fillRect(leftEdge, topEdge, rightEdge - leftEdge, bottomEdge - topEdge);

        // Specular highlight — overhead arena light simulation
        const specGrad = ctx.createRadialGradient(
            toCanvasX(0), toCanvasY(P.farTeeLine), 0,
            toCanvasX(0), toCanvasY(P.farTeeLine), toCanvasLen(4)
        );
        specGrad.addColorStop(0, 'rgba(255, 255, 255, 0.06)');
        specGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
        ctx.fillStyle = specGrad;
        ctx.fillRect(leftEdge, topEdge, rightEdge - leftEdge, bottomEdge - topEdge);

        // Pebble texture (subtle dots)
        drawPebbleTexture(leftEdge, topEdge, rightEdge - leftEdge, bottomEdge - topEdge);

        // Side boards (dark strips along left and right edges)
        const boardWidth = toCanvasLen(0.15);
        const boardGradL = ctx.createLinearGradient(leftEdge - boardWidth, 0, leftEdge, 0);
        boardGradL.addColorStop(0, '#2a2a3e');
        boardGradL.addColorStop(0.7, '#3a3a50');
        boardGradL.addColorStop(1, '#555');
        ctx.fillStyle = boardGradL;
        ctx.fillRect(leftEdge - boardWidth, topEdge, boardWidth, bottomEdge - topEdge);

        const boardGradR = ctx.createLinearGradient(rightEdge, 0, rightEdge + boardWidth, 0);
        boardGradR.addColorStop(0, '#555');
        boardGradR.addColorStop(0.3, '#3a3a50');
        boardGradR.addColorStop(1, '#2a2a3e');
        ctx.fillStyle = boardGradR;
        ctx.fillRect(rightEdge, topEdge, boardWidth, bottomEdge - topEdge);

        // Board top edge highlights
        ctx.strokeStyle = '#777';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(leftEdge - boardWidth, topEdge);
        ctx.lineTo(leftEdge - boardWidth, bottomEdge);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(rightEdge + boardWidth, topEdge);
        ctx.lineTo(rightEdge + boardWidth, bottomEdge);
        ctx.stroke();

        // Sheet boundary
        ctx.strokeStyle = '#bbb';
        ctx.lineWidth = 2;
        ctx.strokeRect(leftEdge, topEdge, rightEdge - leftEdge, bottomEdge - topEdge);

        // Center line
        ctx.strokeStyle = CENTER_LINE;
        ctx.lineWidth = 1;
        ctx.setLineDash([8, 4]);
        ctx.beginPath();
        ctx.moveTo(toCanvasX(0), topEdge);
        ctx.lineTo(toCanvasX(0), bottomEdge);
        ctx.stroke();
        ctx.setLineDash([]);

        // Draw house
        drawHouse();

        // Hog lines
        drawLine(P.farHogLine, '#c0392b', 3, 'Hog Line');
        drawLine(P.nearHogLine, '#c0392b', 3);

        // Tee line
        drawLine(P.farTeeLine, '#c0392b', 2);

        // Back line
        drawLine(P.farBackLine, '#c0392b', 2);

        // Hack
        drawHack();
    }

    // Pre-generate pebble texture as offscreen canvas
    let pebblePattern = null;
    function getPebblePattern() {
        if (pebblePattern) return pebblePattern;
        const patSize = 128;
        const offscreen = document.createElement('canvas');
        offscreen.width = patSize;
        offscreen.height = patSize;
        const octx = offscreen.getContext('2d');
        octx.fillStyle = 'rgba(180, 195, 215, 0.12)';
        for (let i = 0; i < 400; i++) {
            const px = (i * 37 + i * i * 13) % patSize;
            const py = (i * 53 + i * i * 7) % patSize;
            octx.beginPath();
            octx.arc(px, py, 0.8, 0, Math.PI * 2);
            octx.fill();
        }
        pebblePattern = ctx.createPattern(offscreen, 'repeat');
        return pebblePattern;
    }

    function drawPebbleTexture(x, y, w, h) {
        const pat = getPebblePattern();
        if (!pat) return;
        ctx.save();
        ctx.fillStyle = pat;
        ctx.fillRect(x, y, w, h);
        ctx.restore();
    }

    // --------------------------------------------------------
    // ICE LOGO (Olympic Rings)
    // Drawn between the far hog line and the house
    // --------------------------------------------------------
    function drawIceLogos() {
        ctx.save();
        ctx.globalAlpha = 0.45; // painted-on-ice look

        // Place the rings centered between the far hog line and the front of the house
        const logoTopY = P.farHogLine + 0.3;
        const logoBottomY = P.farTeeLine - HOUSE.twelveFoot - 0.3;
        const logoMidY = (logoTopY + logoBottomY) / 2;
        const logoHeight = logoBottomY - logoTopY;

        // Ring dimensions — constrain to fit within the ice sheet width
        const sheetWidthPx = toCanvasLen(CurlingPhysics.SHEET.width * 0.80);
        const totalH = toCanvasLen(logoHeight);
        // Olympic rings total width ≈ 6.44 * ringRadius (with gaps)
        // Solve: 6.44 * r = sheetWidthPx → r = sheetWidthPx / 6.44
        const radiusFromWidth = sheetWidthPx / 6.44;
        // Also limit by available height (rings span ~2.9 * radius vertically)
        const radiusFromHeight = totalH / 2.9;
        const ringRadius = Math.min(radiusFromWidth, radiusFromHeight);
        const strokeW = ringRadius * 0.18;
        const gap = ringRadius * 0.22; // horizontal gap between ring centers in same row

        const centerX = toCanvasX(0);
        const centerY = toCanvasY(logoMidY);

        // Top row y, bottom row y
        const topY = centerY - ringRadius * 0.45;
        const botY = centerY + ringRadius * 0.45;

        // Horizontal spacing: rings overlap slightly
        const dx = ringRadius * 2 + gap;

        // Ring centers: top row (blue, black, red), bottom row (yellow, green)
        const rings = [
            { x: centerX - dx, y: topY, color: '#0081C8' },  // blue
            { x: centerX, y: topY, color: '#222222' },  // black (slightly lighter for ice visibility)
            { x: centerX + dx, y: topY, color: '#EE334E' },  // red
            { x: centerX - dx / 2, y: botY, color: '#FCB131' },  // yellow
            { x: centerX + dx / 2, y: botY, color: '#00A651' },  // green
        ];

        ctx.lineWidth = strokeW;
        ctx.lineCap = 'round';

        // Draw all rings as simple overlapping circles (no interlocking needed at this scale)
        // Draw bottom row first, then top row on top
        // Bottom row
        for (let i = 3; i <= 4; i++) {
            ctx.beginPath();
            ctx.arc(rings[i].x, rings[i].y, ringRadius, 0, Math.PI * 2);
            ctx.strokeStyle = rings[i].color;
            ctx.stroke();
        }
        // Top row
        for (let i = 0; i <= 2; i++) {
            ctx.beginPath();
            ctx.arc(rings[i].x, rings[i].y, ringRadius, 0, Math.PI * 2);
            ctx.strokeStyle = rings[i].color;
            ctx.stroke();
        }

        // Draw interlocking weave: bottom rings pass IN FRONT of top rings on the right side
        // For each bottom-top pair, redraw a small arc of the bottom ring over the top ring
        const pairs = [
            { bot: 3, top: 0 }, // yellow over blue (right intersection)
            { bot: 3, top: 1 }, // yellow over black (left intersection)
            { bot: 4, top: 1 }, // green over black (right intersection)
            { bot: 4, top: 2 }, // green over red (left intersection)
        ];

        for (let p = 0; p < pairs.length; p++) {
            const b = rings[pairs[p].bot];
            const t = rings[pairs[p].top];
            // Find the angle from bottom ring center to top ring center
            const angle = Math.atan2(t.y - b.y, t.x - b.x);
            // The "in front" arc is on the side closer to the top ring
            // We draw a small arc segment of the bottom ring that overlaps
            const arcSpan = 0.45; // radians of arc to redraw
            // For even index pairs (right side), bottom goes in front
            // For odd index pairs (left side), top goes in front
            if (p % 2 === 0) {
                // Bottom ring in front on right side of intersection
                ctx.beginPath();
                ctx.arc(b.x, b.y, ringRadius, angle - arcSpan, angle + arcSpan);
                ctx.strokeStyle = b.color;
                ctx.stroke();
            } else {
                // Top ring in front on left side of intersection
                const angle2 = Math.atan2(b.y - t.y, b.x - t.x);
                ctx.beginPath();
                ctx.arc(t.x, t.y, ringRadius, angle2 - arcSpan, angle2 + arcSpan);
                ctx.strokeStyle = t.color;
                ctx.stroke();
            }
        }

        ctx.globalAlpha = 1.0;
        ctx.restore();
    }


    function drawHouse() {
        const cx = toCanvasX(0);
        const cy = toCanvasY(P.farTeeLine);

        // Spotlight glow behind the house (arena overhead lights)
        const spotGrad = ctx.createRadialGradient(cx, cy, 0, cx, cy, toCanvasLen(HOUSE.twelveFoot * 1.5));
        spotGrad.addColorStop(0, 'rgba(255, 255, 255, 0.05)');
        spotGrad.addColorStop(0.6, 'rgba(255, 255, 255, 0.025)');
        spotGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
        ctx.fillStyle = spotGrad;
        ctx.beginPath();
        ctx.arc(cx, cy, toCanvasLen(HOUSE.twelveFoot * 1.5), 0, Math.PI * 2);
        ctx.fill();

        // Draw from outermost to innermost (painter's algorithm)
        // 12-foot ring - BLUE
        ctx.fillStyle = '#2a6cb6';
        ctx.beginPath();
        ctx.arc(cx, cy, toCanvasLen(HOUSE.twelveFoot), 0, Math.PI * 2);
        ctx.fill();

        // 8-foot ring - WHITE
        ctx.fillStyle = '#eef1f5';
        ctx.beginPath();
        ctx.arc(cx, cy, toCanvasLen(HOUSE.eightFoot), 0, Math.PI * 2);
        ctx.fill();

        // 4-foot ring - RED
        ctx.fillStyle = '#cc3333';
        ctx.beginPath();
        ctx.arc(cx, cy, toCanvasLen(HOUSE.fourFoot), 0, Math.PI * 2);
        ctx.fill();

        // Button area - WHITE
        ctx.fillStyle = '#eef1f5';
        ctx.beginPath();
        ctx.arc(cx, cy, toCanvasLen(HOUSE.button * 2.5), 0, Math.PI * 2);
        ctx.fill();

        // Ring outlines
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 1.5;
        for (const r of [HOUSE.twelveFoot, HOUSE.eightFoot, HOUSE.fourFoot]) {
            ctx.beginPath();
            ctx.arc(cx, cy, toCanvasLen(r), 0, Math.PI * 2);
            ctx.stroke();
        }

        // Tee line through house
        const halfW = CurlingPhysics.SHEET.width / 2;
        ctx.strokeStyle = LINE_COLOR;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(toCanvasX(-halfW), cy);
        ctx.lineTo(toCanvasX(halfW), cy);
        ctx.stroke();

        // Center line through house
        ctx.strokeStyle = LINE_COLOR;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(cx, toCanvasY(P.farTeeLine - HOUSE.twelveFoot - 0.5));
        ctx.lineTo(cx, toCanvasY(P.farTeeLine + HOUSE.twelveFoot + 0.5));
        ctx.stroke();
    }

    function drawLine(yPos, color, width, label) {
        const halfW = CurlingPhysics.SHEET.width / 2;
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.beginPath();
        ctx.moveTo(toCanvasX(-halfW), toCanvasY(yPos));
        ctx.lineTo(toCanvasX(halfW), toCanvasY(yPos));
        ctx.stroke();

        if (label) {
            ctx.fillStyle = 'rgba(0,0,0,0.5)';
            ctx.font = '11px sans-serif';
            ctx.fillText(label, toCanvasX(halfW) + 5, toCanvasY(yPos) + 4);
        }
    }

    function drawHack() {
        const hackY = toCanvasY(P.hack);
        const cx = toCanvasX(0);
        const hackW = toCanvasLen(0.15);
        const hackH = toCanvasLen(0.3);

        // v130: soft drop shadow so the hacks sit on the ice instead of floating
        const sh = Math.max(1, toCanvasLen(0.02));
        ctx.fillStyle = 'rgba(10, 20, 35, 0.22)';
        ctx.fillRect(cx - toCanvasLen(0.12) - hackW + sh, hackY - hackH / 2 + sh, hackW, hackH);
        ctx.fillRect(cx + toCanvasLen(0.12) + sh, hackY - hackH / 2 + sh, hackW, hackH);

        ctx.fillStyle = '#333';
        // Left hack
        ctx.fillRect(cx - toCanvasLen(0.12) - hackW, hackY - hackH / 2, hackW, hackH);
        // Right hack
        ctx.fillRect(cx + toCanvasLen(0.12), hackY - hackH / 2, hackW, hackH);
    }

    // --------------------------------------------------------
    // v130: STONE SHADOWS
    // Light comes from the upper-left of the screen, so every shadow falls
    // down-right in SCREEN space — it no longer spins around with the stone.
    // Two layers: a soft ambient drop shadow (pre-rendered sprite, cheap on
    // phones) and a tight contact shadow where granite meets the ice.
    // Moving stones cast a slightly longer, softer shadow.
    // --------------------------------------------------------
    const _shadowSprites = new Map();
    function getShadowSprite(r) {
        const key = Math.max(2, Math.round(r * 2)); // half-pixel buckets
        let spr = _shadowSprites.get(key);
        if (spr) return spr;
        const R = key / 2;
        const blur = R * 0.5;
        const size = Math.ceil((R + blur) * 2 + 4);
        const c = document.createElement('canvas');
        c.width = size;
        c.height = size;
        const g = c.getContext('2d');
        const mid = size / 2;
        const grad = g.createRadialGradient(mid, mid, R * 0.5, mid, mid, R + blur);
        grad.addColorStop(0, 'rgba(12, 22, 40, 0.42)');
        grad.addColorStop(0.5, 'rgba(12, 22, 40, 0.26)');
        grad.addColorStop(0.8, 'rgba(12, 22, 40, 0.09)');
        grad.addColorStop(1, 'rgba(12, 22, 40, 0)');
        g.fillStyle = grad;
        g.beginPath();
        g.arc(mid, mid, R + blur, 0, Math.PI * 2);
        g.fill();
        spr = { canvas: c, half: size / 2 };
        if (_shadowSprites.size > 48) _shadowSprites.clear(); // resize churn guard
        _shadowSprites.set(key, spr);
        return spr;
    }

    // Draw at the stone's centre in screen space (call BEFORE rotating).
    function drawStoneShadow(r, speed) {
        const lift = Math.min(1, (speed || 0) / 2.5); // 0 = resting, 1 = fast
        const off = r * (0.14 + 0.12 * lift);
        const spr = getShadowSprite(r * (1 + 0.08 * lift));
        const prevAlpha = ctx.globalAlpha;
        ctx.globalAlpha = prevAlpha * (1 - 0.3 * lift);
        ctx.drawImage(spr.canvas, off - spr.half, off * 1.2 - spr.half);
        ctx.globalAlpha = prevAlpha;

        // Contact shadow — fades as the stone gets moving (less "planted")
        const contact = 0.26 * (1 - 0.5 * lift);
        const cg = ctx.createRadialGradient(r * 0.06, r * 0.08, r * 0.8, r * 0.06, r * 0.08, r * 1.09);
        cg.addColorStop(0, 'rgba(0, 0, 0, 0)');
        cg.addColorStop(0.55, 'rgba(0, 0, 0, ' + contact.toFixed(3) + ')');
        cg.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = cg;
        ctx.beginPath();
        ctx.arc(r * 0.06, r * 0.08, r * 1.09, 0, Math.PI * 2);
        ctx.fill();
    }

    function drawStone(stone) {
        // Support fade-out: draw while fading, skip when fully gone
        if (!stone.active && !(stone.fadeOut > 0)) return;

        const cx = toCanvasX(stone.x);
        const cy = toCanvasY(stone.y);
        const r = toCanvasLen(STONE_R);

        // Don't draw if off screen
        if (cy < -r * 2 || cy > canvas.height + r * 2) return;
        if (cx < -r * 2 || cx > canvas.width + r * 2) return;

        ctx.save();

        // Fade-out effect
        if (stone.fadeOut > 0) {
            ctx.globalAlpha = stone.fadeOut;
        }

        // Settle micro-bounce
        let settleScale = 1.0;
        if (stone.settleTime > 0) {
            // Bounce from 1.06 down to 1.0 over 150ms
            const t = stone.settleTime / 150;
            settleScale = 1.0 + 0.06 * t * Math.cos(t * Math.PI);
        }

        ctx.translate(cx, cy);
        if (settleScale !== 1.0) ctx.scale(settleScale, settleScale);

        // v130: shadow in screen space (before rotation) so it doesn't orbit
        const stoneSpeed = stone.moving ? (Math.hypot(stone.vx || 0, stone.vy || 0) || 1.2) : 0;
        drawStoneShadow(r, stoneSpeed);

        ctx.rotate(stone.angle);

        // Stone body
        const bodyColor = stone.team === TEAMS.RED ? '#e53935' : '#fdd835';
        const bodyDark = stone.team === TEAMS.RED ? '#b71c1c' : '#f9a825';
        const bodyLight = stone.team === TEAMS.RED ? '#ef5350' : '#ffee58';

        // Gradient for 3D effect
        const grad = ctx.createRadialGradient(-r * 0.2, -r * 0.2, r * 0.1, 0, 0, r);
        grad.addColorStop(0, bodyLight);
        grad.addColorStop(0.6, bodyColor);
        grad.addColorStop(1, bodyDark);

        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fill();

        // Running band (darker ring)
        ctx.strokeStyle = bodyDark;
        ctx.lineWidth = Math.max(1, toCanvasLen(0.008));
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.85, 0, Math.PI * 2);
        ctx.stroke();

        // Handle - curved goose-neck shape so rotation is clearly visible
        const handleLen = r * 0.75;
        const handleW = Math.max(2, r * 0.16);

        // v130: handle casts a small shadow onto the stone top (screen-space offset)
        {
            const hs = Math.max(1, r * 0.07);
            const a = -stone.angle;
            const lx = hs * Math.cos(a) - hs * 1.2 * Math.sin(a);
            const ly = hs * Math.sin(a) + hs * 1.2 * Math.cos(a);
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.28)';
            ctx.lineWidth = handleW;
            ctx.lineCap = 'round';
            ctx.beginPath();
            ctx.moveTo(-handleLen * 0.5 + lx, ly);
            ctx.lineTo(handleLen * 0.5 + lx, ly);
            ctx.stroke();
        }

        // Handle bar
        ctx.strokeStyle = '#555';
        ctx.lineWidth = handleW;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(-handleLen * 0.5, 0);
        ctx.lineTo(handleLen * 0.5, 0);
        ctx.stroke();

        // Handle highlight
        ctx.strokeStyle = '#888';
        ctx.lineWidth = handleW * 0.4;
        ctx.beginPath();
        ctx.moveTo(-handleLen * 0.4, 0);
        ctx.lineTo(handleLen * 0.4, 0);
        ctx.stroke();

        // Grip dot on one side to show rotation clearly
        ctx.fillStyle = '#333';
        ctx.beginPath();
        ctx.arc(handleLen * 0.4, 0, handleW * 0.5, 0, Math.PI * 2);
        ctx.fill();

        // Direction indicator line (like the stripe on a curling stone handle)
        ctx.strokeStyle = 'rgba(255,255,255,0.4)';
        ctx.lineWidth = Math.max(1, r * 0.04);
        ctx.beginPath();
        ctx.moveTo(0, -r * 0.3);
        ctx.lineTo(0, -r * 0.6);
        ctx.stroke();

        // Stone edge highlight
        ctx.strokeStyle = 'rgba(255,255,255,0.25)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(0, 0, r - 1, 0, Math.PI * 2);
        ctx.stroke();

        ctx.restore();

        // Spin indicator (small arrow when moving)
        // v130: omega > 0 = clockwise on screen (in-turn), < 0 = counter-clockwise.
        // The out-turn arrow is a true mirror image of the in-turn one, and the
        // head is built from the arc's direction of travel (the old fixed-offset
        // head made the out-turn arrow point clockwise too).
        if (stone.moving && Math.abs(stone.omega) > 0.1) {
            const dir = stone.omega > 0 ? 1 : -1;
            const arrowR = r + 5;
            const mid = dir > 0 ? Math.PI * 0.25 : Math.PI * 0.75; // lower-right / lower-left
            const startAngle = mid - dir * 0.8;
            const endAngle = mid + dir * 0.8;
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.8)'; // dark: white was hard to see on the ice
            ctx.lineWidth = 2;
            ctx.lineCap = 'round';
            ctx.beginPath();
            ctx.arc(cx, cy, arrowR, startAngle, endAngle, dir < 0);
            ctx.stroke();

            // Arrow head at the end of the arc, pointing along the travel direction
            const ax = cx + arrowR * Math.cos(endAngle);
            const ay = cy + arrowR * Math.sin(endAngle);
            const tx = -Math.sin(endAngle) * dir;
            const ty = Math.cos(endAngle) * dir;
            const back = Math.atan2(-ty, -tx);
            const head = 6;
            ctx.beginPath();
            ctx.moveTo(ax + head * Math.cos(back - 0.5), ay + head * Math.sin(back - 0.5));
            ctx.lineTo(ax, ay);
            ctx.lineTo(ax + head * Math.cos(back + 0.5), ay + head * Math.sin(back + 0.5));
            ctx.stroke();
        }
    }

    function drawTrail() {
        if (stoneTrail.length < 2) return;
        if (!gameState.deliveredStone) return;

        ctx.strokeStyle = gameState.deliveredStone.team === TEAMS.RED
            ? 'rgba(229, 57, 53, 0.3)'
            : 'rgba(253, 216, 53, 0.3)';
        ctx.lineWidth = 2;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(toCanvasX(stoneTrail[0].x), toCanvasY(stoneTrail[0].y));
        for (let i = 1; i < stoneTrail.length; i++) {
            ctx.lineTo(toCanvasX(stoneTrail[i].x), toCanvasY(stoneTrail[i].y));
        }
        ctx.stroke();
        ctx.setLineDash([]);
    }



    function drawSweepEffect() {
        if (!gameState.isSweeping || !gameState.deliveredStone || !gameState.deliveredStone.moving) return;

        const stone = gameState.deliveredStone;
        const cx = toCanvasX(stone.x);
        const cy = toCanvasY(stone.y);
        const r = toCanvasLen(STONE_R);

        // Draw sweep marks in front of stone
        const speed = Math.sqrt(stone.vx ** 2 + stone.vy ** 2);
        if (speed < 0.01) return;

        const dirX = stone.vx / speed;
        const dirY = stone.vy / speed;

        ctx.strokeStyle = 'rgba(100, 180, 255, 0.4)';
        ctx.lineWidth = 2;

        for (let i = 0; i < 5; i++) {
            const dist = r + 5 + i * 8;
            const frontX = cx + dirX * dist * (scale > 10 ? 1 : scale / 10);
            const frontY = cy - dirY * dist * (scale > 10 ? 1 : scale / 10);

            ctx.beginPath();
            ctx.moveTo(frontX - 8, frontY - 4);
            ctx.lineTo(frontX + 8, frontY + 4);
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(frontX + 8, frontY - 4);
            ctx.lineTo(frontX - 8, frontY + 4);
            ctx.stroke();
        }
    }

    // Cache for trajectory preview (easy mode only)
    let _trajCache = { aim: null, weight: null, spin: null, amount: null, points: null };

    function drawAimLine() {
        if (gameState.phase !== 'aiming') return;

        // v135: the line swings while the player times the release
        const aimDeg = parseFloat(document.getElementById('aim-slider').value) + LineBar.offset();
        const timing = LineBar.state();
        const aimRad = aimDeg * Math.PI / 180;
        const startX = 0;
        const startY = P.hack + 1.0;

        const isEasyBot = gameState.botMode && CurlingBot.getDifficulty() === 'easy';

        {
            // Straight dashed aim line (every mode; Easy adds the trajectory)
            const lineLen = 45;
            const endX = startX + lineLen * Math.sin(aimRad);
            const endY = startY + lineLen * Math.cos(aimRad);

            ctx.strokeStyle = timing === 'good' ? '#2e7d32' : timing === 'off' ? '#d84315' : 'rgba(0, 0, 0, 0.55)';
            ctx.lineWidth = timing ? 2.5 : 1.5;
            ctx.setLineDash([8, 6]);
            ctx.beginPath();
            ctx.moveTo(toCanvasX(startX), toCanvasY(startY));
            ctx.lineTo(toCanvasX(endX), toCanvasY(endY));
            ctx.stroke();
            ctx.setLineDash([]);

            // Easy mode: also show curved trajectory preview
            if (isEasyBot) {
                const weightPct = parseFloat(document.getElementById('weight-slider').value);
                const spinDir = document.getElementById('spin-cw').classList.contains('active') ? 1 : -1;
                const spinAmount = parseFloat(document.getElementById('spin-amount-slider').value);

                if (_trajCache.aim !== aimDeg || _trajCache.weight !== weightPct ||
                    _trajCache.spin !== spinDir || _trajCache.amount !== spinAmount) {
                    _trajCache.aim = aimDeg;
                    _trajCache.weight = weightPct;
                    _trajCache.spin = spinDir;
                    _trajCache.amount = spinAmount;
                    _trajCache.points = CurlingPhysics.simulateTrajectory(aimDeg, weightPct, spinDir, spinAmount);
                }

                const pts = _trajCache.points;
                if (pts && pts.length > 1) {
                    ctx.strokeStyle = 'rgba(100, 100, 255, 0.45)';
                    ctx.lineWidth = 2;
                    ctx.setLineDash([6, 4]);
                    ctx.beginPath();
                    ctx.moveTo(toCanvasX(pts[0].x), toCanvasY(pts[0].y));
                    for (let i = 1; i < pts.length; i++) {
                        ctx.lineTo(toCanvasX(pts[i].x), toCanvasY(pts[i].y));
                    }
                    ctx.stroke();
                    ctx.setLineDash([]);
                }
            }
        }

        // Always draw the stone at delivery position (preview)
        const previewStone = {
            team: gameState.currentTeam,
            x: startX,
            y: startY,
            angle: 0,
            active: true,
            moving: false,
            omega: 0,
        };
        drawStone(previewStone);
    }

    function drawScoreOverlay() {
        // Show which stones are scoring near the house
        if (gameState.phase === 'scoring' || gameState.phase === 'aiming' || gameState.phase === 'waitingNextTurn') {
            const teeX = 0;
            const teeY = P.farTeeLine;
            const activeStones = gameState.stones.filter(s => s.active);

            // Sort by distance
            const scored = activeStones.map(s => ({
                stone: s,
                dist: Math.sqrt((s.x - teeX) ** 2 + (s.y - teeY) ** 2),
            })).sort((a, b) => a.dist - b.dist);

            const inHouse = scored.filter(s => s.dist <= HOUSE.twelveFoot + STONE_R);

            if (inHouse.length > 0) {
                const closestTeam = inHouse[0].stone.team;
                const otherTeamClosest = inHouse.find(s => s.stone.team !== closestTeam);
                const otherDist = otherTeamClosest ? otherTeamClosest.dist : Infinity;

                // Highlight scoring stones
                for (const s of inHouse) {
                    if (s.stone.team === closestTeam && s.dist < otherDist) {
                        const cx = toCanvasX(s.stone.x);
                        const cy = toCanvasY(s.stone.y);
                        const r = toCanvasLen(STONE_R) + 4;

                        ctx.strokeStyle = s.stone.team === TEAMS.RED
                            ? 'rgba(229, 57, 53, 0.7)'
                            : 'rgba(253, 216, 53, 0.7)';
                        ctx.lineWidth = 3;
                        ctx.setLineDash([4, 3]);
                        ctx.beginPath();
                        ctx.arc(cx, cy, r, 0, Math.PI * 2);
                        ctx.stroke();
                        ctx.setLineDash([]);
                    }
                }

                // Score indicator text
                const pts = inHouse.filter(s => s.stone.team === closestTeam && s.dist < otherDist).length;
                if (pts > 0 && !gameState.deliveredStone?.moving) {
                    const teamName = closestTeam === TEAMS.RED ? 'Red' : 'Yellow';
                    ctx.fillStyle = 'rgba(0,0,0,0.6)';
                    ctx.fillRect(10, 10, 160, 30);
                    ctx.fillStyle = closestTeam === TEAMS.RED ? '#e53935' : '#fdd835';
                    ctx.font = 'bold 16px sans-serif';
                    ctx.fillText(`${teamName} scoring ${pts}`, 18, 30);
                }
            }
        }
    }

    // --------------------------------------------------------
    // CAMERA
    // --------------------------------------------------------
    // House zoom view: tight view centered on the house
    const HOUSE_ZOOM = {
        yMin: 35.5,  // just inside the 12-foot ring bottom
        yMax: 41.5,  // past the back line
    };

    function updateCamera() {
        if (gameState.deliveredStone && gameState.deliveredStone.moving) {
            // Auto-exit zoom when delivering
            gameState.houseZoom = false;
            document.getElementById('zoom-btn').classList.remove('zoomed');

            const stoneY = gameState.deliveredStone.y;
            // Smoothly follow the stone
            const viewSpan = 13.5;
            VIEW.targetYMin = stoneY - viewSpan * 0.3;
            VIEW.targetYMax = stoneY + viewSpan * 0.7;

            // Clamp to not go below hack or above end
            VIEW.targetYMin = Math.max(-1, VIEW.targetYMin);
            VIEW.targetYMax = Math.min(42, VIEW.targetYMax);
        } else if (gameState.houseZoom) {
            // Zoomed house view
            VIEW.targetYMin = HOUSE_ZOOM.yMin;
            VIEW.targetYMax = HOUSE_ZOOM.yMax;
        } else {
            // Default: show the house area
            VIEW.targetYMin = 28;
            VIEW.targetYMax = 41.5;
        }

        // Smooth interpolation � faster for zoom transitions
        const lerp = gameState.houseZoom ? 0.10 : 0.06;
        VIEW.currentYMin += (VIEW.targetYMin - VIEW.currentYMin) * lerp;
        VIEW.currentYMax += (VIEW.targetYMax - VIEW.currentYMax) * lerp;

        updateScale();
    }

    // --------------------------------------------------------
    // MAIN LOOP
    // --------------------------------------------------------
    const PHYSICS_DT = 1 / 240; // 240 Hz physics (high precision for fast stones)

    let lastTime = 0;
    let physicsAccumulator = 0;

    // Fast-forward physics to settle all moving stones (used after tab becomes visible)
    function fastForwardPhysics() {
        const MAX_ITERATIONS = 5000; // safety limit
        let iterations = 0;
        while (iterations < MAX_ITERATIONS) {
            let anyMoving = false;
            for (const stone of gameState.stones) {
                if (stone.active && stone.moving) {
                    anyMoving = true;
                    break;
                }
            }
            if (!anyMoving) break;

            // v105: Fixed — was calling non-existent CurlingPhysics.stepAll()
            const sweep = gameState.isSweeping ? gameState.sweepLevel : 'none';
            CurlingPhysics.simulate(gameState.stones, PHYSICS_DT, sweep);
            checkOutOfBounds();
            iterations++;
        }
    }

    // --------------------------------------------------------
    // WEB WORKER PHYSICS (v105)
    // Runs curling physics in a background thread so stones
    // keep moving even when the browser tab is hidden.
    // Only used for human online throws. Bot mode, replay,
    // and trajectory preview stay on the main thread.
    // --------------------------------------------------------
    let physicsWorker = null;

    function initPhysicsWorker() {
        if (physicsWorker) return;
        try {
            physicsWorker = new Worker('physics-worker.js');
            physicsWorker.onmessage = onPhysicsWorkerMessage;
            physicsWorker.onerror = (err) => {
                console.warn('[WORKER] Failed to load — falling back to main thread physics', err);
                physicsWorker = null;
                gameState._workerActive = false;
            };
        } catch (e) {
            console.warn('[WORKER] Not supported — falling back to main thread physics', e);
            physicsWorker = null;
        }
    }

    function onPhysicsWorkerMessage(e) {
        const msg = e.data;
        if (msg.type === 'positions') {
            applyWorkerPositions(msg);
        } else if (msg.type === 'settled') {
            applyWorkerSettled(msg);
        }
    }

    // Update stone positions from Worker for rendering (called ~60fps when visible)
    function applyWorkerPositions(msg) {
        if (!gameState._workerActive) return;
        for (let i = 0; i < msg.stones.length && i < gameState.stones.length; i++) {
            const src = msg.stones[i];
            const dst = gameState.stones[i];
            dst.x = src.x;
            dst.y = src.y;
            dst.vx = src.vx;
            dst.vy = src.vy;
            dst.angle = src.angle;
            dst.active = src.active;
            dst.moving = src.moving;
            dst.hasHitStone = src.hasHitStone;
            if (src.settleTime) dst.settleTime = src.settleTime;
            if (src.fadeOut !== undefined) dst.fadeOut = src.fadeOut;
        }
        gameState._simStepCount = msg.simStepCount;
    }

    // Worker reports all stones settled — advance the turn.
    // CRITICAL: This handler fires even when the tab is hidden,
    // because Worker postMessage callbacks are NOT throttled.
    function applyWorkerSettled(msg) {
        if (!gameState._workerActive) return;
        gameState._workerActive = false;
        console.log('[WORKER] Stones settled — simSteps=' + msg.simStepCount);

        // Apply final stone positions
        for (let i = 0; i < msg.stones.length && i < gameState.stones.length; i++) {
            const src = msg.stones[i];
            const dst = gameState.stones[i];
            dst.x = src.x;
            dst.y = src.y;
            dst.vx = 0;
            dst.vy = 0;
            dst.active = src.active;
            dst.moving = false;
            dst.hasHitStone = src.hasHitStone;
            if (src.fadeOut !== undefined) dst.fadeOut = src.fadeOut;
        }
        gameState._simStepCount = msg.simStepCount;

        // Check FGZ violation with final settled state
        checkFGZViolation();

        // Advance turn — sends throw_settled to server immediately
        gameState.phase = 'waitingNextTurn';
        gameState.isSweeping = false;
        document.getElementById('sweep-toggle-btn').style.display = 'none';
        VIEW.followStone = false;

        // Hide welcome-back popup if it's showing (throw finished in background)
        const popup = document.getElementById('welcome-back-overlay');
        if (popup && popup.style.display !== 'none') {
            popup.style.display = 'none';
        }

        nextTurn(); // toggles team + sends throw_settled
    }

    function stopPhysicsWorker() {
        if (physicsWorker && gameState._workerActive) {
            physicsWorker.postMessage({ type: 'stop' });
        }
        gameState._workerActive = false;
    }

    // --------------------------------------------------------
    // REPLAY LAST SHOT
    // --------------------------------------------------------
    // v136: Replay and Nominate stay up for the whole online game, for either
    // player's last shot. They only pause while a stone is moving.
    function refreshShotTools() {
        const replaying = gameState.isReplaying;
        const hasShot = gameState.onlineMode && !!gameState.lastOpponentShot && !!gameState.lastOpponentShotStones;
        const busy = gameState.phase !== 'aiming' && gameState.phase !== 'gameover';
        const replayBtn = document.getElementById('replay-btn');
        const submitBtn = document.getElementById('submit-shot-btn');
        const done = gameState._nomination === 'done';
        replayBtn.style.display = hasShot && !replaying ? '' : 'none';
        replayBtn.disabled = busy;
        submitBtn.style.display = hasShot && !replaying ? '' : 'none';
        submitBtn.disabled = busy || !!gameState._nomination;
        submitBtn.classList.toggle('submitted', done);
        submitBtn.querySelector('span').textContent = done ? 'Nominated' : 'Nominate';
        document.getElementById('skip-replay-btn').style.display = replaying ? '' : 'none';
        document.getElementById('gameover-tools').style.display = hasShot ? '' : 'none';
        const overBtn = document.getElementById('gameover-nominate');
        overBtn.disabled = !!gameState._nomination;
        overBtn.textContent = done ? '\u2705 Nominated' : '\u2B50 Nominate last shot';
    }

    function nominateLastShot() {
        if (gameState._nomination || !gameState.lastOpponentShot) return;
        gameState._nomination = 'sending';
        CurlingNetwork.sendSubmitShot();
        refreshShotTools();
        // No answer (connection dropped)? Let them try again
        const gs = gameState;
        setTimeout(() => {
            if (gs._nomination === 'sending') { gs._nomination = ''; refreshShotTools(); }
        }, 6000);
    }

    function skipReplay() {
        if (!gameState.isReplaying || !gameState._replayRestore) return;
        console.log('[REPLAY] Skipping replay');
        gameState._replayRestore();
    }

    // v112a: replayLastShot accepts optional speed and team override
    // speed: simSpeed value (3.0 = normal 1x, 9.0 = 3x fast)
    // throwerTeam: which team threw (defaults to opponent)
    function replayLastShot(speed, throwerTeam) {
        if (!gameState.lastOpponentShot || !gameState.lastOpponentShotStones || gameState.isReplaying) return;
        if (gameState.phase !== 'aiming' && gameState.phase !== 'gameover') return; // a stone is moving

        const shot = gameState.lastOpponentShot;
        const savedStones = gameState.lastOpponentShotStones;

        // Save current real stone positions and game phase
        const realStones = gameState.stones;
        const realPhase = gameState.phase;
        const realDeliveredStone = gameState.deliveredStone;
        const realSimSpeed = gameState.simSpeed;

        // Restore the board to the snapshot before the shot
        gameState.stones = savedStones.map(s => ({
            ...s, vx: 0, vy: 0, omega: 0, angle: 0, moving: false,
        }));

        // Deliver the shot on the snapshot board
        gameState.isReplaying = true;
        gameState.simSpeed = speed || 9.0; // default 3x for opponent replays
        refreshShotTools();

        // Determine the team that threw
        const replayTeam = throwerTeam || gameState._lastShotThrower || (gameState.myTeam === 'red' ? 'yellow' : 'red');
        const prevTeam = gameState.currentTeam;
        gameState.currentTeam = replayTeam;

        // Create the stone with correct physics
        const stoneSpeed = CurlingPhysics.weightToSpeed(shot.weight);
        const aimRad = shot.aim * Math.PI / 180;
        const startX = 0;
        const startY = P.hack + 1.0;
        const vx = stoneSpeed * Math.sin(aimRad);
        const vy = stoneSpeed * Math.cos(aimRad);
        const omega = CurlingPhysics.rotationsToAngularVelocity(shot.spinAmount, stoneSpeed) * shot.spinDir;

        const stone = createStone(replayTeam, startX, startY, vx, vy, omega);
        stone.moving = true;
        gameState.stones.push(stone);
        gameState.deliveredStone = stone;
        stoneTrail = [{ x: startX, y: startY }];
        gameState.phase = 'delivering';
        VIEW.followStone = true;

        SplitWatch.start(shot.weight);

        // Apply sweep during replay for accurate physics.
        // v112: Online throws use a fixed sweep level (no timeline). Local uses timeline.
        gameState._simStepCount = 0;  // reset step counter for replay
        if (shot.sweepTimeline && shot.sweepTimeline.length > 0) {
            // Local/bot mode: real-time sweep timeline
            gameState.isSweeping = false;
            gameState._replaySweepTimeline = shot.sweepTimeline;
            document.getElementById('sweep-toggle-btn').style.display = 'block';
            document.getElementById('sweep-toggle-btn').textContent = 'SWEEP';
        } else if (shot.sweepLevel && shot.sweepLevel !== 'none') {
            // v112 online mode: constant sweep level for entire throw
            gameState.isSweeping = true;
            gameState.sweepLevel = shot.sweepLevel;
            gameState._replaySweepTimeline = null;
            document.getElementById('sweep-toggle-btn').style.display = 'block';
            document.getElementById('sweep-toggle-btn').textContent = 'SWEEPING (' + shot.sweepLevel + ')';
            document.getElementById('sweep-toggle-btn').classList.add('sweeping');
        } else {
            gameState.isSweeping = false;
            gameState._replaySweepTimeline = null;
        }

        // Wait for replay to finish via the gameLoop — it will detect
        // no more moving stones and transition to waitingNextTurn.
        // We intercept that with a check: if isReplaying, restore real state.
        gameState._replayRestore = () => {
            gameState.stones = realStones;
            gameState.phase = realPhase;
            gameState.deliveredStone = realDeliveredStone;
            gameState.currentTeam = prevTeam;
            SplitWatch.settle(shot.weight);
            gameState.isReplaying = false;
            gameState.simSpeed = realSimSpeed; // restore normal speed
            gameState._replayRestore = null;
            gameState._replaySweepTimeline = null;
            gameState.isSweeping = false;
            VIEW.followStone = false;
            // Reset sweep UI
            document.getElementById('sweep-toggle-btn').classList.remove('sweeping');
            document.getElementById('sweep-toggle-btn').textContent = 'SWEEP';
            updateUI();
            if (realPhase === 'gameover') document.getElementById('game-over-screen').style.display = 'flex';
        };
    }

    // v120: Play a Best Shot submission from the lobby panel
    function playBestShot(shot) {
        if (gameState.isReplaying) return;

        // Hide lobby, show game canvas
        document.getElementById('lobby-screen').style.display = 'none';
        document.getElementById('game-container').style.display = 'block';

        // Save current state to restore after replay
        const realStones = gameState.stones;
        const realPhase = gameState.phase;
        const realDeliveredStone = gameState.deliveredStone;
        const realSimSpeed = gameState.simSpeed;
        const realCurrentTeam = gameState.currentTeam;

        // Set up board from the shot's pre-throw positions
        gameState.stones = (shot.preThrowStones || []).map(s => ({
            ...s, vx: 0, vy: 0, omega: 0, angle: 0, moving: false, active: true,
        }));

        // Create the thrown stone from throwParams
        const params = shot.throwParams;
        const stoneSpeed = CurlingPhysics.weightToSpeed(params.weight);
        const aimRad = params.aim * Math.PI / 180;
        const startX = 0;
        const startY = P.hack + 1.0;
        const vx = stoneSpeed * Math.sin(aimRad);
        const vy = stoneSpeed * Math.cos(aimRad);
        const omega = CurlingPhysics.rotationsToAngularVelocity(params.spinAmount, stoneSpeed) * params.spinDir;

        const team = shot.throwerTeam || 'red';
        const stone = createStone(team, startX, startY, vx, vy, omega);
        stone.moving = true;
        gameState.stones.push(stone);
        gameState.deliveredStone = stone;
        stoneTrail = [{ x: startX, y: startY }];

        gameState.isReplaying = true;
        gameState.phase = 'delivering';
        gameState.simSpeed = 3.0; // normal 1x speed for best shot viewing
        gameState.currentTeam = team;
        VIEW.followStone = true;

        SplitWatch.start(params.weight);

        // Apply sweep if available
        gameState._simStepCount = 0;
        if (params.sweepLevel && params.sweepLevel !== 'none' && !(params.sweepTimeline && params.sweepTimeline.length)) {
            gameState.isSweeping = true;
            gameState.sweepLevel = params.sweepLevel;
            gameState._replaySweepTimeline = null;
        } else {
            gameState.isSweeping = false;
            gameState._replaySweepTimeline = params.sweepTimeline && params.sweepTimeline.length ? params.sweepTimeline : null;
        }

        refreshShotTools();

        // When replay finishes, restore state and return to Best Shots panel
        gameState._replayRestore = () => {
            gameState.stones = realStones;
            gameState.phase = realPhase;
            gameState.deliveredStone = realDeliveredStone;
            gameState.currentTeam = realCurrentTeam;
            gameState.isReplaying = false;
            gameState.simSpeed = realSimSpeed;
            gameState._replayRestore = null;
            gameState._replaySweepTimeline = null;
            gameState.isSweeping = false;
            VIEW.followStone = false;
            document.getElementById('sweep-toggle-btn').classList.remove('sweeping');
            document.getElementById('sweep-toggle-btn').textContent = 'SWEEP';
            updateUI();

            SplitWatch.hide();

            // Return to lobby Best Shots panel
            document.getElementById('game-container').style.display = 'none';
            document.getElementById('lobby-screen').style.display = 'flex';
            showLobbyPanel('lobby-best-shots-panel');
        };
    }

    // v101: Welcome Back popup — replaces the complex multi-branch visibility handler.
    // When player returns from tab-away, show popup. Network layer handles ping/reconnect
    // automatically. When user taps the popup, do a clean sync in one atomic sequence.
    function showWelcomeBack() {
        document.getElementById('welcome-back-overlay').style.display = 'flex';
        console.log('[WELCOME_BACK] Popup shown — phase=' + gameState.phase);
    }

    function dismissWelcomeBack() {
        document.getElementById('welcome-back-overlay').style.display = 'none';
        console.log('[WELCOME_BACK] Popup dismissed — phase=' + gameState.phase
            + ' currentTeam=' + gameState.currentTeam
            + ' workerActive=' + gameState._workerActive);

        // Cancel any in-progress replay first (restores real stone state)
        if (gameState.isReplaying && gameState._replayRestore) {
            console.log('[WELCOME_BACK] Cancelling in-progress replay');
            gameState._replayRestore();
        }

        // v112: For online mode, server runs physics — just wait for throw_result.
        // For local/bot mode: safety net if throw is still in-flight.
        if (gameState.onlineMode) {
            CurlingNetwork.verifyConnection();
            CurlingNetwork.requestState();
        } else if ((gameState.phase === 'delivering' || gameState.phase === 'settling')
            && !gameState.isReplaying) {
            console.log('[WELCOME_BACK] Local throw still in-flight — fast-forwarding');
            if (physicsWorker && gameState._workerActive) {
                physicsWorker.postMessage({ type: 'stop' });
                gameState._workerActive = false;
            }
            fastForwardPhysics();
            checkFGZViolation();
            gameState.phase = 'waitingNextTurn';
            gameState.isSweeping = false;
            document.getElementById('sweep-toggle-btn').style.display = 'none';
            nextTurn();
        } else if (gameState.phase === 'waitingNextTurn') {
            // Stone stopped but nextTurn never fired (setTimeout was frozen)
            console.log('[WELCOME_BACK] Stuck in waitingNextTurn — firing nextTurn now');
            nextTurn();
        }

        // Re-sync UI
        updateUI();
        setupTurnControls();
    }

    document.addEventListener('visibilitychange', () => {
        if (document.hidden && gameState.onlineMode) {
            // v130: Server runs physics. Release sweep so it isn't stuck "on"
            // while we're away; network.js tells the server we're hidden.
            if (gameState.isSweeping) stopSweeping();
            console.log('[VISIBILITY] Screen off in online mode — server handles physics');
        } else if (document.hidden) {
            // Local/bot mode: finish the stone now, before the browser suspends us
            settleLocalThrow();
        }
        // v130: Screen coming back — network.js verifies the socket (ping/pong)
        // and onConnectionVerified pulls the authoritative snapshot. No popup,
        // no tap required, nothing to get stuck on.
        if (!document.hidden && gameState.onlineMode) {
            ConnStatus.show('Syncing…', 4000);
            if (CurlingNetwork.isConnected()) CurlingNetwork.requestState();
        }
    });

    window.addEventListener('pagehide', settleLocalThrow); // refresh or close mid-stone

    function gameLoop(timestamp) {
        // Skip updates when tab is hidden (saves battery, prevents drift)
        if (document.hidden) {
            lastTime = 0;
            requestAnimationFrame(gameLoop);
            return;
        }

        if (!lastTime) lastTime = timestamp;
        let frameTime = (timestamp - lastTime) / 1000;
        lastTime = timestamp;

        // Clamp frame time to avoid spiral of death
        if (frameTime > 0.1) frameTime = 0.1;

        // Physics update
        if (gameState.phase === 'delivering') {

            // v105: Web Worker path — Worker runs physics in background thread.
            // Main thread just updates the trail from Worker-provided positions.
            if (gameState._workerActive) {
                // Trail recording from Worker-updated positions
                if (gameState.deliveredStone && gameState.deliveredStone.moving) {
                    const ds = gameState.deliveredStone;
                    const last = stoneTrail[stoneTrail.length - 1];
                    if (last) {
                        const dx = ds.x - last.x;
                        const dy = ds.y - last.y;
                        if (dx * dx + dy * dy > 0.04) {
                            stoneTrail.push({ x: ds.x, y: ds.y });
                        }
                    }
                }

                // Stop sweeping ability once delivered stone stops
                if (gameState.deliveredStone && !gameState.deliveredStone.moving) {
                    gameState.isSweeping = false;
                }

            // v114: Online mode — client-side prediction for smooth 60fps rendering.
            // Server's sync_positions corrects drift, throw_result is the final authority.
            } else if (gameState.onlineMode && !gameState.isReplaying) {
                physicsAccumulator += frameTime * gameState.simSpeed; // 3x speed to match server rate

                while (physicsAccumulator >= PHYSICS_DT) {
                    const sweep = gameState.isSweeping ? gameState.sweepLevel : 'none';
                    const anyMoving = CurlingPhysics.simulate(gameState.stones, PHYSICS_DT, sweep);

                    // Record trail for the delivered stone
                    if (gameState.deliveredStone && gameState.deliveredStone.moving) {
                        const ds = gameState.deliveredStone;
                        const last = stoneTrail[stoneTrail.length - 1];
                        if (last) {
                            const dx = ds.x - last.x;
                            const dy = ds.y - last.y;
                            if (dx * dx + dy * dy > 0.04) {
                                stoneTrail.push({ x: ds.x, y: ds.y });
                            }
                        }
                    }

                    physicsAccumulator -= PHYSICS_DT;
                    if (!anyMoving) {
                        physicsAccumulator = 0;
                        break; // Don't scheduleNextTurn — server handles via throw_result
                    }
                }

                // Main-thread physics path — bot mode, replay, or Worker failed to load
            } else {
                // v88: Only local physics (my throw, bot mode, or replay). No remote delivery branch.
                // Bot sweep decision (runs each frame for bot's stones)
                if (gameState.botMode && gameState.deliveredStone &&
                    gameState.deliveredStone.moving && gameState.deliveredStone.team === TEAMS.YELLOW) {
                    const botSweep = CurlingBot.decideSweep(window._curlingBridge);
                    if (botSweep !== 'none') {
                        gameState.isSweeping = true;
                        gameState.sweepLevel = botSweep;
                        setSweepLevel(botSweep);
                    } else {
                        gameState.isSweeping = false;
                    }
                }

                physicsAccumulator += frameTime * gameState.simSpeed;

                while (physicsAccumulator >= PHYSICS_DT) {
                    // During replay, consult the sweep timeline to apply correct sweep at this step
                    if (gameState.isReplaying && gameState._replaySweepTimeline) {
                        const timeline = gameState._replaySweepTimeline;
                        const wasSweeping = gameState.isSweeping;
                        // Find the latest event at or before this step
                        for (let i = timeline.length - 1; i >= 0; i--) {
                            if (timeline[i].step <= gameState._simStepCount) {
                                gameState.isSweeping = timeline[i].sweeping;
                                if (timeline[i].sweeping) {
                                    gameState.sweepLevel = timeline[i].level;
                                }
                                break;
                            }
                        }
                        // Update sweep button visual during replay
                        if (gameState.isSweeping !== wasSweeping) {
                            const sweepBtn = document.getElementById('sweep-toggle-btn');
                            if (gameState.isSweeping) {
                                sweepBtn.classList.add('sweeping');
                                sweepBtn.textContent = 'SWEEPING!';
                            } else {
                                sweepBtn.classList.remove('sweeping');
                                sweepBtn.textContent = 'SWEEP';
                            }
                        }
                    }

                    const sweep = gameState.isSweeping ? gameState.sweepLevel : 'none';
                    const anyMoving = CurlingPhysics.simulate(gameState.stones, PHYSICS_DT, sweep);

                    // Increment sim step counter (indexes sweep timeline for recording & replay)
                    gameState._simStepCount++;

                    // Record trail for the delivered stone
                    if (gameState.deliveredStone && gameState.deliveredStone.moving) {
                        const ds = gameState.deliveredStone;
                        const last = stoneTrail[stoneTrail.length - 1];
                        const dx = ds.x - last.x;
                        const dy = ds.y - last.y;
                        if (dx * dx + dy * dy > 0.04) {
                            stoneTrail.push({ x: ds.x, y: ds.y });
                        }
                    }

                    // Check for stones out of bounds
                    checkOutOfBounds();

                    physicsAccumulator -= PHYSICS_DT;

                    if (!anyMoving) {
                        physicsAccumulator = 0;
                        if (gameState.phase === 'delivering' || gameState.phase === 'settling') {
                            // If replaying, restore the real game state instead of advancing
                            if (gameState.isReplaying && gameState._replayRestore) {
                                setTimeout(() => {
                                    if (gameState._replayRestore) gameState._replayRestore();
                                }, 200);
                                break;
                            }

                            // Check FGZ violation before advancing turn
                            checkFGZViolation();
                            SplitWatch.settle();

                            gameState.phase = 'waitingNextTurn';
                            gameState.isSweeping = false;
                            document.getElementById('sweep-toggle-btn').style.display = 'none';

                            scheduleNextTurn(400);
                        }
                        break;
                    }
                }

                // Once the delivered stone passes the far hog line, stop sweeping ability
                if (gameState.deliveredStone && !gameState.deliveredStone.moving) {
                    gameState.isSweeping = false;
                }
            } // end main-thread physics path

            SplitWatch.update(gameState.deliveredStone);
        }

        // Camera
        updateCamera();

        // Safety: periodic checks for stuck states
        if (gameState.onlineMode) {
            // v130: no local end-of-end "repair" online — the server owns scoring
            checkOpponentThrowPendingTimeout(frameTime);
            logStateSnapshot(timestamp); // v111
        } else {
            checkBotIdle(frameTime);
        }

        // Tick stone animations (settle bounce + fade-out)
        const frameDeltaMs = frameTime * 1000;
        for (const stone of gameState.stones) {
            if (stone.settleTime > 0) {
                stone.settleTime = Math.max(0, stone.settleTime - frameDeltaMs);
            }
            if (stone.fadeOut !== undefined && stone.fadeOut > 0 && !stone.active) {
                stone.fadeOut -= frameDeltaMs / 300; // fade over 300ms
                if (stone.fadeOut <= 0) stone.fadeOut = 0;
            }
        }

        // Tick hog-line violation indicator
        if (hogLineViolation) {
            hogLineViolation.timer -= frameDeltaMs;
            if (hogLineViolation.timer <= 0) hogLineViolation = null;
        }

        // Tick FGZ violation indicator
        if (fgzViolation) {
            fgzViolation.timer -= frameDeltaMs;
            if (fgzViolation.timer <= 0) fgzViolation = null;
        }
        // Tick extra end notice
        if (extraEndNotice) {
            extraEndNotice.timer -= frameDeltaMs;
            if (extraEndNotice.timer <= 0) extraEndNotice = null;
        }



        // Render
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        drawSheet();
        drawAimLine();

        // Draw trail
        drawTrail();

        // Draw all stones
        for (const stone of gameState.stones) {
            drawStone(stone);
        }

        drawSweepEffect();
        drawScoreOverlay();
        drawHogLineViolation();
        drawFGZViolation();
        drawExtraEndNotice();
        drawVignette();
        drawStagedStones();

        requestAnimationFrame(gameLoop);
    }

    // Hog-line violation text on the ice
    function drawHogLineViolation() {
        if (!hogLineViolation) return;
        const alpha = Math.min(1, hogLineViolation.timer / 300); // fade out in last 300ms
        const cx = toCanvasX(hogLineViolation.x);
        const cy = toCanvasY(hogLineViolation.y);

        ctx.save();
        ctx.globalAlpha = alpha;

        // Background pill
        ctx.fillStyle = 'rgba(200, 30, 30, 0.85)';
        const textW = 180;
        const textH = 36;
        ctx.beginPath();
        ctx.moveTo(cx - textW / 2 + 8, cy - textH / 2);
        ctx.lineTo(cx + textW / 2 - 8, cy - textH / 2);
        ctx.arcTo(cx + textW / 2, cy - textH / 2, cx + textW / 2, cy, 8);
        ctx.arcTo(cx + textW / 2, cy + textH / 2, cx - textW / 2, cy + textH / 2, 8);
        ctx.arcTo(cx - textW / 2, cy + textH / 2, cx - textW / 2, cy, 8);
        ctx.arcTo(cx - textW / 2, cy - textH / 2, cx + textW / 2, cy - textH / 2, 8);
        ctx.closePath();
        ctx.fill();

        // Text
        ctx.fillStyle = '#fff';
        ctx.font = 'bold 18px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('HOG LINE', cx, cy + 1);

        ctx.restore();
    }

    // FGZ violation indicator — centered on screen
    function drawFGZViolation() {
        if (!fgzViolation) return;
        const alpha = Math.min(1, fgzViolation.timer / 400);

        ctx.save();
        ctx.globalAlpha = alpha;

        const cx = canvas.width / 2;
        const cy = canvas.height * 0.3;

        // Background pill
        ctx.fillStyle = 'rgba(200, 130, 0, 0.9)';
        const textW = 260;
        const textH = 44;
        ctx.beginPath();
        ctx.moveTo(cx - textW / 2 + 10, cy - textH / 2);
        ctx.lineTo(cx + textW / 2 - 10, cy - textH / 2);
        ctx.arcTo(cx + textW / 2, cy - textH / 2, cx + textW / 2, cy, 10);
        ctx.arcTo(cx + textW / 2, cy + textH / 2, cx - textW / 2, cy + textH / 2, 10);
        ctx.arcTo(cx - textW / 2, cy + textH / 2, cx - textW / 2, cy, 10);
        ctx.arcTo(cx - textW / 2, cy - textH / 2, cx + textW / 2, cy - textH / 2, 10);
        ctx.closePath();
        ctx.fill();

        // Text
        ctx.fillStyle = '#fff';
        ctx.font = 'bold 18px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('FREE GUARD ZONE', cx, cy + 1);

        ctx.restore();
    }

    // Extra end notice — centered on screen
    function drawExtraEndNotice() {
        if (!extraEndNotice) return;
        const alpha = Math.min(1, extraEndNotice.timer / 400);

        ctx.save();
        ctx.globalAlpha = alpha;

        const cx = canvas.width / 2;
        const cy = canvas.height * 0.25;

        // Background pill
        ctx.fillStyle = 'rgba(30, 100, 200, 0.9)';
        const textW = 220;
        const textH = 50;
        ctx.beginPath();
        ctx.moveTo(cx - textW / 2 + 12, cy - textH / 2);
        ctx.lineTo(cx + textW / 2 - 12, cy - textH / 2);
        ctx.arcTo(cx + textW / 2, cy - textH / 2, cx + textW / 2, cy, 12);
        ctx.arcTo(cx + textW / 2, cy + textH / 2, cx - textW / 2, cy + textH / 2, 12);
        ctx.arcTo(cx - textW / 2, cy + textH / 2, cx - textW / 2, cy, 12);
        ctx.arcTo(cx - textW / 2, cy - textH / 2, cx + textW / 2, cy - textH / 2, 12);
        ctx.closePath();
        ctx.fill();

        ctx.fillStyle = '#fff';
        ctx.font = 'bold 22px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('EXTRA END!', cx, cy + 1);

        ctx.restore();
    }

    // Stone staging display — shows each team's 8 stones on the ice
    // Red stones: top-left corner, Yellow stones: top-right corner
    // 2 columns × 4 rows, ordered by throw number
    // Stones appear on the grid only when out of play; in-play spots are empty
    function drawStagedStones() {
        const halfW = CurlingPhysics.SHEET.width / 2;
        const stoneSize = STONE_R * 0.7; // slightly smaller than real stones

        // World-space layout: place stones just past the far back line
        const startY = P.farBackLine + STONE_R * 2.5;
        const gapX = STONE_R * 2.8;
        const gapY = STONE_R * 2.8;

        // Gather thrown stones per team in throw order
        const redStones = gameState.stones.filter(s => s.team === TEAMS.RED);
        const yellowStones = gameState.stones.filter(s => s.team === TEAMS.YELLOW);

        for (let teamIdx = 0; teamIdx < 2; teamIdx++) {
            const isRed = teamIdx === 0;
            const teamStones = isRed ? redStones : yellowStones;
            const thrown = isRed ? gameState.redThrown : gameState.yellowThrown;
            const baseColor = isRed ? '#e53935' : '#fdd835';
            const darkColor = isRed ? '#b71c1c' : '#f9a825';
            const lightColor = isRed ? '#ef5350' : '#ffee58';

            // World x anchor: red on left side, yellow on right side
            const anchorX = isRed
                ? -halfW + STONE_R * 2.5
                : halfW - STONE_R * 2.5 - gapX;

            for (let i = 0; i < 8; i++) {
                const col = i % 2;
                const row = Math.floor(i / 2);
                const worldX = anchorX + col * gapX;
                const worldY = startY + row * gapY;

                // Convert to canvas coordinates
                const cx = toCanvasX(worldX);
                const cy = toCanvasY(worldY);
                const r = toCanvasLen(stoneSize);

                const hasBeenThrown = i < thrown;
                const stoneObj = teamStones[i];
                const isActive = stoneObj ? stoneObj.active : false;

                // Skip if not thrown yet or still in play — leave spot empty
                if (!hasBeenThrown || isActive) continue;

                // Stone is out of play — draw it on the grid
                ctx.save();
                ctx.globalAlpha = 0.85;

                // v130: same soft shadow as stones in play
                ctx.save();
                ctx.translate(cx, cy);
                drawStoneShadow(r, 0);
                ctx.restore();

                // Body gradient
                const grad = ctx.createRadialGradient(cx - r * 0.2, cy - r * 0.2, r * 0.1, cx, cy, r);
                grad.addColorStop(0, lightColor);
                grad.addColorStop(0.6, baseColor);
                grad.addColorStop(1, darkColor);
                ctx.fillStyle = grad;
                ctx.beginPath();
                ctx.arc(cx, cy, r, 0, Math.PI * 2);
                ctx.fill();

                // Edge highlight
                ctx.strokeStyle = 'rgba(255,255,255,0.3)';
                ctx.lineWidth = Math.max(0.5, r * 0.06);
                ctx.beginPath();
                ctx.arc(cx, cy, r - 0.5, 0, Math.PI * 2);
                ctx.stroke();

                ctx.restore();
            }
        }
    }
    function drawVignette() {
        const cx = canvas.width / 2;
        const cy = canvas.height / 2;
        const r = Math.max(canvas.width, canvas.height) * 0.7;
        const grad = ctx.createRadialGradient(cx, cy, r * 0.4, cx, cy, r);
        grad.addColorStop(0, 'rgba(0, 0, 0, 0)');
        grad.addColorStop(1, 'rgba(0, 0, 0, 0.35)');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
    }

    function deactivateStone(stone, fade) {
        stone.moving = false;
        if (fade) {
            // Start fade-out instead of instant removal
            stone.active = false;
            stone.fadeOut = 1.0; // will tick down in game loop
        } else {
            stone.active = false;
        }
    }

    function checkOutOfBounds() {
        const halfW = CurlingPhysics.SHEET.width / 2;

        for (const stone of gameState.stones) {
            if (!stone.active) continue;

            // Past back line and moving away from play
            if (stone.y > P.farBackLine + STONE_R && stone.vy > 0) {
                deactivateStone(stone, true);
            }

            // Behind near back line (bounced way back)
            if (stone.y < P.hack - 2) {
                deactivateStone(stone, true);
            }

            // Side wall — stone touching the boards is out of play (instant removal)
            if (Math.abs(stone.x) > halfW - STONE_R) {
                deactivateStone(stone, true);
            }

            // Didn't completely cross the far hog line
            // Rule: stone must COMPLETELY cross (leading edge past the line)
            // Exception: if the delivered stone hit another stone first, it stays in play
            if (stone === gameState.deliveredStone && !stone.moving && (stone.y - STONE_R) < P.farHogLine) {
                if (!stone.hasHitStone) {
                    hogLineViolation = { x: stone.x, y: stone.y, timer: 1500 };
                    deactivateStone(stone, true);
                }
            }
        }
    }

    // --------------------------------------------------------
    // EVENT HANDLERS
    // --------------------------------------------------------
    document.getElementById('throw-btn').addEventListener('click', () => {
        console.log('[THROW-BTN] Clicked! phase=' + gameState.phase + ' currentTeam=' + gameState.currentTeam + ' myTeam=' + gameState.myTeam + ' isOnlineOpponentTurn=' + isOnlineOpponentTurn() + ' seq=' + gameState._lastSeq + ' redThrown=' + gameState.redThrown + ' yellowThrown=' + gameState.yellowThrown);
        // Safety (local play only): if all 16 stones thrown, force scoring
        if (!gameState.onlineMode && checkEndOfEndStuck()) return;
        if (gameState.phase === 'aiming') {
            if (isOnlineOpponentTurn()) return;
            if (gameState.onlineMode && (gameState._myThrowInFlight || gameState._opponentThrowPending)) return;

            // Socket down → reconnect; the snapshot on reconnect re-enables THROW
            if (gameState.onlineMode && !CurlingNetwork.isConnected()) {
                console.log('[THROW-BTN] Blocked — WS not connected');
                const throwBtn = document.getElementById('throw-btn');
                throwBtn.disabled = true;
                throwBtn.textContent = 'RECONNECTING...';
                throwBtn.classList.add('connecting');
                ConnStatus.show('Reconnecting…');
                CurlingNetwork.verifyConnection();
                return;
            }

            throwStone();
        }
    });

    document.getElementById('zoom-btn').addEventListener('click', () => {
        if (gameState.phase === 'aiming' || gameState.phase === 'waitingNextTurn') {
            gameState.houseZoom = !gameState.houseZoom;
            document.getElementById('zoom-btn').classList.toggle('zoomed', gameState.houseZoom);
        }
    });

    // Sync button — force re-sync game state from server
    document.getElementById('sync-btn').addEventListener('click', () => {
        if (!gameState.onlineMode) return;
        console.log('[SYNC] Manual sync triggered');
        const btn = document.getElementById('sync-btn');
        btn.classList.add('syncing');
        setTimeout(() => btn.classList.remove('syncing'), 800);

        // v130: Pull the authoritative snapshot (forced) — fixes anything
        gameState._forceNextSnapshot = true;
        if (!CurlingNetwork.requestState()) {
            ConnStatus.show('Reconnecting…');
            CurlingNetwork.verifyConnection();
        }
    });

    // v132: Always available, whoever's turn it is
    document.getElementById('exit-game-btn').addEventListener('click', exitGame);

    document.getElementById('aim-slider').addEventListener('input', (e) => {
        document.getElementById('aim-value').textContent = parseFloat(e.target.value).toFixed(1) + '°';
    });

    document.getElementById('weight-slider').addEventListener('input', (e) => {
        const pct = parseFloat(e.target.value);
        document.getElementById('weight-value').textContent = CurlingPhysics.weightLabel(pct);
    });

    document.getElementById('spin-amount-slider').addEventListener('input', (e) => {
        document.getElementById('spin-amount-value').textContent = parseFloat(e.target.value).toFixed(1);
    });

    document.getElementById('spin-cw').addEventListener('click', () => {
        document.getElementById('spin-cw').classList.add('active');
        document.getElementById('spin-ccw').classList.remove('active');
        document.getElementById('spin-value').textContent = 'In-turn';
    });

    document.getElementById('spin-ccw').addEventListener('click', () => {
        document.getElementById('spin-ccw').classList.add('active');
        document.getElementById('spin-cw').classList.remove('active');
        document.getElementById('spin-value').textContent = 'Out-turn';
    });

    // Sweep buttons
    document.getElementById('sweep-none').addEventListener('click', () => {
        setSweepLevel('none');
    });
    document.getElementById('sweep-light').addEventListener('click', () => {
        setSweepLevel('light');
    });
    document.getElementById('sweep-hard').addEventListener('click', () => {
        setSweepLevel('hard');
    });

    function setSweepLevel(level) {
        gameState.sweepLevel = level;

        // v115b: Online mode — send live sweep change to server (thrower sweeping)
        if (gameState.onlineMode && gameState._myThrowInFlight && !gameState.isReplaying) {
            CurlingNetwork.sendSweepChange(level);
        }

        // Track sweep level during local/bot throw for replay
        if (gameState.phase === 'delivering' && gameState.isSweeping && !gameState.onlineMode) {
            gameState._throwSweepLevel = level;
            if (!gameState.isReplaying) {
                gameState._sweepTimeline.push({ step: gameState._simStepCount, sweeping: true, level: level });
            }
        }
        document.querySelectorAll('.sweep-btn').forEach(b => b.classList.remove('active'));
        document.getElementById('sweep-' + level).classList.add('active');
        // v105: Notify Worker of sweep level change (local/bot mode only)
        if (physicsWorker && gameState._workerActive && !gameState.onlineMode) {
            physicsWorker.postMessage({ type: 'sweep', sweepLevel: level });
        }
    }

    // Keyboard controls
    document.addEventListener('keydown', (e) => {
        if (e.code === 'Space') {
            e.preventDefault();
            startSweeping();
        }

        if (e.code === 'Enter' && gameState.phase === 'aiming') {
            if (e.repeat || isOnlineOpponentTurn() || isBotTurn()) return;
            throwStone();
        }

        // Arrow keys for fine aim adjustment
        if (e.code === 'ArrowLeft') {
            const slider = document.getElementById('aim-slider');
            slider.value = Math.max(-5, parseFloat(slider.value) - 0.1);
            slider.dispatchEvent(new Event('input'));
        }
        if (e.code === 'ArrowRight') {
            const slider = document.getElementById('aim-slider');
            slider.value = Math.min(5, parseFloat(slider.value) + 0.1);
            slider.dispatchEvent(new Event('input'));
        }
    });

    document.addEventListener('keyup', (e) => {
        if (e.code === 'Space') {
            stopSweeping();
        }
    });

    function startSweeping() {
        // v115b: Online mode — the THROWING player sweeps their own stone
        if (gameState.onlineMode) {
            // Must have my own throw in flight
            if (!gameState._myThrowInFlight) return;
            // Need a stone in motion
            if (!gameState.deliveredStone?.moving) return;
            if (gameState.isReplaying) return;

            gameState.isSweeping = true;
            gameState.sweepLevel = 'hard';
            CurlingNetwork.sendSweepChange('hard');

            document.getElementById('sweep-toggle-btn').classList.add('sweeping');
            document.getElementById('sweep-toggle-btn').textContent = 'SWEEPING!';
            return;
        }

        // Local/bot mode — original behavior
        if (isBotTurn()) return; // the bot sweeps its own stones
        if (gameState.phase === 'delivering' && gameState.deliveredStone?.moving) {
            gameState.isSweeping = true;
            if (gameState.sweepLevel === 'none') {
                gameState.sweepLevel = 'hard';
                setSweepLevel('hard');
            }
            // Track sweep for local/bot replay
            gameState._throwSweepLevel = gameState.sweepLevel;
            if (!gameState.isReplaying) {
                gameState._sweepTimeline.push({ step: gameState._simStepCount, sweeping: true, level: gameState.sweepLevel });
            }
            document.getElementById('sweep-toggle-btn').classList.add('sweeping');
            document.getElementById('sweep-toggle-btn').textContent = 'SWEEPING!';

            // Notify Worker of sweep change (local/bot only)
            if (physicsWorker && gameState._workerActive) {
                physicsWorker.postMessage({ type: 'sweep', sweepLevel: gameState.sweepLevel });
            }
        }
    }

    function stopSweeping() {
        const wasSweeping = gameState.isSweeping;
        gameState.isSweeping = false;
        gameState.sweepLevel = 'none';

        // v113: Notify server of sweep stop (non-thrower releasing sweep)
        if (gameState.onlineMode && wasSweeping && !gameState.isReplaying) {
            CurlingNetwork.sendSweepChange('none');
        }

        // Record sweep OFF event in timeline (local/bot only)
        if (wasSweeping && gameState.phase === 'delivering' && !gameState.isReplaying && !gameState.onlineMode) {
            gameState._sweepTimeline.push({ step: gameState._simStepCount, sweeping: false, level: 'none' });
        }
        const sweepBtnEl = document.getElementById('sweep-toggle-btn');
        sweepBtnEl.classList.remove('sweeping');
        // v115b: Show "HOLD TO SWEEP" if my throw is in flight
        sweepBtnEl.textContent = gameState.onlineMode && gameState._myThrowInFlight ? 'HOLD TO SWEEP' : 'SWEEP';
        // Notify Worker of sweep stop (local/bot only)
        if (physicsWorker && gameState._workerActive && !gameState.onlineMode) {
            physicsWorker.postMessage({ type: 'sweep', sweepLevel: 'none' });
        }
    }

    // Touch events for sweep button (touch-and-hold to sweep)
    const sweepBtn = document.getElementById('sweep-toggle-btn');
    sweepBtn.addEventListener('touchstart', (e) => {
        e.preventDefault();
        startSweeping();
    }, { passive: false });
    sweepBtn.addEventListener('touchend', (e) => {
        e.preventDefault();
        stopSweeping();
    }, { passive: false });
    sweepBtn.addEventListener('touchcancel', (e) => {
        stopSweeping();
    });
    // Also support mouse hold on sweep button (for desktop testing)
    sweepBtn.addEventListener('mousedown', (e) => {
        startSweeping();
    });
    sweepBtn.addEventListener('mouseup', (e) => {
        stopSweeping();
    });
    sweepBtn.addEventListener('mouseleave', (e) => {
        stopSweeping();
    });

    // Prevent iOS bounce / pull-to-refresh on the canvas
    canvas.addEventListener('touchmove', (e) => {
        e.preventDefault();
    }, { passive: false });

    // Handle orientation changes
    window.addEventListener('orientationchange', () => {
        setTimeout(resizeCanvas, 150);
    });

    // New game button
    document.getElementById('new-game-btn').addEventListener('click', () => {
        LocalGame.restart();
    });

    document.getElementById('local-new-game').addEventListener('click', () => {
        if (!LocalGame.confirmRestart()) return;
        LocalGame.restart();
        settingsDropdown.classList.remove('open');
        settingsToggle.classList.remove('active');
    });

    function resetGame() {
        console.log('[RESET_GAME] resetGame called, onlineMode:', gameState.onlineMode, 'phase:', gameState.phase);
        console.trace('[RESET_GAME] stack trace');
        // v105: Stop Worker if running
        stopPhysicsWorker();
        SplitWatch.hide();
        const preserveBotMode = gameState.botMode;
        const preserveOnlineMode = gameState.onlineMode;
        const preserveMyTeam = gameState.myTeam;
        const preserveRoomCode = gameState.roomCode;
        const preserveTotalEnds = gameState.totalEnds;
        const preserveIsAsync = gameState.isAsync;
        const preserveOpponentInfo = gameState.opponentInfo;
        const preserveOpponentConnected = gameState.opponentConnected;
        gameState = {
            stones: [],
            currentTeam: TEAMS.RED,
            hammer: TEAMS.YELLOW,
            redThrown: 0,
            yellowThrown: 0,
            currentEnd: 1,
            totalEnds: preserveTotalEnds,
            redScore: 0,
            yellowScore: 0,
            endScores: [],
            phase: 'aiming',
            sweepLevel: 'none',
            isSweeping: false,
            deliveredStone: null,
            simSpeed: 3.0,
            houseZoom: false,
            botMode: preserveBotMode,
            onlineMode: preserveOnlineMode,
            myTeam: preserveMyTeam,
            roomCode: preserveRoomCode,
            isAsync: preserveOnlineMode ? !!preserveIsAsync : false,
            opponentInfo: preserveOnlineMode ? preserveOpponentInfo : null,
            opponentConnected: preserveOnlineMode ? preserveOpponentConnected !== false : true,
            _lastSeq: -1,
            _lastEpoch: null,
            _turnNotifiedKey: null,
            lastOpponentShot: null,
            lastOpponentShotStones: null,
            isReplaying: false,
            _nomination: '',
            _nextTurnScheduled: false,
            _opponentThrowPending: false,
            _myThrowInFlight: false,
            _preThrowSnapshot: null,
            _throwSweepLevel: 'none',
            _sweepTimeline: [],
            _simStepCount: 0,
            _replaySweepTimeline: null,
            _workerActive: false, // v105
        };

        fgzSnapshots = [];
        fgzViolation = null;
        extraEndNotice = null;
        hogLineViolation = null;
        refreshShotTools();

        document.getElementById('zoom-btn').classList.remove('zoomed');
        document.getElementById('red-total').textContent = '0';
        document.getElementById('yellow-total').textContent = '0';
        document.getElementById('current-end').textContent = '1';
        document.getElementById('throw-btn').disabled = false;
        enableControlsForHuman();

        updateUI();

        // Show tutorial for first-time players
        if (gameState.currentEnd === 1) {
            checkTutorial();
        }
    }

    // --------------------------------------------------------
    // SETTINGS TOGGLE
    // --------------------------------------------------------
    const settingsToggle = document.getElementById('settings-toggle');
    const settingsDropdown = document.getElementById('settings-dropdown');

    settingsToggle.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = settingsDropdown.classList.toggle('open');
        document.getElementById('chat-popup').style.display = 'none'; // one menu at a time
        settingsToggle.classList.toggle('active', isOpen);
    });

    // Close dropdown when clicking outside
    document.addEventListener('click', (e) => {
        if (!settingsDropdown.contains(e.target) && e.target !== settingsToggle) {
            settingsDropdown.classList.remove('open');
            settingsToggle.classList.remove('active');
        }
    });

    // --------------------------------------------------------
    // MODE & DIFFICULTY BUTTONS
    // --------------------------------------------------------
    function clearOnlineMode(reason) {
        console.log('[CLEAR_ONLINE] reason=' + (reason || 'unknown'));
        if (gameState.onlineMode) {
            // Don't send 'leave' if we're clearing because opponent left or reconnect failed
            // — the room is already gone / being destroyed server-side.
            if (reason !== 'opponent-left' && reason !== 'reconnect-failed') {
                CurlingNetwork.sendLeave();
            }
            CurlingNetwork.disconnect();
        }
        // Always clear the session so page refresh doesn't try to rejoin a dead room
        CurlingNetwork.clearActiveSession();
        gameState.onlineMode = false;
        gameState.myTeam = null;
        gameState.roomCode = null;
        gameState.opponentInfo = null;
        gameState._opponentThrowPending = false;
        gameState._myThrowInFlight = false;
        gameState._preThrowSnapshot = null;
        gameState.isSweeping = false;
        gameState.sweepLevel = 'none';
        document.getElementById('online-team-badge').style.display = 'none';
        document.getElementById('chat-btn').style.display = 'none';
        document.getElementById('chat-popup').style.display = 'none';
        document.getElementById('sync-btn').style.display = 'none';
        gameState.isAsync = false;
        updateModeUI();
        document.getElementById('sweep-toggle-btn').style.display = 'none';
        document.getElementById('sweep-toggle-btn').classList.remove('sweeping', 'opponent-sweeping');
        // Clear player names from scoreboard
        document.getElementById('red-player-name').textContent = '';
        document.getElementById('yellow-player-name').textContent = '';
    }

    document.getElementById('mode-1p').addEventListener('click', () => {
        clearOnlineMode('mode-1p-button');
        LocalGame.open('1p');
        gameState.botMode = true;
        updateUI();
        document.getElementById('mode-1p').classList.add('active');
        document.getElementById('mode-2p').classList.remove('active');
        document.getElementById('mode-online').classList.remove('active');
        document.getElementById('difficulty-selector').classList.remove('hidden');
        document.getElementById('ends-selector-local').classList.remove('hidden');
        // If it's now the bot's turn, trigger it
        if (isBotTurn() && gameState.phase === 'aiming') {
            triggerBotTurn();
        }
        settingsDropdown.classList.remove('open');
        settingsToggle.classList.remove('active');
    });

    document.getElementById('mode-2p').addEventListener('click', () => {
        clearOnlineMode('mode-2p-button');
        LocalGame.open('2p');
        gameState.botMode = false;
        updateUI();
        document.getElementById('mode-2p').classList.add('active');
        document.getElementById('mode-1p').classList.remove('active');
        document.getElementById('mode-online').classList.remove('active');
        document.getElementById('difficulty-selector').classList.add('hidden');
        document.getElementById('ends-selector-local').classList.remove('hidden');
        enableControlsForHuman();
        if (gameState.phase === 'aiming') {
            document.getElementById('throw-btn').disabled = false;
        }
        settingsDropdown.classList.remove('open');
        settingsToggle.classList.remove('active');
    });

    document.querySelectorAll('.diff-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            selectDifficulty(btn.id.replace('diff-', ''));
            if (gameState.phase === 'aiming') LocalGame.save();
            settingsDropdown.classList.remove('open');
            settingsToggle.classList.remove('active');
        });
    });

    // Ends selector for local/bot games
    document.querySelectorAll('.ends-local-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            if (!LocalGame.confirmRestart()) return;
            document.querySelectorAll('.ends-local-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            LocalGame.restart();
            settingsDropdown.classList.remove('open');
            settingsToggle.classList.remove('active');
        });
    });

    // --------------------------------------------------------
    // ONLINE MULTIPLAYER
    // --------------------------------------------------------
    const SERVER_URL = (() => {
        const loc = window.location;

        // Localhost development
        if (loc.protocol === 'file:') return 'ws://localhost:3000';
        if (loc.hostname === 'localhost' || loc.hostname === '127.0.0.1') {
            return 'ws://' + loc.hostname + ':' + (loc.port || '3000');
        }

        // Production: derive WebSocket URL from current page host (Railway serves everything)
        const wsProtocol = loc.protocol === 'https:' ? 'wss:' : 'ws:';
        return wsProtocol + '//' + loc.host;
    })();

    function updateRankBadge(rank) {
        const badge = document.getElementById('user-rank-badge');
        if (badge && rank) {
            badge.textContent = rank.name;
            badge.style.background = rank.color;
            badge.style.display = 'inline-block';
            // Show rating number next to badge
            const ratingEl = document.getElementById('user-rating');
            if (ratingEl) {
                ratingEl.textContent = rank.rating + ' ELO';
            }
        }
    }

    function showLobbyPanel(panelId) {
        const panels = ['lobby-menu', 'lobby-join-panel', 'lobby-queue-panel', 'lobby-starting-panel', 'auth-panel', 'lobby-friends-panel', 'lobby-leaderboard-panel', 'lobby-history-panel', 'lobby-best-shots-panel', 'lobby-my-games-panel', 'create-async-panel', 'join-async-panel'];
        panels.forEach(id => {
            const el = document.getElementById(id);
            if (el) el.style.display = id === panelId ? 'flex' : 'none';
        });
        // Always sync friends/leaderboard button visibility when showing lobby menu
        if (panelId === 'lobby-menu') {
            const isLoggedIn = !!localStorage.getItem('curling_token');
            document.getElementById('lobby-friends').style.display = isLoggedIn ? 'block' : 'none';
            document.getElementById('lobby-leaderboard').style.display = isLoggedIn ? 'block' : 'none';
            document.getElementById('lobby-history').style.display = isLoggedIn ? 'block' : 'none';
            document.getElementById('lobby-best-shots').style.display = isLoggedIn ? 'block' : 'none';
            document.getElementById('lobby-my-games').style.display = isLoggedIn ? 'block' : 'none';
        }
    }

    function showLobbyScreen() {
        document.getElementById('lobby-screen').style.display = 'flex';
        showLobbyPanel('lobby-menu');
        // v116: Show quick guide once on first visit to online lobby
        if (!localStorage.getItem('curling_guide_shown')) {
            localStorage.setItem('curling_guide_shown', '1');
            showQuickGuide();
        }
    }

    function hideLobbyScreen() {
        document.getElementById('lobby-screen').style.display = 'none';
    }

    let disconnectCountdown = null;

    function showDisconnectOverlay() {
        document.getElementById('disconnect-overlay').style.display = 'flex';
        const sub = document.querySelector('.disconnect-sub');
        let remaining = 300; // 5 minutes in seconds

        function formatTime(seconds) {
            const m = Math.floor(seconds / 60);
            const s = seconds % 60;
            return `${m}:${s.toString().padStart(2, '0')}`;
        }

        sub.textContent = `Waiting for reconnection... (${formatTime(remaining)})`;

        if (disconnectCountdown) clearInterval(disconnectCountdown);
        disconnectCountdown = setInterval(() => {
            remaining--;
            if (remaining <= 0) {
                clearInterval(disconnectCountdown);
                disconnectCountdown = null;
                sub.textContent = 'Opponent did not reconnect.';
            } else {
                sub.textContent = `Waiting for reconnection... (${formatTime(remaining)})`;
            }
        }, 1000);
    }

    function hideDisconnectOverlay() {
        if (disconnectCountdown) {
            clearInterval(disconnectCountdown);
            disconnectCountdown = null;
        }
        document.getElementById('disconnect-overlay').style.display = 'none';
    }

    function showOnlineTeamBadge() {
        const badge = document.getElementById('online-team-badge');
        badge.className = gameState.myTeam === TEAMS.RED ? 'team-red' : 'team-yellow';
        badge.textContent = 'You are ' + (gameState.myTeam === TEAMS.RED ? 'Red' : 'Yellow');
        badge.style.display = 'block';
    }

    // Convert 2-letter ISO country code to Unicode flag emoji
    function countryToFlag(code) {
        if (!code || code.length !== 2) return '';
        const c = code.toUpperCase();
        // Scotland uses non-standard "SC" — map to the Scotland flag emoji
        if (c === 'SC') return '\uD83C\uDFF4\uDB40\uDC67\uDB40\uDC62\uDB40\uDC73\uDB40\uDC63\uDB40\uDC74\uDB40\uDC7F';
        // Standard: convert each letter to regional indicator symbol
        return String.fromCodePoint(
            0x1F1E6 + c.charCodeAt(0) - 65,
            0x1F1E6 + c.charCodeAt(1) - 65
        );
    }

    // v118: Format timestamp as relative date string
    function formatRelativeDate(dateStr) {
        const now = new Date();
        const date = new Date(dateStr);
        const diffMs = now - date;
        const diffMin = Math.floor(diffMs / 60000);
        const diffHr = Math.floor(diffMs / 3600000);
        const diffDay = Math.floor(diffMs / 86400000);

        if (diffMin < 60) return 'Just now';
        if (diffHr < 24) return diffHr + 'h ago';
        if (diffDay < 7) return diffDay + 'd ago';
        const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        return months[date.getMonth()] + ' ' + date.getDate();
    }

    function updateScoreboardNames() {
        const myName = localStorage.getItem('curling_username') || null;
        const myCountry = localStorage.getItem('curling_country') || '';
        const oppInfo = gameState.opponentInfo;
        const myTeam = gameState.myTeam;

        const redNameEl = document.getElementById('red-player-name');
        const yellowNameEl = document.getElementById('yellow-player-name');

        if (!gameState.onlineMode) {
            // Clear names for local play
            redNameEl.textContent = '';
            yellowNameEl.textContent = '';
            return;
        }

        const myFlag = countryToFlag(myCountry);
        const oppFlag = countryToFlag(oppInfo ? oppInfo.country : '');
        const myLabel = myFlag + (myName ? ' ' + myName + ' (you)' : ' You');
        const oppLabel = oppFlag + (oppInfo ? ' ' + oppInfo.username : ' Guest');

        const myEl = myTeam === TEAMS.RED ? redNameEl : yellowNameEl;
        const oppEl = myTeam === TEAMS.RED ? yellowNameEl : redNameEl;
        myEl.textContent = myLabel;

        // v128/v130: green/gray presence dot for every online game
        if (oppInfo || gameState.isAsync) {
            const dotColor = gameState.opponentConnected ? '#4caf50' : '#888';
            oppEl.innerHTML = '<span class="presence-dot" style="background:' + dotColor + '"></span>' + oppLabel;
        } else {
            oppEl.textContent = oppLabel;
        }
    }

    function showOpponentStartInfo(opponent) {
        const nameLabel = document.getElementById('opponent-name-label');
        const rankBadge = document.getElementById('opponent-rank-badge');
        const bar = document.getElementById('opponent-info-bar');

        if (!opponent) {
            nameLabel.textContent = 'Guest';
            rankBadge.style.display = 'none';
            bar.style.display = 'flex';
            return;
        }

        const flag = countryToFlag(opponent.country || '');
        nameLabel.textContent = flag + (flag ? ' ' : '') + opponent.username;
        if (opponent.rank) {
            rankBadge.textContent = opponent.rank.name;
            rankBadge.style.background = opponent.rank.color;
            rankBadge.style.display = 'inline-block';
        } else {
            rankBadge.style.display = 'none';
        }
        bar.style.display = 'flex';
    }

    function showMatchupOnGameOver() {
        const info = document.getElementById('matchup-info');
        if (!gameState.onlineMode) {
            info.style.display = 'none';
            return;
        }

        const myName = localStorage.getItem('curling_username') || 'You';
        const myCountry = localStorage.getItem('curling_country') || '';
        const oppInfo = gameState.opponentInfo;
        const oppName = oppInfo ? oppInfo.username : 'Guest';
        const myFlag = countryToFlag(myCountry);
        const oppFlag = countryToFlag(oppInfo ? oppInfo.country : '');

        let html = `<span style="color:#fff">${myFlag} ${myName}</span> <span>vs</span> <span style="color:#fff">${oppFlag} ${oppName}</span>`;
        if (oppInfo && oppInfo.rank) {
            html += ` <span class="rank-badge" style="background:${oppInfo.rank.color}">${oppInfo.rank.name}</span>`;
        }
        info.innerHTML = html;
        info.style.display = 'flex';
    }

    // --------------------------------------------------------
    // FRIENDS SYSTEM
    // --------------------------------------------------------
    let friendsList = [];
    let pendingRequests = { incoming: [], outgoing: [] };

    function renderFriendsList(friends) {
        friendsList = friends;
        const container = document.getElementById('friends-list');
        const emptyMsg = document.getElementById('friends-list-empty');

        if (friends.length === 0) {
            container.innerHTML = '';
            emptyMsg.style.display = 'block';
            return;
        }
        emptyMsg.style.display = 'none';

        const statusOrder = { online: 0, in_game: 1, offline: 2 };
        friends.sort((a, b) => (statusOrder[a.status] || 2) - (statusOrder[b.status] || 2));

        container.innerHTML = friends.map(f => {
            const statusLabel = f.status === 'in_game' ? 'In Game' : f.status === 'online' ? 'Online' : 'Offline';
            const canInvite = f.status === 'online';
            const rankHtml = f.rank ? `<span class="rank-badge friend-rank" style="background:${f.rank.color}">${f.rank.name}</span>` : '';
            return `<div class="friend-item" data-user-id="${f.userId}">
                <div class="friend-status-dot ${f.status}"></div>
                <span class="friend-name">${f.username}</span>
                ${rankHtml}
                <span class="friend-status-text">${statusLabel}</span>
                <button class="friend-invite-btn" data-user-id="${f.userId}" ${canInvite ? '' : 'disabled'}>${canInvite ? 'Invite' : statusLabel}</button>
                <button class="friend-remove-btn" data-user-id="${f.userId}" title="Remove friend">\u2715</button>
            </div>`;
        }).join('');

        container.querySelectorAll('.friend-invite-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const userId = parseInt(btn.dataset.userId);
                CurlingNetwork.sendGameInvite(userId);
                btn.textContent = 'Sent';
                btn.disabled = true;
            });
        });

        container.querySelectorAll('.friend-remove-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const userId = parseInt(btn.dataset.userId);
                CurlingNetwork.removeFriend(userId);
            });
        });
    }

    // v117: Leaderboard rendering
    function renderLeaderboard(players) {
        const container = document.getElementById('leaderboard-list');

        if (players.length === 0) {
            container.innerHTML = '<p style="color:#888;font-size:13px;text-align:center;">No players found</p>';
            return;
        }

        container.innerHTML = players.map((p, i) => {
            const pos = i + 1;
            const posClass = pos <= 3 ? `podium-${pos}` : '';
            const selfClass = p.isSelf ? 'leaderboard-self' : '';
            const country = p.country ? countryToFlag(p.country) + ' ' : '';
            const record = `${p.wins}W ${p.losses}L`;
            const badgeTextColor = (p.rank.color === '#ffd54f' || p.rank.color === '#e0e0e0') ? '#333' : '#fff';

            let actionHtml = '';
            if (p.isSelf) {
                actionHtml = '<span class="lb-you">You</span>';
            } else if (p.friendStatus === 'accepted') {
                actionHtml = '<button class="lobby-btn lb-action-btn" disabled>Friends</button>';
            } else if (p.friendStatus === 'pending') {
                actionHtml = '<button class="lobby-btn lb-action-btn" disabled>Pending</button>';
            } else {
                actionHtml = `<button class="lobby-btn lb-action-btn lb-add-btn" data-username="${p.username}">Add</button>`;
            }

            return `<div class="leaderboard-row ${selfClass} ${posClass}">
                <span class="lb-pos">${pos}</span>
                <span class="lb-name">${country}${p.username}</span>
                <span class="rank-badge" style="background:${p.rank.color};color:${badgeTextColor}">${p.rank.name}</span>
                <span class="lb-rating">${p.rating}</span>
                <span class="lb-record">${record}</span>
                ${actionHtml}
            </div>`;
        }).join('');

        // Wire up Add Friend buttons
        container.querySelectorAll('.lb-add-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                CurlingNetwork.sendFriendRequest(btn.dataset.username);
                btn.textContent = 'Sent';
                btn.disabled = true;
            });
        });
    }

    // v118: Match History rendering
    function renderMatchHistory(games) {
        const container = document.getElementById('history-list');
        if (games.length === 0) {
            container.innerHTML = '<p style="color:#888;font-size:13px;text-align:center;">No matches yet</p>';
            return;
        }
        container.innerHTML = games.map(g => {
            const resultClass = g.result;
            const resultLabel = g.result === 'win' ? 'W' : g.result === 'loss' ? 'L' : 'D';
            const badgeColor = g.oppRank.color;
            const badgeText = (badgeColor === '#ffd54f' || badgeColor === '#e0e0e0') ? '#333' : '#fff';
            const dateStr = formatRelativeDate(g.playedAt);

            return `<div class="history-row history-${resultClass}">
                <span class="history-result ${resultClass}">${resultLabel}</span>
                <span class="history-opp">${g.oppUsername}
                    <span class="rank-badge" style="background:${badgeColor};color:${badgeText}">${g.oppRank.name}</span>
                </span>
                <span class="history-score">${g.myScore} - ${g.oppScore}</span>
                <span class="history-ends">${g.ends} ends</span>
                <span class="history-date">${dateStr}</span>
            </div>`;
        }).join('');
    }

    // v120: Render Best Shot of the Week list
    function renderBestShots(shots) {
        const container = document.getElementById('best-shots-list');
        const weekLabel = document.getElementById('best-shots-week-label');

        // Show current week range
        const now = new Date();
        const dayOfWeek = now.getDay(); // 0=Sun
        const mondayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
        const monday = new Date(now);
        monday.setDate(now.getDate() + mondayOffset);
        const sunday = new Date(monday);
        sunday.setDate(monday.getDate() + 6);
        const fmt = d => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        weekLabel.textContent = fmt(monday) + ' – ' + fmt(sunday);

        if (!shots || shots.length === 0) {
            container.innerHTML = '<p style="color:#888;font-size:13px;text-align:center;">No shots submitted this week</p>';
            return;
        }

        const myUsername = localStorage.getItem('curling_username');

        container.innerHTML = shots.map((shot, i) => {
            const rank = i + 1;
            const rankClass = rank <= 3 ? ' bs-rank-' + rank : '';
            const badgeColor = shot.rank ? shot.rank.color : '#888';
            const badgeText = (badgeColor === '#ffd54f' || badgeColor === '#e0e0e0') ? '#333' : '#fff';
            const badgeName = shot.rank ? shot.rank.name : '';
            const isOwn = shot.username === myUsername;
            const votedClass = shot.hasVoted ? ' voted' : '';
            const voteDisabled = (isOwn || shot.hasVoted) ? ' disabled' : '';

            return `<div class="best-shot-row">
                <span class="bs-rank${rankClass}">#${rank}</span>
                <span class="bs-name">${shot.username}
                    <span class="rank-badge" style="background:${badgeColor};color:${badgeText}">${badgeName}</span>
                </span>
                <span class="bs-votes">${shot.voteCount}\u2B50</span>
                <button class="bs-play-btn" data-shot-index="${i}">\u25B6 Play</button>
                <button class="bs-vote-btn${votedClass}" data-shot-id="${shot.id}"${voteDisabled}>${shot.hasVoted ? 'Voted' : 'Vote'}</button>
            </div>`;
        }).join('');

        // Wire up Play buttons
        container.querySelectorAll('.bs-play-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const idx = parseInt(btn.dataset.shotIndex);
                if (shots[idx]) playBestShot(shots[idx]);
            });
        });

        // Wire up Vote buttons
        container.querySelectorAll('.bs-vote-btn').forEach(btn => {
            if (btn.disabled) return;
            btn.addEventListener('click', () => {
                const shotId = parseInt(btn.dataset.shotId);
                CurlingNetwork.sendVoteShot(shotId);
                btn.textContent = 'Voted';
                btn.classList.add('voted');
                btn.disabled = true;
                // Optimistically increment the vote count display
                const row = btn.closest('.best-shot-row');
                const votesEl = row.querySelector('.bs-votes');
                const currentCount = parseInt(votesEl.textContent) || 0;
                votesEl.textContent = (currentCount + 1) + '\u2B50';
            });
        });
    }

    // v126: Update welcome screen Online button badge
    function updateWelcomeBadge(count) {
        const el = document.getElementById('welcome-online-badge');
        if (!el) return;
        if (count > 0) {
            el.textContent = count;
            el.style.display = 'inline-block';
        } else {
            el.style.display = 'none';
        }
        // v129: Update PWA app icon badge (home screen installs)
        if ('setAppBadge' in navigator) {
            if (count > 0) {
                navigator.setAppBadge(count).catch(() => {});
            } else {
                navigator.clearAppBadge().catch(() => {});
            }
        }
    }

    // v126: Show cached turn count on welcome screen immediately
    (function() {
        const cached = parseInt(localStorage.getItem('curling_my_turn_count'), 10);
        if (cached > 0) updateWelcomeBadge(cached);
    })();

    // v123: Render My Games list
    function renderMyGames(games) {
        const container = document.getElementById('my-games-list');
        const emptyMsg = document.getElementById('my-games-empty');
        const badge = document.getElementById('my-games-badge');

        if (!games || games.length === 0) {
            container.innerHTML = '';
            emptyMsg.style.display = 'block';
            badge.style.display = 'none';
            return;
        }
        emptyMsg.style.display = 'none';

        // v127b: Badge counts my-turn games + pending invites
        const myTurnCount = games.filter(g => g.isMyTurn && !g.isWaiting).length;
        const pendingInviteCount = games.filter(g => g.isPendingInvite).length;
        const badgeCount = myTurnCount + pendingInviteCount;
        if (badgeCount > 0) {
            badge.textContent = badgeCount;
            badge.style.display = 'inline';
        } else {
            badge.style.display = 'none';
        }

        function timeAgo(dateStr) {
            if (!dateStr) return '';
            const diff = Date.now() - new Date(dateStr).getTime();
            const mins = Math.floor(diff / 60000);
            if (mins < 1) return 'just now';
            if (mins < 60) return mins + 'm ago';
            const hrs = Math.floor(mins / 60);
            if (hrs < 24) return hrs + 'h ago';
            const days = Math.floor(hrs / 24);
            return days + 'd ago';
        }

        container.innerHTML = games.map(game => {
            // v127b: Pending invite card (someone invited me)
            if (game.isPendingInvite) {
                const rankBadge = game.opponentRank
                    ? `<span class="rank-badge" style="background:${game.opponentRank.color};color:${(game.opponentRank.color === '#ffd54f' || game.opponentRank.color === '#e0e0e0') ? '#333' : '#fff'}">${game.opponentRank.name}</span>`
                    : '';
                return `<div class="my-game-card pending-invite-card" data-code="${game.gameCode}">
                    <div class="game-card-left">
                        <div class="opponent-name">\u{1F4EC} ${game.opponentName || 'Someone'} ${rankBadge}</div>
                        <div class="game-score">${game.totalEnds || 4} ends \u2022 Invited you!</div>
                    </div>
                    <button class="invite-accept-btn" data-code="${game.gameCode}">Accept</button>
                    <button class="invite-deny-btn" data-code="${game.gameCode}">Deny</button>
                </div>`;
            }

            const oppName = game.opponentName || (game.invitedUsername ? 'Invited: ' + game.invitedUsername : 'Waiting...');
            const rankBadge = game.opponentRank
                ? `<span class="rank-badge" style="background:${game.opponentRank.color};color:${(game.opponentRank.color === '#ffd54f' || game.opponentRank.color === '#e0e0e0') ? '#333' : '#fff'}">${game.opponentRank.name}</span>`
                : '';
            const score = `${game.redScore || 0} - ${game.yellowScore || 0}`;
            const endInfo = `End ${game.currentEnd || 1}/${game.totalEnds || 4}`;
            const lastMove = timeAgo(game.lastMoveAt);

            let statusClass, statusText;
            if (game.isWaiting) {
                statusClass = 'needs-opponent';
                statusText = 'Share Code';
            } else if (game.isMyTurn) {
                statusClass = 'your-turn';
                statusText = 'Your Turn';
            } else {
                statusClass = 'waiting';
                statusText = 'Waiting...';
            }

            return `<div class="my-game-card" data-code="${game.gameCode}">
                <div class="game-card-left">
                    <div class="opponent-name">${game.opponentName && !game.isWaiting ? '<span class="presence-dot" style="background:' + (game.opponentOnline ? '#4caf50' : '#888') + '"></span>' : ''}${oppName} ${rankBadge}</div>
                    <div class="game-score">${score} \u2022 ${endInfo}</div>
                    ${lastMove ? `<div class="game-time">${lastMove}</div>` : ''}
                </div>
                ${game.isWaiting ? `<button class="invite-friend-card-btn" data-code="${game.gameCode}">Invite</button>` : ''}
                <span class="turn-badge ${statusClass}">${statusText}</span>
                <button class="${game.isWaiting ? 'cancel-btn' : 'forfeit-btn'}" data-code="${game.gameCode}" title="${game.isWaiting ? 'Cancel' : 'Forfeit'}">X</button>
            </div>`;
        }).join('');

        // v127b: Wire up accept/deny buttons on pending invite cards
        container.querySelectorAll('.invite-accept-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const code = btn.dataset.code;
                CurlingNetwork.sendJoinAsyncGame(code);
                btn.textContent = 'Joining...';
                btn.disabled = true;
            });
        });
        container.querySelectorAll('.invite-deny-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const code = btn.dataset.code;
                CurlingNetwork.sendDeclineInvite(code);
                btn.closest('.my-game-card').remove();
                if (container.children.length === 0) {
                    emptyMsg.style.display = 'block';
                    badge.style.display = 'none';
                }
            });
        });

        // Wire up game card clicks
        container.querySelectorAll('.my-game-card').forEach(card => {
            card.addEventListener('click', (e) => {
                if (e.target.classList.contains('forfeit-btn') || e.target.classList.contains('cancel-btn')) return;
                if (e.target.classList.contains('invite-accept-btn') || e.target.classList.contains('invite-deny-btn')) return;
                if (card.classList.contains('pending-invite-card')) return; // skip click-to-play for invites
                const code = card.dataset.code;
                const game = games.find(g => g.gameCode === code);
                if (game && game.isWaiting) {
                    // Show/copy the code for sharing
                    const shareText = `Join my Online Curling game! Code: ${code}\n${window.location.origin}?join=${code}`;
                    if (navigator.share) {
                        navigator.share({ title: 'Online Curling', text: shareText }).catch(() => {});
                    } else if (navigator.clipboard) {
                        navigator.clipboard.writeText(shareText).then(() => {
                            card.querySelector('.turn-badge').textContent = 'Copied!';
                            setTimeout(() => { card.querySelector('.turn-badge').textContent = 'Share Code'; }, 2000);
                        });
                    }
                } else {
                    CurlingNetwork.sendResumeGame(code);
                }
            });
        });

        // Wire up forfeit buttons (active games only — affects record)
        container.querySelectorAll('.forfeit-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const code = btn.dataset.code;
                if (confirm('Forfeit this game? Your opponent will win.')) {
                    CurlingNetwork.sendForfeitGame(code);
                    btn.closest('.my-game-card').remove();
                    if (container.children.length === 0) {
                        emptyMsg.style.display = 'block';
                        badge.style.display = 'none';
                    }
                }
            });
        });

        // v125b: Wire up cancel buttons (waiting games — no record impact)
        container.querySelectorAll('.cancel-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const code = btn.dataset.code;
                if (confirm('Cancel this game?')) {
                    CurlingNetwork.sendCancelGame(code);
                    btn.closest('.my-game-card').remove();
                    if (container.children.length === 0) {
                        emptyMsg.style.display = 'block';
                        badge.style.display = 'none';
                    }
                }
            });
        });

        // v124: Wire up invite friend buttons on waiting game cards
        container.querySelectorAll('.invite-friend-card-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                openFriendPicker(btn.dataset.code);
            });
        });
    }

    function renderPendingRequests(incoming, outgoing) {
        pendingRequests = { incoming, outgoing };
        const section = document.getElementById('friend-requests-section');
        const container = document.getElementById('friend-requests-list');

        if (incoming.length === 0 && outgoing.length === 0) {
            section.style.display = 'none';
            updateFriendsBadge(0);
            return;
        }
        section.style.display = 'block';

        let html = '';
        incoming.forEach(req => {
            html += `<div class="friend-request-item">
                <span class="request-name">${req.username}</span>
                <button class="request-accept-btn" data-user-id="${req.id}">Accept</button>
                <button class="request-deny-btn" data-user-id="${req.id}">Deny</button>
            </div>`;
        });
        outgoing.forEach(req => {
            html += `<div class="friend-request-item">
                <span class="request-name">${req.username}</span>
                <span style="color:#888;font-size:11px;">Pending</span>
            </div>`;
        });
        container.innerHTML = html;

        container.querySelectorAll('.request-accept-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                CurlingNetwork.acceptFriendRequest(parseInt(btn.dataset.userId));
            });
        });
        container.querySelectorAll('.request-deny-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                CurlingNetwork.denyFriendRequest(parseInt(btn.dataset.userId));
            });
        });

        updateFriendsBadge(incoming.length);
    }

    function updateFriendsBadge(count) {
        const btn = document.getElementById('lobby-friends');
        let badge = btn.querySelector('.friend-notification-badge');
        if (count > 0) {
            if (!badge) {
                badge = document.createElement('span');
                badge.className = 'friend-notification-badge';
                btn.appendChild(badge);
            }
            badge.textContent = count;
        } else if (badge) {
            badge.remove();
        }
    }

    function showGameInvite(inviteId, fromUsername, fromRank, gameCode) {
        const overlay = document.getElementById('game-invite-overlay');
        let text = gameCode
            ? fromUsername + ' invited you to an async game!'
            : fromUsername + ' wants to play!';
        if (fromRank) {
            text = `<span class="rank-badge" style="background:${fromRank.color}">${fromRank.name}</span> ${text}`;
        }
        document.getElementById('invite-from-text').innerHTML = text;
        document.getElementById('invite-accept-btn').dataset.inviteId = inviteId;
        document.getElementById('invite-deny-btn').dataset.inviteId = inviteId;
        overlay.style.display = 'block';
    }

    function hideGameInvite() {
        document.getElementById('game-invite-overlay').style.display = 'none';
    }

    // v125: Lobby toast notifications
    function showLobbyToast(message) {
        const container = document.getElementById('lobby-toast-container');
        if (!container) return;
        const toast = document.createElement('div');
        toast.className = 'lobby-toast';
        toast.textContent = message;
        container.appendChild(toast);
        setTimeout(() => { toast.remove(); }, 3000);
    }

    // v124: Friend picker for async game invites
    let _friendPickerGameCode = null; // v126d: track open picker for re-render

    function openFriendPicker(gameCode) {
        const overlay = document.getElementById('friend-picker-overlay');
        const list = document.getElementById('friend-picker-list');
        _friendPickerGameCode = gameCode;

        // Show cached list immediately if available, otherwise loading state
        if (friendsList.length > 0) {
            renderFriendPicker(friendsList, gameCode);
        } else {
            list.innerHTML = '<p style="color:#aaa;font-size:13px;text-align:center;">Loading friends...</p>';
        }
        overlay.style.display = 'flex';

        // Always refresh — response will re-render the picker via onFriendsList
        CurlingNetwork.getFriendsList();
    }

    function renderFriendPicker(friends, gameCode) {
        const list = document.getElementById('friend-picker-list');
        if (friends.length === 0) {
            list.innerHTML = '<p style="color:#888;font-size:13px;text-align:center;">No friends yet. Add friends first!</p>';
            return;
        }
        const statusOrder = { online: 0, in_game: 1, offline: 2 };
        const sorted = [...friends].sort((a, b) => (statusOrder[a.status] || 2) - (statusOrder[b.status] || 2));

        list.innerHTML = sorted.map(f => {
            const statusLabel = f.status === 'in_game' ? 'In Game' : f.status === 'online' ? 'Online' : 'Offline';
            const rankHtml = f.rank ? `<span class="rank-badge friend-rank" style="background:${f.rank.color}">${f.rank.name}</span>` : '';
            return `<div class="friend-picker-item">
                <div class="friend-status-dot ${f.status}"></div>
                <span class="friend-name">${f.username}</span>
                ${rankHtml}
                <span class="friend-status-text">${statusLabel}</span>
                <button class="friend-picker-invite-btn lobby-btn" data-user-id="${f.userId}">Invite</button>
            </div>`;
        }).join('');

        list.querySelectorAll('.friend-picker-invite-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                CurlingNetwork.sendGameInvite(parseInt(btn.dataset.userId), gameCode);
                btn.textContent = 'Sent!';
                btn.disabled = true;
            });
        });
    }

    function closeFriendPicker() {
        document.getElementById('friend-picker-overlay').style.display = 'none';
        _friendPickerGameCode = null;
    }

    // ---- QUICK CHAT ----
    function showChatToast(text, from) {
        const container = document.getElementById('chat-toast-container');
        const toast = document.createElement('div');
        toast.className = 'chat-toast';
        toast.innerHTML = '<span class="chat-from">' + from + ':</span>' + text;
        container.appendChild(toast);
        setTimeout(() => { toast.remove(); }, 3000);
    }

    // Chat button toggle
    const chatBtn = document.getElementById('chat-btn');
    const chatPopup = document.getElementById('chat-popup');
    chatBtn.addEventListener('click', () => {
        chatPopup.style.display = chatPopup.style.display === 'none' ? 'flex' : 'none';
    });
    document.addEventListener('click', (e) => {
        if (!chatBtn.contains(e.target) && !chatPopup.contains(e.target)) chatPopup.style.display = 'none';
    });

    // Replay last shot button
    document.getElementById('replay-btn').addEventListener('click', () => {
        replayLastShot();
    });

    document.getElementById('skip-replay-btn').addEventListener('click', () => {
        skipReplay();
    });

    // v120: Submit shot for Best Shot of the Week
    document.getElementById('submit-shot-btn').addEventListener('click', () => {
        nominateLastShot();
    });
    document.getElementById('gameover-nominate').addEventListener('click', nominateLastShot);
    document.getElementById('gameover-replay').addEventListener('click', () => {
        document.getElementById('game-over-screen').style.display = 'none';
        replayLastShot(); // the game-over screen comes back when it ends
    });

    // Preset message buttons
    document.querySelectorAll('.chat-preset').forEach(btn => {
        btn.addEventListener('click', () => {
            const text = btn.textContent;
            CurlingNetwork.sendChatMessage(text);
            const username = localStorage.getItem('curling_username') || 'You';
            showChatToast(text, username);
            chatPopup.style.display = 'none';
        });
    });

    // ---- TUTORIAL ----
    const tutorialSteps = [
        { text: 'Adjust the Aim slider to angle your shot left or right.', target: 'aim-slider' },
        { text: 'Set Weight to control power \u2014 from a soft Guard to a hard Takeout.', target: 'weight-slider' },
        { text: 'Choose spin direction \u2014 the stone curls that way on the ice.', target: 'spin-direction' },
        { text: 'Tap THROW to deliver your stone!', target: 'throw-btn' },
        { text: 'Hold SWEEP during delivery to straighten and extend the shot.', target: 'sweep-toggle-btn' },
    ];
    let tutorialStep = 0;

    function checkTutorial() {
        if (localStorage.getItem('curling_tutorial_done')) return;
        tutorialStep = 0;
        showTutorialStep(0);
    }

    function showTutorialStep(n) {
        const overlay = document.getElementById('tutorial-overlay');
        const text = document.getElementById('tutorial-text');
        const counter = document.getElementById('tutorial-step-counter');
        const nextBtn = document.getElementById('tutorial-next');

        // Remove previous highlight
        document.querySelectorAll('.tutorial-highlight').forEach(el => el.classList.remove('tutorial-highlight'));

        if (n >= tutorialSteps.length) {
            overlay.style.display = 'none';
            localStorage.setItem('curling_tutorial_done', '1');
            return;
        }

        const step = tutorialSteps[n];
        overlay.style.display = 'flex';
        text.textContent = step.text;
        counter.textContent = (n + 1) + ' / ' + tutorialSteps.length;
        nextBtn.textContent = n === tutorialSteps.length - 1 ? 'Got it!' : 'Next';

        const target = document.getElementById(step.target);
        if (target) target.classList.add('tutorial-highlight');
    }

    document.getElementById('tutorial-next').addEventListener('click', () => {
        tutorialStep++;
        showTutorialStep(tutorialStep);
    });

    document.getElementById('tutorial-skip').addEventListener('click', () => {
        document.getElementById('tutorial-overlay').style.display = 'none';
        document.querySelectorAll('.tutorial-highlight').forEach(el => el.classList.remove('tutorial-highlight'));
        localStorage.setItem('curling_tutorial_done', '1');
    });

    function animateOpponentSliders(aim, weight, spinDir, spinAmount, callback) {
        if (spinDir >= 0) {
            document.getElementById('spin-cw').classList.add('active');
            document.getElementById('spin-ccw').classList.remove('active');
            document.getElementById('spin-value').textContent = 'In-turn';
        } else {
            document.getElementById('spin-ccw').classList.add('active');
            document.getElementById('spin-cw').classList.remove('active');
            document.getElementById('spin-value').textContent = 'Out-turn';
        }

        const aimSlider = document.getElementById('aim-slider');
        const weightSlider = document.getElementById('weight-slider');
        const spinAmountSlider = document.getElementById('spin-amount-slider');

        const duration = 400;
        const startTime = performance.now();
        const startAim = parseFloat(aimSlider.value);
        const startWeight = parseFloat(weightSlider.value);
        const startSpin = parseFloat(spinAmountSlider.value);

        function tick(now) {
            const t = Math.min(1, (now - startTime) / duration);
            const ease = t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t;

            aimSlider.value = startAim + (aim - startAim) * ease;
            weightSlider.value = startWeight + (weight - startWeight) * ease;
            spinAmountSlider.value = startSpin + (spinAmount - startSpin) * ease;

            document.getElementById('aim-value').textContent = parseFloat(aimSlider.value).toFixed(1) + '\u00B0';
            document.getElementById('weight-value').textContent = CurlingPhysics.weightLabel(parseFloat(weightSlider.value));
            document.getElementById('spin-amount-value').textContent = parseFloat(spinAmountSlider.value).toFixed(1);

            if (t < 1) {
                requestAnimationFrame(tick);
            } else {
                if (callback) callback();
            }
        }
        requestAnimationFrame(tick);
    }

    function setupOnlineHandlers() {
        // ============================================================
        // v130: SNAPSHOT-DRIVEN ONLINE HANDLERS
        // The server owns the game. Every recovery path (reconnect, tab
        // return, sync, missed result, rejected throw) applies the server's
        // snapshot through applyServerSnapshot(). Nothing is guessed locally.
        // ============================================================
        let enteredGameAt = 0;

        function enterOnlineGameUI() {
            enteredGameAt = Date.now();
            hideDisconnectOverlay();
            dismissWelcome();
            hideLobbyScreen();
            document.getElementById('game-over-screen').style.display = 'none';
            const wb = document.getElementById('welcome-back-overlay');
            if (wb) wb.style.display = 'none';
            SeatTaken.hide();
            showOnlineTeamBadge();
            updateScoreboardNames();
            document.getElementById('chat-btn').style.display = '';
            document.getElementById('sync-btn').style.display = '';
            updateModeUI();
            if (localStorage.getItem('curling_token')) CurlingNetwork.sendGetMyGames();
        }

        CurlingNetwork.onGameStart(({ yourTeam, opponent, totalEnds, isAsync, roomCode, opponentOnline, gameState: snap }) => {
            const wasInThisGame = gameState.onlineMode && gameState.roomCode === roomCode && !!gameState.myTeam;
            LocalGame.park();
            gameState.myTeam = yourTeam;
            gameState.onlineMode = true;
            gameState.botMode = false;
            gameState.isAsync = !!isAsync;
            gameState.roomCode = roomCode || CurlingNetwork.getRoomCode();
            gameState.opponentInfo = opponent;
            gameState.opponentConnected = opponentOnline !== false; // v128

            const begin = () => {
                hideLobbyScreen();
                resetGame();
                if (totalEnds) gameState.totalEnds = totalEnds;
                enterOnlineGameUI();
                if (snap) applyServerSnapshot(snap, { force: true });
                else { updateUI(); setupTurnControls(); }
            };

            if (wasInThisGame) { begin(); return; } // rematch: no intro panel
            // Brief "starting" panel
            showLobbyPanel('lobby-starting-panel');
            showOpponentStartInfo(opponent);
            const teamLabel = document.getElementById('your-team-label');
            teamLabel.textContent = yourTeam === 'red' ? 'Red' : 'Yellow';
            teamLabel.style.color = yourTeam === 'red' ? '#e53935' : '#fdd835';
            setTimeout(begin, 1500);
        });

        // Opponent started a throw — server is simulating physics
        CurlingNetwork.onOpponentThrowStarted((data) => {
            if (!gameState.onlineMode) return; // v132: we just left this game
            console.log('[OPP-THROW-STARTED] seq=' + data.seq);

            // Cancel any in-progress replay (restores real board first)
            if (gameState.isReplaying && gameState._replayRestore) {
                gameState._replayRestore();
            }
            const endOverlay = document.getElementById('end-summary-overlay');
            if (endOverlay && endOverlay.style.display !== 'none') endOverlay.style.display = 'none';
            if (typeof data.seq === 'number') gameState._lastSeq = Math.max(gameState._lastSeq, data.seq);

            gameState._opponentThrowPending = true;
            gameState._myThrowInFlight = false;
            document.getElementById('throw-btn').disabled = true;
            document.getElementById('throw-btn').style.display = 'none';

            // Start from the server's pre-throw board so stone indices line up
            // with sync_positions exactly.
            if (Array.isArray(data.preThrowStones)) {
                gameState.stones = data.preThrowStones.map(s => {
                    const st = createStone(s.team, s.x, s.y, 0, 0, 0);
                    st.active = true;
                    return st;
                });
            }
            const opponentTeam = gameState.myTeam === TEAMS.RED ? TEAMS.YELLOW : TEAMS.RED;
            gameState.currentTeam = opponentTeam;

            if (data.throwParams) {
                const tp = data.throwParams;
                const stoneSpeed = CurlingPhysics.weightToSpeed(tp.weight);
                const aimRad = tp.aim * Math.PI / 180;
                const startX = 0;
                const startY = P.hack + 1.0;
                const vx = stoneSpeed * Math.sin(aimRad);
                const vy = stoneSpeed * Math.cos(aimRad);
                const omega = CurlingPhysics.rotationsToAngularVelocity(tp.spinAmount, stoneSpeed) * tp.spinDir;
                const stone = createStone(opponentTeam, startX, startY, vx, vy, omega);
                stone.moving = true;
                gameState.stones.push(stone);
                gameState.deliveredStone = stone;
                stoneTrail = [{ x: startX, y: startY }];
                SplitWatch.start(tp.weight);
                VIEW.followStone = true;
            }

            gameState.phase = 'delivering'; // client-side prediction in gameLoop
            gameState.sweepLevel = 'none';
            gameState.isSweeping = false;
            document.getElementById('sweep-toggle-btn').style.display = 'none';
            updateUI();

            if (!document.hidden && data.throwParams) {
                const tp = data.throwParams;
                animateOpponentSliders(tp.aim, tp.weight, tp.spinDir, tp.spinAmount, () => { });
            }
        });

        // sync_positions — server correction for client-side prediction (~100ms)
        CurlingNetwork.onSyncPositions((data) => {
            if (gameState.isReplaying) return;
            if (!gameState._opponentThrowPending && !gameState._myThrowInFlight) return;
            if (typeof data.seq === 'number' && data.seq < gameState._lastSeq) return;
            if (!data.stones || data.stones.length === 0) return;

            // Index mismatch = we missed something; rebuild from the server's list
            if (gameState.stones.length !== data.stones.length) {
                gameState.stones = data.stones.map(s => createStone(s.team, s.x, s.y, 0, 0, 0));
            }
            for (let i = 0; i < data.stones.length; i++) {
                const serverStone = data.stones[i];
                const localStone = gameState.stones[i];
                localStone.x = serverStone.x;
                localStone.y = serverStone.y;
                localStone.angle = serverStone.angle;
                localStone.active = serverStone.active;
                localStone.moving = serverStone.moving;
            }
            const delivered = gameState.stones[gameState.stones.length - 1];
            if (delivered && delivered.moving) {
                gameState.deliveredStone = delivered;
                VIEW.followStone = true;
            }
            if (gameState.phase !== 'delivering') gameState.phase = 'delivering';
        });

        // opponent_sweep_change — show visual sweep feedback for opponent
        CurlingNetwork.onOpponentSweepChange((data) => {
            const btn = document.getElementById('sweep-toggle-btn');
            if (data.level === 'hard') {
                btn.classList.add('sweeping', 'opponent-sweeping');
                btn.innerText = "OPPONENT SWEEPING";
                btn.style.display = 'block';
            } else if (data.level === 'light') {
                btn.classList.add('sweeping', 'opponent-sweeping');
                btn.innerText = "OPPONENT (LIGHT)";
                btn.style.display = 'block';
            } else {
                btn.classList.remove('sweeping', 'opponent-sweeping');
                btn.innerText = "SWEEP";
                btn.style.display = 'none';
            }
        });

        // throw_result — server finished physics; final state for BOTH players
        CurlingNetwork.onThrowResult((data) => {
            if (!gameState.onlineMode) return; // v132: we just left this game
            console.log('[THROW_RESULT] seq=' + data.seq + ' stones=' + (data.stones ? data.stones.length : 0) +
                ' next=' + data.currentTeam + ' endComplete=' + data.endComplete + ' gameOver=' + data.gameOver);
            ConnStatus.ok();

            const snap = {
                seq: data.seq, epoch: data.epoch,
                phase: data.gameOver ? 'finished' : 'playing',
                mode: data.mode,
                currentTeam: data.currentTeam,
                settledStones: data.stones || [],
                redThrown: data.redThrown, yellowThrown: data.yellowThrown,
                currentEnd: data.currentEnd, totalEnds: data.totalEnds,
                redScore: data.redScore, yellowScore: data.yellowScore,
                hammer: data.hammer, endScores: data.endScores,
                throwInProgress: false,
                lastThrowParams: data.throwParams ? { ...data.throwParams, sweepTimeline: data.sweepTimeline || [] } : null,
                lastPreThrowStones: data.preThrowStones || null,
                lastThrowerTeam: data.throwerTeam,
                splitTime: data.splitTime,
            };
            if (!applyServerSnapshot(snap)) return;
            gameState._nomination = ''; // a new shot to nominate
            refreshShotTools();

            if (data.gameOver) return; // applyServerSnapshot showed the game-over screen

            if (data.endComplete) {
                const lastEndResult = (data.endScores && data.endScores.length > 0)
                    ? data.endScores[data.endScores.length - 1]
                    : { team: null, points: 0 };
                showEndSummary(data.currentEnd - 1, lastEndResult.team, lastEndResult.points, data.hammer);
                return;
            }

            document.getElementById('aim-slider').value = 0;
            document.getElementById('aim-value').textContent = '0.0°';
        });

        // Full snapshot on request (tab return, sync button, stuck throw, dup throw)
        CurlingNetwork.onState((data) => {
            if (!gameState.onlineMode) return;
            if (!data.inRoom) {
                // Server doesn't have us in the game (socket replaced, server
                // restarted, …) — take our seat back.
                console.log('[STATE] not in room on server — rejoining');
                CurlingNetwork.rejoin();
                return;
            }
            if (data.roomCode && gameState.roomCode && data.roomCode !== gameState.roomCode) return;
            const force = !!gameState._forceNextSnapshot;
            gameState._forceNextSnapshot = false;
            if (data.yourTeam) gameState.myTeam = data.yourTeam;
            if (typeof data.isAsync === 'boolean') gameState.isAsync = data.isAsync;
            applyServerSnapshot(data.gameState, { force });
            ConnStatus.ok();
        });

        // Pong after tab refocus / zombie check: connection is alive
        CurlingNetwork.onConnectionVerified(({ inRoom, seq, epoch } = {}) => {
            ConnStatus.ok();
            if (!gameState.onlineMode || !gameState.roomCode) return;
            if (!inRoom || inRoom !== gameState.roomCode) {
                console.log('[CONN_VERIFIED] server lost our seat — rejoining');
                CurlingNetwork.rejoin();
                return;
            }
            if (seq !== gameState._lastSeq || epoch !== gameState._lastEpoch) {
                CurlingNetwork.requestState();
            } else {
                setupTurnControls();
            }
        });

        CurlingNetwork.onThrowAck(() => {
            ConnStatus.ok();
        });

        // Server rejected our throw — its snapshot says what's actually true
        CurlingNetwork.onThrowRejected(({ reason, serverCurrentTeam, gameState: snap }) => {
            console.log('[THROW_REJECTED] reason=' + reason + ' server=' + serverCurrentTeam + ' local=' + gameState.currentTeam);
            DebugPanel.log('[THROW_REJECTED] ' + reason + ' server=' + serverCurrentTeam + ' local=' + gameState.currentTeam);
            gameState._myThrowInFlight = false;
            if (snap) {
                applyServerSnapshot(snap, { force: true });
            } else {
                gameState.phase = 'aiming';
                gameState.deliveredStone = null;
                VIEW.followStone = false;
                CurlingNetwork.requestState();
                updateUI();
                setupTurnControls();
            }
            if (reason === 'not_your_turn') showGameToast("Not your turn yet — synced with the server");
        });

        // Guest games only (signed-in games use opponent_presence)
        CurlingNetwork.onOpponentDisconnected(() => {
            if (gameState.isAsync) return;
            gameState.opponentConnected = false;
            updateScoreboardNames();
            showDisconnectOverlay();
        });

        CurlingNetwork.onOpponentReconnected(({ opponent }) => {
            gameState.opponentConnected = true;
            if (opponent) gameState.opponentInfo = opponent;
            updateScoreboardNames();
            hideDisconnectOverlay();
        });

        CurlingNetwork.onOpponentLeft(() => {
            console.log('[GAME] onOpponentLeft received');
            gameState.opponentConnected = false;
            hideDisconnectOverlay();
            clearOnlineMode('opponent-left');
            resetGame();
        });

        CurlingNetwork.onRematchRequested(() => {
            const rematchBtn = document.getElementById('rematch-btn');
            rematchBtn.textContent = 'Opponent wants rematch!';
        });

        // Legacy servers only (v130 servers send game_start for rematches)
        CurlingNetwork.onRematchAccepted(({ yourTeam, opponent, totalEnds }) => {
            gameState.myTeam = yourTeam;
            gameState.opponentInfo = opponent;
            document.getElementById('game-over-screen').style.display = 'none';
            resetGame();
            if (totalEnds) gameState.totalEnds = totalEnds;
            enterOnlineGameUI();
            CurlingNetwork.requestState();
        });

        CurlingNetwork.onRoomJoined(() => {
            // Game will start via onGameStart
        });

        CurlingNetwork.onRoomError(({ error, code }) => {
            const joinError = document.getElementById('join-error');
            if (error === 'Room not found') {
                joinError.textContent = 'This game room no longer exists. Ask your friend for a new link.';
            } else if (error === 'Room is full') {
                joinError.textContent = 'This game already has two players.';
            } else {
                joinError.textContent = error;
            }
            joinError.style.display = 'block';
            showLobbyPanel('lobby-join-panel');
        });

        CurlingNetwork.onQueueWaiting(() => {
            showLobbyPanel('lobby-queue-panel');
        });

        CurlingNetwork.onRoomExpired(() => {
            showLobbyPanel('lobby-menu');
        });

        // Rejoined our seat (after reconnect, app switch, reload, push tap, deploy)
        CurlingNetwork.onReconnected(({ yourTeam, gameState: serverState, opponent, isAsync, roomCode, opponentOnline }) => {
            console.log('[GAME] onReconnected: team=' + yourTeam + ' room=' + roomCode + ' seq=' + (serverState && serverState.seq));
            gameState._pendingAsyncResume = null;
            const switchingGames = gameState.roomCode && roomCode && gameState.roomCode !== roomCode;
            LocalGame.park();
            gameState.myTeam = yourTeam;
            gameState.onlineMode = true;
            gameState.botMode = false;
            gameState.opponentConnected = opponentOnline !== false;
            if (opponent) gameState.opponentInfo = opponent;
            gameState.isAsync = !!isAsync;
            if (roomCode) gameState.roomCode = roomCode;
            if (switchingGames) {
                document.getElementById('end-summary-overlay').style.display = 'none';
                gameState._nomination = '';
            }
            enterOnlineGameUI();
            _endOfEndStuckTimer = 0;
            if (serverState) applyServerSnapshot(serverState, { force: true });
            else { updateUI(); setupTurnControls(); }
            ConnStatus.ok('Back in the game');
        });

        CurlingNetwork.onDisconnect(() => {
            console.log('[GAME] onDisconnect — disabling throw button');
            document.getElementById('throw-btn').disabled = true;
            if (gameState.onlineMode) ConnStatus.show('Reconnecting…');
        });

        CurlingNetwork.onSocketReopened(({ inGame }) => {
            if (!inGame) ConnStatus.ok();
        });

        CurlingNetwork.onReconnectFailed(({ reason } = {}) => {
            console.log('[GAME] onReconnectFailed reason=' + reason);
            ConnStatus.ok();
            const wasOnline = gameState.onlineMode;
            gameState.onlineMode = false;
            gameState.myTeam = null;
            gameState.roomCode = null;
            gameState.isAsync = false;
            resetGame();
            hideDisconnectOverlay();
            SeatTaken.hide();
            document.getElementById('online-team-badge').style.display = 'none';
            document.getElementById('chat-btn').style.display = 'none';
            document.getElementById('sync-btn').style.display = 'none';
            updateModeUI();
            if (wasOnline && localStorage.getItem('curling_token')) {
                // Signed in → back to the lobby (game may be finished / not ours)
                showLobbyScreen();
                showLobbyPanel('lobby-my-games-panel');
                CurlingNetwork.sendGetMyGames();
                if (reason === 'not_found') showLobbyToast('That game has ended.');
            } else {
                showWelcome();
            }
        });

        // Another tab/device took this seat
        CurlingNetwork.onSeatTaken(() => {
            if (!gameState.onlineMode) return;
            SeatTaken.show();
        });

        // Live ⇄ async (player stepped away / both back)
        CurlingNetwork.onGameModeChanged(({ mode, reason, awayTeam, awayName }) => {
            if (!gameState.onlineMode) return;
            gameState.isAsync = mode === 'async';
            updateModeUI();
            if (mode === 'async' && awayTeam && awayTeam !== gameState.myTeam) {
                gameState.opponentConnected = false;
                updateScoreboardNames();
                showGameToast((awayName || 'Your opponent') + ' stepped away — this game moved to My Games. ' +
                    (isMyTurn() ? 'Take your turn; we\u2019ll notify them.' : 'We\u2019ll notify you when it\u2019s your turn.'), 6000);
            } else if (mode === 'live') {
                gameState.opponentConnected = true;
                updateScoreboardNames();
                // Not news to the player who just jumped in
                if (Date.now() - enteredGameAt > 5000) showGameToast('Both players are back — live game', 3000);
            }
        });

        // ---- LEADERBOARD HANDLER ----
        CurlingNetwork.onLeaderboard(({ players }) => {
            renderLeaderboard(players);
        });

        // ---- MATCH HISTORY HANDLER ----
        CurlingNetwork.onGameHistory(({ games }) => {
            renderMatchHistory(games);
        });

        // ---- FRIENDS & INVITE HANDLERS ----
        CurlingNetwork.onFriendsList(({ friends }) => {
            friendsList = friends || [];
            renderFriendsList(friendsList);
            // v126d: Re-render friend picker if it's open (fixes empty on first open)
            const pickerOverlay = document.getElementById('friend-picker-overlay');
            if (pickerOverlay && pickerOverlay.style.display !== 'none' && _friendPickerGameCode) {
                renderFriendPicker(friendsList, _friendPickerGameCode);
            }
        });

        CurlingNetwork.onPendingRequests(({ incoming, outgoing }) => {
            pendingRequests = { incoming: incoming || [], outgoing: outgoing || [] };
            renderPendingRequests(pendingRequests.incoming, pendingRequests.outgoing);
        });

        CurlingNetwork.onFriendRequestSent(() => {
            const successEl = document.getElementById('friend-add-success');
            successEl.textContent = 'Friend request sent!';
            successEl.style.display = 'block';
            document.getElementById('friend-add-error').style.display = 'none';
            document.getElementById('friend-username-input').value = '';
            setTimeout(() => { successEl.style.display = 'none'; }, 3000);
            CurlingNetwork.getPendingRequests();
        });

        CurlingNetwork.onFriendRequestReceived(({ fromUsername }) => {
            // Refresh pending requests to update badge and list
            CurlingNetwork.getPendingRequests();
        });

        CurlingNetwork.onFriendRequestAccepted(({ friendId, friendUsername }) => {
            // Refresh both lists
            CurlingNetwork.getFriendsList();
            CurlingNetwork.getPendingRequests();
        });

        CurlingNetwork.onFriendRequestDenied(() => {
            CurlingNetwork.getPendingRequests();
        });

        CurlingNetwork.onFriendRequestError(({ error }) => {
            const errEl = document.getElementById('friend-add-error');
            errEl.textContent = error;
            errEl.style.display = 'block';
            document.getElementById('friend-add-success').style.display = 'none';
            setTimeout(() => { errEl.style.display = 'none'; }, 4000);
        });

        CurlingNetwork.onFriendRemoved(({ friendId }) => {
            friendsList = friendsList.filter(f => f.userId !== friendId);
            renderFriendsList(friendsList);
        });

        CurlingNetwork.onFriendPresence(({ userId, status }) => {
            const friend = friendsList.find(f => f.userId === userId);
            if (friend) {
                friend.status = status;
                renderFriendsList(friendsList);
            }
        });

        CurlingNetwork.onGameInviteSent(({ toUsername }) => {
            showLobbyToast('Invite sent to ' + toUsername + '!');
        });

        CurlingNetwork.onGameInviteReceived(({ inviteId, fromUsername, fromRank, gameCode }) => {
            // v127b: For async game invites, refresh My Games instead of popup
            if (gameCode) {
                CurlingNetwork.sendGetMyGames();
                showLobbyToast(fromUsername + ' invited you to a game!');
                return;
            }
            showGameInvite(inviteId, fromUsername, fromRank, gameCode);
        });

        CurlingNetwork.onGameInviteError(({ error }) => {
            const errEl = document.getElementById('friend-add-error');
            errEl.textContent = error;
            errEl.style.display = 'block';
            setTimeout(() => { errEl.style.display = 'none'; }, 4000);
        });

        CurlingNetwork.onGameInviteDenied(({ toUsername }) => {
            // Opponent denied invite — could notify
        });

        CurlingNetwork.onGameInviteCancelled(() => {
            hideGameInvite();
        });

        // v127b: Refresh My Games after declining an invite
        CurlingNetwork.onInviteDeclined(() => {
            CurlingNetwork.sendGetMyGames();
        });

        // v127b: Notify creator when their invite is accepted
        CurlingNetwork.onInviteAccepted(({ username, gameCode }) => {
            showLobbyToast((username || 'Your opponent') + ' accepted your invite!');
            CurlingNetwork.sendGetMyGames();
        });

        // v128: Opponent online/offline status updates
        CurlingNetwork.onOpponentPresence(({ online }) => {
            // Update in-game scoreboard dot (v130: every online game)
            if (gameState.onlineMode) {
                const was = gameState.opponentConnected;
                gameState.opponentConnected = online;
                updateScoreboardNames();
                if (!gameState.isAsync && was !== online) {
                    const name = gameState.opponentInfo ? gameState.opponentInfo.username : 'Opponent';
                    showGameToast(online ? name + ' is back' : name + ' stepped away — we’ll notify them when it’s their turn', online ? 2500 : 4500);
                }
            }
            // Refresh My Games list if lobby is visible
            const myGamesPanel = document.getElementById('lobby-my-games-panel');
            if (myGamesPanel && myGamesPanel.style.display !== 'none') {
                CurlingNetwork.sendGetMyGames();
            }
        });

        // ---- BEST SHOTS (v120) ----
        CurlingNetwork.onBestShots(({ shots }) => {
            renderBestShots(shots || []);
        });

        CurlingNetwork.onShotSubmitResult(({ success, error }) => {
            gameState._nomination = success ? 'done' : '';
            refreshShotTools();
            showLobbyToast(success ? 'Nominated for Shot of the Week \u2B50' : (error || 'Could not nominate that shot'));
        });

        CurlingNetwork.onVoteShotResult(({ success, shotId, newVoteCount }) => {
            // Server confirmed vote — UI already updated optimistically
        });

        // ---- ASYNC MULTIPLAYER (v123) ----
        CurlingNetwork.onMyGames(({ games }) => {
            myGamesList = games || [];
            renderMyGames(myGamesList);
            renderGameSwitcher();
            // v127b: Badge counts my-turn games + pending invites
            const turnCount = (games || []).filter(g => g.isMyTurn && !g.isWaiting).length;
            const inviteCount = (games || []).filter(g => g.isPendingInvite).length;
            const totalBadge = turnCount + inviteCount;
            localStorage.setItem('curling_my_turn_count', totalBadge);
            updateWelcomeBadge(totalBadge);
        });

        CurlingNetwork.onAsyncGameCreated(({ code }) => {
            // Show the code for sharing
            document.getElementById('async-game-code').style.display = 'block';
            document.getElementById('async-code-text').textContent = code;
            document.getElementById('create-async-confirm').style.display = 'none';
            // v124: Show invite friend button
            const invBtn = document.getElementById('async-invite-friend-btn');
            if (invBtn) { invBtn.style.display = 'inline-block'; invBtn.dataset.gameCode = code; }
        });

        CurlingNetwork.onGameLeft(() => {
            // v132: exitGame() already switched the screen; just refresh the list
            if (!gameState.onlineMode) CurlingNetwork.sendGetMyGames();
        });

        CurlingNetwork.onGameForfeited(() => {
            // Our forfeit was confirmed — refresh My Games
            CurlingNetwork.sendGetMyGames();
        });

        CurlingNetwork.onOpponentForfeited(({ username }) => {
            // Opponent forfeited — show alert and return to lobby
            alert(username + ' forfeited. You win!');
            showLobbyScreen();
            showLobbyPanel('lobby-my-games-panel');
            CurlingNetwork.sendGetMyGames();
        });

        // ---- CHAT ----
        CurlingNetwork.onChatMessage((text, from) => {
            showChatToast(text, from);
        });

        // ---- AUTH HANDLERS ----
        CurlingNetwork.onAuthSuccess(({ token, username, rank }) => {
            localStorage.setItem('curling_token', token);
            localStorage.setItem('curling_username', username);
            localStorage.setItem('curling_has_account', '1');
            document.getElementById('user-info-bar').style.display = 'flex';
            document.getElementById('logged-in-as').textContent = username;
            // Show rank badge
            if (rank) {
                updateRankBadge(rank);
            }
            // Only show lobby UI if we're NOT in an active game.
            // During reconnect, token_login triggers auth_success — we must
            // NOT overwrite the game screen with the lobby menu.
            // v126b: Also show lobby if auth panel is visible (user just logged in from lobby)
            const authPanelVisible = document.getElementById('auth-panel').style.display !== 'none';
            if (!gameState.onlineMode || gameState.phase === 'gameover' || authPanelVisible) {
                document.getElementById('auth-panel').style.display = 'none';
                // If there's a pending join code (from share link), auto-join now
                if (_pendingJoinCode) {
                    executePendingJoin();
                } else if (_pendingResumeCode) {
                    // v129b: Deep-link from push notification — auto-resume game
                    const code = _pendingResumeCode;
                    _pendingResumeCode = null;
                    CurlingNetwork.sendResumeGame(code);
                } else {
                    showLobbyPanel('lobby-menu');
                }
            }
            CurlingNetwork.sendGetProfile();
            // v130: Subscribe silently if already allowed; otherwise show the
            // "Turn alerts" button (iOS only allows the prompt from a tap)
            PushSetup.init();
            updateModeUI();
            // Show friends, leaderboard, history, and best shots buttons for logged-in users
            document.getElementById('lobby-friends').style.display = 'block';
            document.getElementById('lobby-leaderboard').style.display = 'block';
            document.getElementById('lobby-history').style.display = 'block';
            document.getElementById('lobby-best-shots').style.display = 'block';
            document.getElementById('lobby-my-games').style.display = 'block';
            // v126: Fetch My Games immediately so badge shows turn count on lobby
            CurlingNetwork.sendGetMyGames();
            // v126d: Pre-fetch friends list so invite picker is ready
            CurlingNetwork.getFriendsList();
            // v126d: If async game was pending resume (WS was dead), send now
            if (gameState._pendingAsyncResume) {
                console.log('[AUTH] Deferred async resume — sending resume_game for ' + gameState._pendingAsyncResume);
                CurlingNetwork.sendResumeGame(gameState._pendingAsyncResume);
                gameState._pendingAsyncResume = null;
            }
        });

        CurlingNetwork.onVapidKey(({ key }) => {
            PushSetup.onVapidKey(key);
        });

        // Something in a game or invite failed. The player stays signed in.
        CurlingNetwork.onGameError(({ error }) => {
            showLobbyToast(error);
            CurlingNetwork.sendGetMyGames();
            if (document.getElementById('lobby-join-panel').style.display !== 'none') {
                document.getElementById('join-error').textContent = error;
                document.getElementById('join-error').style.display = 'block';
            }
        });

        CurlingNetwork.onAuthError(({ error }) => {
            // If Google username picker is visible, show error there
            if (document.getElementById('google-username-form').style.display !== 'none') {
                const errEl = document.getElementById('auth-error');
                errEl.textContent = error;
                errEl.style.display = 'block';
                return;
            }
            // Signed in on this device, but this connection wasn't yet
            const savedToken = localStorage.getItem('curling_token');
            if (error === 'Not logged in' && savedToken) {
                CurlingNetwork.sendTokenLogin(savedToken);
                showLobbyToast('Signing you back in \u2014 please try that again');
                return;
            }
            // The saved login has expired, or there never was one
            localStorage.removeItem('curling_token');
            localStorage.removeItem('curling_username');
            localStorage.removeItem('curling_country');
            document.getElementById('user-info-bar').style.display = 'none';
            // Only show login form if NOT in an active game.
            // During reconnect, token_login may fail (server restarted) but
            // the game reconnect itself already succeeded — don't nuke the game.
            if (!gameState.onlineMode || gameState.phase === 'gameover') {
                document.getElementById('auth-panel').style.display = 'flex';
                document.getElementById('lobby-menu').style.display = 'none';
                const errEl = document.getElementById('auth-error');
                errEl.textContent = error === 'Session expired' ? 'Session expired — please log in again.'
                    : error === 'Not logged in' ? 'Log in or sign up to play online.' : error;
                errEl.style.display = 'block';
                // Show invite banner if there's a pending join (token expired for share link user)
                if (_pendingJoinCode) {
                    document.getElementById('join-invite-banner').style.display = 'block';
                }
            }
        });

        CurlingNetwork.onProfileData(({ profile }) => {
            if (profile) {
                document.getElementById('user-record').textContent =
                    `${profile.wins}W / ${profile.losses}L / ${profile.draws}D`;
                if (profile.rank) {
                    updateRankBadge(profile.rank);
                }
                if (profile.country) {
                    localStorage.setItem('curling_country', profile.country);
                }
            }
        });

        CurlingNetwork.onRatingUpdate(({ rank }) => {
            if (rank) {
                updateRankBadge(rank);
                // Show rating change on game over screen
                const ratingInfo = document.getElementById('rating-update-info');
                if (ratingInfo) {
                    ratingInfo.innerHTML = `<span class="rank-badge" style="background:${rank.color}">${rank.name}</span> <span style="color:#aaa">${rank.rating} ELO</span>`;
                    ratingInfo.style.display = 'block';
                }
                // Refresh profile to update W/L
                CurlingNetwork.sendGetProfile();
            }
        });

        CurlingNetwork.onSecurityQuestion(({ question }) => {
            document.getElementById('auth-error').style.display = 'none';
            document.getElementById('recovery-step-1').style.display = 'none';
            document.getElementById('recovery-step-2').style.display = 'flex';
            document.getElementById('recovery-question-text').textContent = question;
            document.getElementById('recovery-answer').value = '';
            document.getElementById('recovery-new-password').value = '';
        });

        CurlingNetwork.onPasswordResetSuccess(() => {
            document.getElementById('auth-error').style.display = 'none';
            document.getElementById('recovery-step-1').style.display = 'none';
            document.getElementById('recovery-step-2').style.display = 'none';
            document.getElementById('recovery-success').style.display = 'block';
        });

        // ---- GOOGLE SIGN-IN HANDLERS ----
        CurlingNetwork.onGoogleClientId(({ clientId }) => {
            if (!clientId || typeof google === 'undefined') return;
            const section = document.getElementById('google-signin-section');
            section.style.display = 'flex';
            google.accounts.id.initialize({
                client_id: clientId,
                callback: (response) => {
                    _googleCredential = response.credential;
                    CurlingNetwork.sendGoogleLogin(response.credential);
                },
            });
            google.accounts.id.renderButton(
                document.getElementById('google-btn-container'),
                { theme: 'filled_black', size: 'large', width: 280 }
            );
        });

        CurlingNetwork.onGoogleNeedsUsername(({ name, firstName, lastName }) => {
            // Hide other auth UI, show username picker
            document.getElementById('auth-tabs').style.display = 'none';
            document.getElementById('auth-login-form').style.display = 'none';
            document.getElementById('auth-register-form').style.display = 'none';
            document.getElementById('auth-recovery-form').style.display = 'none';
            document.getElementById('google-signin-section').style.display = 'none';
            document.getElementById('auth-skip').style.display = 'none';
            document.getElementById('auth-error').style.display = 'none';
            document.getElementById('google-username-form').style.display = 'flex';
            // Pre-fill username suggestion from Google first name
            const suggestion = (firstName || name || '').replace(/[^a-zA-Z0-9_]/g, '').substring(0, 20);
            if (suggestion.length >= 3) {
                document.getElementById('google-username').value = suggestion;
            }
        });
    }

    // Online mode button
    document.getElementById('mode-online').addEventListener('click', () => {
        document.getElementById('mode-online').classList.add('active');
        document.getElementById('mode-1p').classList.remove('active');
        document.getElementById('mode-2p').classList.remove('active');
        document.getElementById('difficulty-selector').classList.add('hidden');
        document.getElementById('ends-selector-local').classList.add('hidden');
        settingsDropdown.classList.remove('open');
        settingsToggle.classList.remove('active');

        // Connect and show lobby
        CurlingNetwork.connect(SERVER_URL).then(() => {
            showLobbyScreen();
            CurlingNetwork.sendGetGoogleClientId();

            // Check for saved auth token
            const savedToken = localStorage.getItem('curling_token');
            const savedUsername = localStorage.getItem('curling_username');
            if (savedToken) {
                CurlingNetwork.sendTokenLogin(savedToken);
                // Show user info bar optimistically
                if (savedUsername) {
                    document.getElementById('auth-panel').style.display = 'none';
                    document.getElementById('user-info-bar').style.display = 'flex';
                    document.getElementById('logged-in-as').textContent = savedUsername;
                    showLobbyPanel('lobby-menu');
                }
            } else {
                showAuthPanel();
            }
        }).catch((err) => {
            console.error('[CONNECT] Failed to connect to server:', err);
            document.getElementById('mode-online').classList.remove('active');
            document.getElementById('mode-1p').classList.add('active');
            document.getElementById('difficulty-selector').classList.remove('hidden');
            alert('Could not connect to server. Please check your internet connection and try again.');
        });
    });

    // Lobby button handlers
    document.getElementById('lobby-join').addEventListener('click', () => {
        showLobbyPanel('lobby-join-panel');
        document.getElementById('join-error').style.display = 'none';
        document.getElementById('room-code-input').value = '';
        document.getElementById('room-code-input').focus();
    });

    document.getElementById('lobby-join-submit').addEventListener('click', () => {
        const code = document.getElementById('room-code-input').value.trim();
        if (code.length !== 4) {
            document.getElementById('join-error').textContent = 'Code must be 4 characters';
            document.getElementById('join-error').style.display = 'block';
            return;
        }
        document.getElementById('join-error').style.display = 'none';
        CurlingNetwork.joinRoom(code);
    });

    document.getElementById('room-code-input').addEventListener('keydown', (e) => {
        if (e.code === 'Enter') {
            document.getElementById('lobby-join-submit').click();
        }
    });

    document.getElementById('lobby-queue').addEventListener('click', () => {
        CurlingNetwork.joinQueue();
    });

    document.getElementById('lobby-back').addEventListener('click', () => {
        CurlingNetwork.disconnect();
        hideLobbyScreen();
        document.getElementById('mode-online').classList.remove('active');
        document.getElementById('mode-1p').classList.add('active');
        document.getElementById('difficulty-selector').classList.remove('hidden');
        document.getElementById('user-info-bar').style.display = 'none';
        document.getElementById('auth-panel').style.display = 'none';
        showWelcome();
    });

    document.getElementById('lobby-cancel-join').addEventListener('click', () => {
        showLobbyPanel('lobby-menu');
    });

    document.getElementById('lobby-cancel-queue').addEventListener('click', () => {
        CurlingNetwork.leaveQueue();
        showLobbyPanel('lobby-menu');
    });

    document.getElementById('disconnect-leave').addEventListener('click', () => {
        hideDisconnectOverlay();
        clearOnlineMode('disconnect-leave-button');
        resetGame();
    });

    // v101: Welcome Back popup — tap to dismiss and sync
    document.getElementById('welcome-back-overlay').addEventListener('click', () => {
        dismissWelcomeBack();
    });

    // Rematch / Leave buttons on game over screen
    document.getElementById('rematch-btn').addEventListener('click', () => {
        CurlingNetwork.sendRematch();
        document.getElementById('rematch-btn').textContent = 'Waiting...';
        document.getElementById('rematch-btn').disabled = true;
    });

    document.getElementById('leave-btn').addEventListener('click', () => {
        document.getElementById('game-over-screen').style.display = 'none';
        exitGame();
    });

    // v111: Copy debug logs from game-over screen
    document.getElementById('gameover-copy-logs')?.addEventListener('click', () => {
        DebugPanel.copyLogs().then(ok => {
            const btn = document.getElementById('gameover-copy-logs');
            if (btn) {
                btn.textContent = ok ? 'Logs Copied!' : 'Copy Failed';
                setTimeout(() => { btn.textContent = '\u{1F4CB} Copy Debug Logs'; }, 2000);
            }
        });
    });

    // --------------------------------------------------------
    // FRIENDS & INVITE BUTTON HANDLERS
    // --------------------------------------------------------
    document.getElementById('lobby-friends').addEventListener('click', () => {
        showLobbyPanel('lobby-friends-panel');
        CurlingNetwork.getFriendsList();
        CurlingNetwork.getPendingRequests();
    });

    document.getElementById('lobby-friends-back').addEventListener('click', () => {
        showLobbyPanel('lobby-menu');
    });

    // v117: Leaderboard button handlers
    document.getElementById('lobby-leaderboard').addEventListener('click', () => {
        showLobbyPanel('lobby-leaderboard-panel');
        CurlingNetwork.sendGetLeaderboard();
    });

    document.getElementById('lobby-leaderboard-back').addEventListener('click', () => {
        showLobbyPanel('lobby-menu');
    });

    // v118: Match History button handlers
    document.getElementById('lobby-history').addEventListener('click', () => {
        showLobbyPanel('lobby-history-panel');
        CurlingNetwork.sendGetGameHistory();
    });

    document.getElementById('lobby-history-back').addEventListener('click', () => {
        showLobbyPanel('lobby-menu');
    });

    // v120: Best Shots button handlers
    document.getElementById('lobby-best-shots').addEventListener('click', () => {
        showLobbyPanel('lobby-best-shots-panel');
        CurlingNetwork.sendGetBestShots();
    });

    document.getElementById('lobby-best-shots-back').addEventListener('click', () => {
        showLobbyPanel('lobby-menu');
    });

    // ---- MY GAMES (v123) ----
    document.getElementById('lobby-my-games').addEventListener('click', () => {
        showLobbyPanel('lobby-my-games-panel');
        CurlingNetwork.sendGetMyGames();
    });

    document.getElementById('my-games-back').addEventListener('click', () => {
        showLobbyPanel('lobby-menu');
    });

    document.getElementById('join-friend-game-btn').addEventListener('click', () => {
        showLobbyPanel('join-async-panel');
        document.getElementById('async-join-code-input').value = '';
        document.getElementById('async-join-error').style.display = 'none';
    });

    document.getElementById('create-async-game-btn').addEventListener('click', () => {
        showLobbyPanel('create-async-panel');
        // Reset state
        document.getElementById('async-game-code').style.display = 'none';
        document.getElementById('async-share-msg').style.display = 'none';
        document.getElementById('create-async-confirm').style.display = 'block';
        // Wire up ends selector buttons
        const btns = document.querySelectorAll('#async-ends-selector .ends-btn');
        btns.forEach(b => {
            b.classList.remove('active');
            if (b.dataset.ends === '4') b.classList.add('active');
        });
    });

    document.querySelectorAll('#async-ends-selector .ends-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('#async-ends-selector .ends-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
        });
    });

    document.getElementById('create-async-confirm').addEventListener('click', () => {
        const activeBtn = document.querySelector('#async-ends-selector .ends-btn.active');
        const ends = activeBtn ? parseInt(activeBtn.dataset.ends) : 4;
        CurlingNetwork.sendCreateAsyncGame(ends);
    });

    document.getElementById('copy-async-code').addEventListener('click', () => {
        const code = document.getElementById('async-code-text').textContent;
        const shareText = `Join my Online Curling game! Code: ${code}\n${window.location.origin}?join=${code}`;
        if (navigator.share) {
            navigator.share({ title: 'Online Curling', text: shareText }).catch(() => {});
        } else if (navigator.clipboard) {
            navigator.clipboard.writeText(shareText).then(() => {
                document.getElementById('async-share-msg').style.display = 'block';
                setTimeout(() => { document.getElementById('async-share-msg').style.display = 'none'; }, 2000);
            });
        }
    });

    document.getElementById('create-async-back').addEventListener('click', () => {
        showLobbyPanel('lobby-my-games-panel');
        CurlingNetwork.sendGetMyGames();
        // v124: Reset invite button state
        const invBtn = document.getElementById('async-invite-friend-btn');
        if (invBtn) invBtn.style.display = 'none';
    });

    // v124: Invite a Friend button in create-async panel
    document.getElementById('async-invite-friend-btn').addEventListener('click', () => {
        const code = document.getElementById('async-invite-friend-btn').dataset.gameCode;
        if (code) openFriendPicker(code);
    });

    // v124: Friend picker close button
    document.getElementById('friend-picker-close-btn').addEventListener('click', closeFriendPicker);

    // Join async game panel (accessible via URL parameter ?join=CODE)
    document.getElementById('async-join-submit').addEventListener('click', () => {
        const code = document.getElementById('async-join-code-input').value.trim().toUpperCase();
        if (!code || code.length < 4) {
            document.getElementById('async-join-error').textContent = 'Enter a valid code';
            document.getElementById('async-join-error').style.display = 'block';
            return;
        }
        document.getElementById('async-join-error').style.display = 'none';
        CurlingNetwork.sendJoinAsyncGame(code);
    });

    document.getElementById('async-join-back').addEventListener('click', () => {
        showLobbyPanel('lobby-my-games-panel');
        CurlingNetwork.sendGetMyGames();
    });

    document.getElementById('friend-search-btn').addEventListener('click', () => {
        const query = document.getElementById('friend-username-input').value.trim();
        if (!query) return;
        document.getElementById('friend-add-error').style.display = 'none';
        document.getElementById('friend-add-success').style.display = 'none';
        CurlingNetwork.sendSearchUsers(query);
    });

    document.getElementById('friend-username-input').addEventListener('keydown', (e) => {
        if (e.code === 'Enter') document.getElementById('friend-search-btn').click();
    });

    CurlingNetwork.onSearchResults(({ results }) => {
        const container = document.getElementById('friend-search-results');
        container.innerHTML = '';
        if (results.length === 0) {
            container.style.display = 'block';
            container.innerHTML = '<p class="search-no-results">No users found</p>';
            return;
        }
        container.style.display = 'block';
        results.forEach(user => {
            const item = document.createElement('div');
            item.className = 'friend-search-item';
            const nameSpan = document.createElement('span');
            nameSpan.className = 'search-result-name';
            nameSpan.textContent = user.username;
            item.appendChild(nameSpan);
            if (user.rank) {
                const badge = document.createElement('span');
                badge.className = 'rank-badge';
                badge.textContent = user.rank.name;
                badge.style.background = user.rank.color;
                badge.style.color = user.rank.color === '#ffd54f' || user.rank.color === '#e0e0e0' ? '#333' : '#fff';
                item.appendChild(badge);
            }
            const addBtn = document.createElement('button');
            addBtn.className = 'lobby-btn search-add-btn';
            addBtn.textContent = 'Add';
            addBtn.addEventListener('click', () => {
                document.getElementById('friend-add-error').style.display = 'none';
                document.getElementById('friend-add-success').style.display = 'none';
                CurlingNetwork.sendFriendRequest(user.username);
                container.style.display = 'none';
                container.innerHTML = '';
                document.getElementById('friend-username-input').value = '';
            });
            item.appendChild(addBtn);
            container.appendChild(item);
        });
    });

    document.getElementById('invite-accept-btn').addEventListener('click', () => {
        const inviteId = document.getElementById('invite-accept-btn').dataset.inviteId;
        if (inviteId) {
            CurlingNetwork.acceptGameInvite(inviteId);
        }
        hideGameInvite();
    });

    document.getElementById('invite-deny-btn').addEventListener('click', () => {
        const inviteId = document.getElementById('invite-deny-btn').dataset.inviteId;
        if (inviteId) {
            CurlingNetwork.denyGameInvite(inviteId);
        }
        hideGameInvite();
    });

    // --------------------------------------------------------
    // AUTH BUTTON HANDLERS
    // --------------------------------------------------------
    // First time here (or here from an invite)? Open on Sign up.
    function showAuthPanel() {
        document.getElementById('auth-panel').style.display = 'flex';
        document.getElementById('user-info-bar').style.display = 'none';
        document.getElementById('lobby-menu').style.display = 'none';
        const tab = localStorage.getItem('curling_has_account') ? 'auth-login-tab' : 'auth-register-tab';
        document.getElementById(tab).click();
    }

    document.getElementById('auth-login-tab').addEventListener('click', () => {
        document.getElementById('auth-login-tab').classList.add('active');
        document.getElementById('auth-register-tab').classList.remove('active');
        document.getElementById('auth-login-form').style.display = 'flex';
        document.getElementById('auth-register-form').style.display = 'none';
        document.getElementById('auth-error').style.display = 'none';
    });

    document.getElementById('auth-register-tab').addEventListener('click', () => {
        document.getElementById('auth-register-tab').classList.add('active');
        document.getElementById('auth-login-tab').classList.remove('active');
        document.getElementById('auth-register-form').style.display = 'flex';
        document.getElementById('auth-login-form').style.display = 'none';
        document.getElementById('auth-error').style.display = 'none';
    });

    document.getElementById('auth-login-btn').addEventListener('click', () => {
        const username = document.getElementById('auth-username').value.trim();
        const password = document.getElementById('auth-password').value;
        if (!username || !password) {
            document.getElementById('auth-error').textContent = 'Enter username and password';
            document.getElementById('auth-error').style.display = 'block';
            return;
        }
        document.getElementById('auth-error').style.display = 'none';
        CurlingNetwork.sendLogin(username, password);
    });

    document.getElementById('auth-password').addEventListener('keydown', (e) => {
        if (e.code === 'Enter') document.getElementById('auth-login-btn').click();
    });

    document.getElementById('auth-register-btn').addEventListener('click', () => {
        const firstName = document.getElementById('reg-first-name').value.trim();
        const lastName = document.getElementById('reg-last-name').value.trim();
        const username = document.getElementById('reg-username').value.trim();
        const password = document.getElementById('reg-password').value;
        const country = document.getElementById('reg-country').value;
        const securityQuestion = document.getElementById('reg-security-question').value;
        const securityAnswer = document.getElementById('reg-security-answer').value.trim();
        if (!username || !password) {
            document.getElementById('auth-error').textContent = 'Enter username and password';
            document.getElementById('auth-error').style.display = 'block';
            return;
        }
        if (!!securityQuestion !== !!securityAnswer) {
            document.getElementById('auth-error').textContent = 'Password recovery needs both a question and an answer';
            document.getElementById('auth-error').style.display = 'block';
            return;
        }
        document.getElementById('auth-error').style.display = 'none';
        CurlingNetwork.sendRegister(username, password, country, securityQuestion, securityAnswer, firstName, lastName);
    });

    for (const id of ['reg-password', 'reg-security-answer']) {
        document.getElementById(id).addEventListener('keydown', (e) => {
            if (e.code === 'Enter') document.getElementById('auth-register-btn').click();
        });
    }

    document.getElementById('google-username-submit').addEventListener('click', () => {
        const username = document.getElementById('google-username').value.trim();
        const country = document.getElementById('google-country').value;
        if (!username || username.length < 3 || username.length > 20) {
            document.getElementById('auth-error').textContent = 'Username must be 3-20 characters';
            document.getElementById('auth-error').style.display = 'block';
            return;
        }
        if (!/^[a-zA-Z0-9_]+$/.test(username)) {
            document.getElementById('auth-error').textContent = 'Letters, numbers, underscore only';
            document.getElementById('auth-error').style.display = 'block';
            return;
        }
        document.getElementById('auth-error').style.display = 'none';
        CurlingNetwork.sendGoogleRegister(_googleCredential, username, country);
    });

    document.getElementById('google-username').addEventListener('keydown', (e) => {
        if (e.code === 'Enter') document.getElementById('google-username-submit').click();
    });

    document.getElementById('auth-skip').addEventListener('click', () => {
        // v136: online needs an account, so this just goes back
        document.getElementById('lobby-back').click();
    });

    // ---- PASSWORD RECOVERY ----
    let recoveryUsername = '';

    document.getElementById('forgot-password-link').addEventListener('click', (e) => {
        e.preventDefault();
        document.getElementById('auth-login-form').style.display = 'none';
        document.getElementById('auth-register-form').style.display = 'none';
        document.getElementById('auth-tabs').style.display = 'none';
        document.getElementById('auth-recovery-form').style.display = 'flex';
        document.getElementById('recovery-step-1').style.display = 'flex';
        document.getElementById('recovery-step-2').style.display = 'none';
        document.getElementById('recovery-success').style.display = 'none';
        document.getElementById('auth-error').style.display = 'none';
        document.getElementById('recovery-username').value = '';
        document.getElementById('recovery-answer').value = '';
        document.getElementById('recovery-new-password').value = '';
    });

    document.getElementById('recovery-back-link').addEventListener('click', (e) => {
        e.preventDefault();
        document.getElementById('auth-recovery-form').style.display = 'none';
        document.getElementById('auth-tabs').style.display = 'flex';
        document.getElementById('auth-login-form').style.display = 'flex';
        document.getElementById('auth-login-tab').classList.add('active');
        document.getElementById('auth-register-tab').classList.remove('active');
        document.getElementById('auth-error').style.display = 'none';
    });

    document.getElementById('recovery-next-btn').addEventListener('click', () => {
        recoveryUsername = document.getElementById('recovery-username').value.trim();
        if (!recoveryUsername) {
            document.getElementById('auth-error').textContent = 'Enter your username';
            document.getElementById('auth-error').style.display = 'block';
            return;
        }
        document.getElementById('auth-error').style.display = 'none';
        CurlingNetwork.sendGetSecurityQuestion(recoveryUsername);
    });

    document.getElementById('recovery-username').addEventListener('keydown', (e) => {
        if (e.code === 'Enter') document.getElementById('recovery-next-btn').click();
    });

    document.getElementById('recovery-reset-btn').addEventListener('click', () => {
        const answer = document.getElementById('recovery-answer').value.trim();
        const newPassword = document.getElementById('recovery-new-password').value;
        if (!answer) {
            document.getElementById('auth-error').textContent = 'Enter your answer';
            document.getElementById('auth-error').style.display = 'block';
            return;
        }
        if (!newPassword || newPassword.length < 4) {
            document.getElementById('auth-error').textContent = 'New password must be at least 4 characters';
            document.getElementById('auth-error').style.display = 'block';
            return;
        }
        document.getElementById('auth-error').style.display = 'none';
        CurlingNetwork.sendResetPassword(recoveryUsername, answer, newPassword);
    });

    document.getElementById('recovery-new-password').addEventListener('keydown', (e) => {
        if (e.code === 'Enter') document.getElementById('recovery-reset-btn').click();
    });

    document.getElementById('auth-logout').addEventListener('click', () => {
        localStorage.removeItem('curling_token');
        localStorage.removeItem('curling_username');
        localStorage.removeItem('curling_country');
        localStorage.removeItem('curling_my_turn_count');
        updateWelcomeBadge(0);
        document.getElementById('user-info-bar').style.display = 'none';
        document.getElementById('auth-panel').style.display = 'flex';
        document.getElementById('lobby-menu').style.display = 'none';
        document.getElementById('user-record').textContent = '';
        document.getElementById('user-rank-badge').style.display = 'none';
        document.getElementById('user-rating').textContent = '';
        document.getElementById('lobby-friends').style.display = 'none';
        document.getElementById('lobby-leaderboard').style.display = 'none';
        document.getElementById('lobby-history').style.display = 'none';
        document.getElementById('lobby-best-shots').style.display = 'none';
        document.getElementById('lobby-my-games').style.display = 'none';
        document.getElementById('google-username-form').style.display = 'none';
        _googleCredential = null;
        friendsList = [];
        pendingRequests = { incoming: [], outgoing: [] };
    });

    // Register online handlers immediately
    setupOnlineHandlers();

    // --------------------------------------------------------
    // WELCOME SCREEN
    // --------------------------------------------------------
    let welcomeHideTimer = null;

    function dismissWelcome() {
        const el = document.getElementById('welcome-screen');
        el.style.opacity = '0';
        el.style.transition = 'opacity 0.25s';
        clearTimeout(welcomeHideTimer);
        welcomeHideTimer = setTimeout(() => { el.style.display = 'none'; }, 250);
    }

    // v132: The welcome screen can come back (Menu button)
    function showWelcome() {
        clearTimeout(welcomeHideTimer);
        const el = document.getElementById('welcome-screen');
        el.style.display = '';
        el.style.opacity = '1';
        describeLocalGames();
    }

    function describeLocalGames() {
        document.getElementById('welcome-1p-desc').textContent = LocalGame.describe('1p', 'Play vs AI');
        document.getElementById('welcome-2p-desc').textContent = LocalGame.describe('2p', 'Pass & Play');
    }
    describeLocalGames();

    document.getElementById('welcome-1p').addEventListener('click', () => {
        dismissWelcome();
        document.getElementById('mode-1p').click();
    });

    document.getElementById('welcome-2p').addEventListener('click', () => {
        dismissWelcome();
        document.getElementById('mode-2p').click();
    });

    document.getElementById('welcome-online').addEventListener('click', () => {
        dismissWelcome();
        document.getElementById('mode-online').click();
    });

    // --------------------------------------------------------
    // URL AUTO-JOIN (?join=XXXX)
    // --------------------------------------------------------
    // When a friend opens a share link, we store the join code and give them
    // a chance to log in or sign up. Once they do,
    // we auto-join the room. If they already have a saved token, it joins
    // immediately after token login succeeds.
    let _pendingJoinCode = null;
    let _pendingResumeCode = null; // v129: Deep-link from push notification
    let _googleCredential = null;

    function executePendingJoin() {
        if (!_pendingJoinCode) return;
        const code = _pendingJoinCode.toUpperCase();
        _pendingJoinCode = null;

        // v115h: If we're already in this room (creator clicking their own link),
        // reconnect instead of trying to join as a second player
        const activeSession = CurlingNetwork.getActiveSession();
        if (activeSession && activeSession.roomCode && activeSession.roomCode.toUpperCase() === code) {
            console.log('[INVITE] Already in room ' + code + ' — reconnecting instead of joining');
            document.getElementById('join-invite-banner').style.display = 'none';
            CurlingNetwork.sendReconnect(activeSession.roomCode, activeSession.myTeam, activeSession.seatToken);
            return;
        }

        // Hide the invite banner now that we're joining
        document.getElementById('join-invite-banner').style.display = 'none';
        document.getElementById('join-error').style.display = 'none';
        CurlingNetwork.joinRoom(code);
        // Show a brief "joining..." state so they know something is happening
        showLobbyPanel('lobby-join-panel');
        document.getElementById('room-code-input').value = code;
    }

    (function checkAutoJoin() {
        const params = new URLSearchParams(window.location.search);
        const joinCode = params.get('join');
        if (!joinCode || joinCode.length !== 4) return;

        // Clean the URL so refresh doesn't re-join
        history.replaceState({}, '', window.location.pathname);

        // Store the code — it will be used after auth
        _pendingJoinCode = joinCode.toUpperCase();

        // Dismiss welcome screen if present
        dismissWelcome();

        // Switch UI to online mode
        document.getElementById('mode-online').classList.add('active');
        document.getElementById('mode-1p').classList.remove('active');
        document.getElementById('mode-2p').classList.remove('active');
        document.getElementById('difficulty-selector').classList.add('hidden');
        document.getElementById('ends-selector-local').classList.add('hidden');

        // Connect to server
        CurlingNetwork.connect(SERVER_URL).then(() => {
            showLobbyScreen();
            CurlingNetwork.sendGetGoogleClientId();

            // Check if user is already logged in (saved token)
            const savedToken = localStorage.getItem('curling_token');
            const savedUsername = localStorage.getItem('curling_username');
            if (savedToken) {
                // Already logged in — send token login, auto-join will happen
                // in onAuthSuccess when it detects _pendingJoinCode
                CurlingNetwork.sendTokenLogin(savedToken);
                if (savedUsername) {
                    document.getElementById('auth-panel').style.display = 'none';
                    document.getElementById('user-info-bar').style.display = 'flex';
                    document.getElementById('logged-in-as').textContent = savedUsername;
                }
                // Show a waiting state while token login processes
                showLobbyPanel('lobby-join-panel');
                document.getElementById('room-code-input').value = joinCode.toUpperCase();
                document.getElementById('join-error').style.display = 'none';
            } else {
                // Not logged in — a quick sign-up, then straight into the game
                showAuthPanel();
                document.getElementById('auth-error').style.display = 'none';
                // Show the invite banner so they know why they're here
                document.getElementById('join-invite-banner').style.display = 'block';
            }
        }).catch(() => {
            _pendingJoinCode = null;
            alert('Could not connect to server. Please try again.');
        });
    })();

    // --------------------------------------------------------
    // v129b: AUTO-RESUME FROM PUSH NOTIFICATION DEEP-LINK (?game=CODE)
    // --------------------------------------------------------
    (function checkAutoResume() {
        const params = new URLSearchParams(window.location.search);
        const gameCode = params.get('game');
        if (!gameCode) return;

        // Clean the URL so refresh doesn't re-resume
        history.replaceState({}, '', window.location.pathname);

        _pendingResumeCode = gameCode.toUpperCase();

        // Dismiss welcome screen and switch to online mode
        dismissWelcome();
        document.getElementById('mode-online').classList.add('active');
        document.getElementById('mode-1p').classList.remove('active');
        document.getElementById('mode-2p').classList.remove('active');
        document.getElementById('difficulty-selector').classList.add('hidden');
        document.getElementById('ends-selector-local').classList.add('hidden');

        // Connect to server
        CurlingNetwork.connect(SERVER_URL).then(() => {
            showLobbyScreen();
            CurlingNetwork.sendGetGoogleClientId();

            const savedToken = localStorage.getItem('curling_token');
            const savedUsername = localStorage.getItem('curling_username');
            if (savedToken) {
                // Token login will trigger onAuthSuccess → auto-resume via _pendingResumeCode
                CurlingNetwork.sendTokenLogin(savedToken);
                if (savedUsername) {
                    document.getElementById('auth-panel').style.display = 'none';
                    document.getElementById('user-info-bar').style.display = 'flex';
                    document.getElementById('logged-in-as').textContent = savedUsername;
                }
                showLobbyPanel('lobby-menu');
            } else {
                // Not logged in — show auth panel; after login, onAuthSuccess handles resume
                showAuthPanel();
            }
        }).catch(() => {
            _pendingResumeCode = null;
            alert('Could not connect to server. Please try again.');
        });
    })();

    // --------------------------------------------------------
    // AUTO-REJOIN ACTIVE GAME (page refresh / back swipe recovery)
    // --------------------------------------------------------
    (function checkActiveGameSession() {
        // v115h: Skip if invite link auto-join is pending (URL already cleaned by checkAutoJoin)
        if (_pendingJoinCode || _pendingResumeCode) return;

        const session = CurlingNetwork.getActiveSession();
        if (!session || !session.roomCode) return;

        console.log('[REJOIN] Found active session: room=' + session.roomCode + ' team=' + session.myTeam);

        // DON'T dismiss the welcome screen yet — wait until reconnect succeeds.
        // If reconnect fails, the player will see the normal welcome screen.
        // Just hide it temporarily so the game canvas is visible during reconnect.
        const welcomeEl = document.getElementById('welcome-screen');
        if (welcomeEl) welcomeEl.style.display = 'none';

        // Switch UI to online mode and set gameState EARLY so the reconnect
        // handler and isMyTurn() work correctly before onReconnected fires
        document.getElementById('mode-online').classList.add('active');
        document.getElementById('mode-1p').classList.remove('active');
        document.getElementById('mode-2p').classList.remove('active');
        document.getElementById('difficulty-selector').classList.add('hidden');
        document.getElementById('ends-selector-local').classList.add('hidden');
        gameState.onlineMode = true;
        gameState.botMode = false;
        if (session.myTeam) gameState.myTeam = session.myTeam;

        // Connect and send reconnect
        CurlingNetwork.connect(SERVER_URL).then(() => {
            // Re-authenticate with saved token
            const savedToken = localStorage.getItem('curling_token');
            if (savedToken) {
                CurlingNetwork.sendTokenLogin(savedToken);
            }
            // The reconnect message is sent by network.js attemptReconnect automatically,
            // but since this is a fresh page load (not a WS reconnect), we need to send it manually.
            CurlingNetwork.sendReconnect(session.roomCode, session.myTeam, session.seatToken);
        }).catch(() => {
            console.log('[REJOIN] Connection failed — clearing session');
            CurlingNetwork.clearActiveSession();
            gameState.onlineMode = false;
            // Show welcome screen back since reconnect failed
            if (welcomeEl) { welcomeEl.style.display = ''; }
        });
    })();

    // --------------------------------------------------------
    // INIT
    // --------------------------------------------------------

    // Auto-set version from service worker cache name (single source of truth: sw.js)
    if ('caches' in window) {
        caches.keys().then(names => {
            const curlingCache = names.find(n => n.startsWith('curling-v'));
            if (curlingCache) {
                const ver = curlingCache.replace('curling-', '');
                const el = document.getElementById('app-version');
                if (el) el.textContent = ver;
            }
        }).catch(() => { });
    }

    resizeCanvas();
    updateUI();
    // The phone panel is as tall as its controls; keep the ice in step with it
    if ('ResizeObserver' in window) {
        const panel = document.getElementById('ui-overlay');
        let panelHeight = panel.offsetHeight;
        new ResizeObserver(() => {
            if (panel.offsetHeight === panelHeight) return;
            panelHeight = panel.offsetHeight;
            resizeCanvas();
        }).observe(panel);
    }
    // Deferred resize to catch mobile layout after UI panel is measured
    requestAnimationFrame(() => {
        resizeCanvas();
        requestAnimationFrame(gameLoop);
    });

})();
