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

        // How much of the screen beside and below the ice belongs to the controls
        document.body.style.setProperty('--ice-right', (window.innerWidth - canvas.width) + 'px');
        document.body.style.setProperty('--ice-bottom', (window.innerHeight - canvas.height) + 'px');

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
        simSpeed: CurlingPhysics.PLAY_SPEED, // the same as on the server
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
            isIOS,
            isStandalone,
        };
    })();

    // --------------------------------------------------------
    // v143: GET THE APP
    // Chrome, Edge and Android install with one tap. iPhones and the rest have no
    // install button for websites, so those players get the steps instead.
    // --------------------------------------------------------
    (() => {
        const btn = document.getElementById('get-app-btn');
        let installPrompt = null;
        if (!PushSetup.isStandalone()) btn.style.display = '';
        window.addEventListener('beforeinstallprompt', (e) => {
            e.preventDefault(); // our own button asks, when the player wants it
            installPrompt = e;
        });
        window.addEventListener('appinstalled', () => { btn.style.display = 'none'; });
        btn.addEventListener('click', async () => {
            if (installPrompt) {
                const prompt = installPrompt;
                installPrompt = null; // a browser lets each one be used once
                prompt.prompt();
                return;
            }
            const steps = PushSetup.isIOS() ? [
                'Tap the Share button (a square with an arrow pointing up). It may be behind the \u22EF button.',
                'Scroll down and tap Add to Home Screen.',
                'Tap Add. Online Curling is now on your phone.',
            ] : [
                'Open your browser\u2019s menu (\u22EE or \u2261).',
                'Choose Install app or Add to Home screen.',
                'If you do not see it, you may already have the app. If not, open this site in Chrome or Edge.',
            ];
            const list = document.getElementById('get-app-steps');
            list.innerHTML = '';
            for (const step of steps) list.appendChild(document.createElement('li')).textContent = step;
            dismissWelcome();
            showLobbyPanel('get-app-panel');
        });
        document.getElementById('get-app-back').addEventListener('click', () => showWelcome());
    })();

    // v130: Service worker → page messages (notification tapped while app is open)
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', (event) => {
            const msg = event.data || {};
            if (msg.type === 'push_resubscribe') {
                PushSetup.init();
                return;
            }
            if (msg.type === 'open_friends') openFriendsFromAlert();
            if (msg.type === 'open_game' && msg.gameCode) {
                openFromAlert(String(msg.gameCode).toUpperCase(), msg.kind === 'invite');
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

    // v140: Every throw starts fresh, online or not: no handle picked, weight at
    // the far left, so nothing carries over from the last shot (or from watching
    // the opponent's). Once per turn, so a reconnect keeps what was already chosen.
    let _freshThrowKey = '';

    function handlePicked() {
        return !!document.querySelector('.spin-btn.active');
    }

    function freshThrowControls() {
        const key = [gameState.roomCode, gameState.currentEnd, gameState.redThrown, gameState.yellowThrown].join(':');
        if (key === _freshThrowKey) return;
        _freshThrowKey = key;
        const set = (id, value) => {
            const slider = document.getElementById(id);
            slider.value = value;
            slider.dispatchEvent(new Event('input')); // updates its label
        };
        set('aim-slider', 0);
        set('weight-slider', 0);
        set('spin-amount-slider', 2.5);
        document.getElementById('spin-cw').classList.remove('active');
        document.getElementById('spin-ccw').classList.remove('active');
        document.getElementById('spin-value').textContent = 'Pick In or Out';
    }

    // Set up throw controls based on whose turn it is.
    // v130: Online — THROW is enabled only when it's really our turn, nothing is
    // in flight, and the socket is up. No more "verify" gate that could stick.
    function setupTurnControls() {
        const throwBtn = document.getElementById('throw-btn');
        const online = gameState.onlineMode;
        const canThrow = gameState.phase === 'aiming' && (online
            ? isMyTurn() && !gameState._myThrowInFlight && !gameState._opponentThrowPending
            : !isBotTurn());
        if (canThrow) {
            const connected = !online || CurlingNetwork.isConnected();
            enableControlsForHuman();
            freshThrowControls();
            const picked = handlePicked();
            document.getElementById('spin-buttons').classList.toggle('pick', !picked);
            throwBtn.style.display = '';
            throwBtn.disabled = !connected || !picked;
            throwBtn.textContent = !connected ? 'RECONNECTING...' : picked ? 'THROW' : 'PICK IN OR OUT';
            throwBtn.classList.toggle('connecting', !connected);
            const key = gameState._lastEpoch + ':' + gameState._lastSeq;
            if (online && gameState._turnNotifiedKey !== key) {
                gameState._turnNotifiedKey = key;
                TabNotify.notify();
            }
            refreshShotTools();
            return;
        }
        disableControlsForBot();
        document.getElementById('spin-buttons').classList.remove('pick');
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
        // Against the computer or in Pass & Play, only what needs this player
        const wants = (g) => g.isMyTurn || g.isPendingInvite;
        const others = !isSignedIn() || (gameState.onlineMode && !gameState.persisted) ? [] : myGamesList
            .filter(g => !g.isWaiting && g.gameCode !== gameState.roomCode && (gameState.onlineMode || wants(g)))
            .sort((a, b) => Number(wants(b)) - Number(wants(a)));
        bar.innerHTML = '';
        for (const g of others) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'switch-game-btn' + (wants(g) ? ' my-turn' : '');
            btn.textContent = (g.opponentName || 'Opponent') + (g.isPendingInvite ? ' invited you' : g.isMyTurn ? ' \u00B7 your turn' : '');
            btn.classList.toggle('has-unread', !!(g.unread && g.unread.length));
            btn.addEventListener('click', () => {
                btn.disabled = true;
                if (g.isPendingInvite) { openFromAlert(g.gameCode, true); return; }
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
        if (gameState._bestShot) { closeBestShot(); return; }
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
        showWelcome();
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
            if (gameState.lesson) return;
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
            if (gameState.lesson || gameState._bestShot) resetGame();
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

        const onScreen = () => (!!mode || !!gameState.lesson || !!gameState._bestShot) && !gameState.onlineMode && !homeOpen &&
            document.getElementById('lobby-screen').style.display === 'none';

        return { open, park, save, clear, restart, confirmRestart, describe, onScreen };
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
        if (gameState.lesson) document.getElementById('lesson-card').className = ''; // a clear view of the rock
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
            if (!enabled || gameState.onlineMode || gameState.lesson) return null;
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
        if (!handlePicked()) return; // Enter key too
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
        if (gameState.currentEnd === 1 && gameState.redThrown + gameState.yellowThrown === 0) {
            countEvent(gameState.botMode ? 'computer_start' : 'pass_start');
        }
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
                countEvent(gameState.botMode ? 'computer_done' : 'pass_done');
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
            if (isBotTurn()) triggerBotTurn();
            else setupTurnControls();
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
                teamName = (scoringTeam === TEAMS.RED) ? 'You scored' : 'Computer scored';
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
            hammerName = (hammerTeam === TEAMS.RED) ? 'You have' : 'Computer has';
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

        if (isBotTurn()) triggerBotTurn();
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
                winner = gameState.botMode ? 'Computer Wins!' : 'Yellow Wins!';
            }
        } else {
            winner = "It's a Tie!";
        }

        winnerText.textContent = winner;

        // Build score labels — show player names in online mode
        let redLabel = 'Red';
        let yellowLabel = 'Yellow';
        if (gameState.onlineMode) {
            const mine = myName() || 'You';
            const theirs = nameOfOpponent('Guest');
            [redLabel, yellowLabel] = gameState.myTeam === TEAMS.RED ? [mine, theirs] : [theirs, mine];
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
    // (e.g. throw_result was lost), ask the server for the current state.
    let _throwPendingTimer = 0;
    function checkOpponentThrowPendingTimeout(dt) {
        if ((gameState._opponentThrowPending || gameState._myThrowInFlight) && !document.hidden) {
            _throwPendingTimer += dt;
            if (_throwPendingTimer > 45) { // far longer than any throw
                // v130: Don't guess — ask the server. A long throw just stays "delivering";
                // a missed result gets fixed by the snapshot.
                _throwPendingTimer = 0;
                console.log('[SAFETY] throw pending for 45s — requesting server state');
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
            teamLabel.textContent = gameState.currentTeam === TEAMS.RED ? "Your Turn" : "Computer's Turn";
        } else {
            teamLabel.textContent = gameState.currentTeam === TEAMS.RED ? "Red's Turn" : "Yellow's Turn";
        }
        teamLabel.style.color = gameState.currentTeam === TEAMS.RED ? '#e53935' : '#fdd835';

        if (gameState.lesson) {
            teamLabel.textContent = gameState.lesson.title;
            teamLabel.style.color = '#fff';
        }

        // Trigger turn change pulse animation
        teamLabel.classList.remove('team-change-pulse');
        void teamLabel.offsetWidth; // force reflow to restart animation
        teamLabel.classList.add('team-change-pulse');

        const thrown = gameState.currentTeam === TEAMS.RED ? gameState.redThrown : gameState.yellowThrown;
        stonesLabel.textContent = gameState.lesson
            ? `Lesson ${CurlingLessons.LESSONS.indexOf(gameState.lesson) + 1} of ${CurlingLessons.LESSONS.length}`
            : `Stone ${Math.min(thrown + 1, 8)} of 8`;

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
        if (gameState.lesson) { finishLesson(); return; }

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

        if (isBotTurn()) triggerBotTurn();
        else setupTurnControls();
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

    function drawAimLine() {
        if (gameState.phase !== 'aiming') return;

        // v135: the line swings while the player times the release
        const aimDeg = parseFloat(document.getElementById('aim-slider').value) + LineBar.offset();
        const timing = LineBar.state();
        const aimRad = aimDeg * Math.PI / 180;
        const startX = 0;
        const startY = P.hack + 1.0;

        {
            // Straight dashed aim line (every mode)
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
        if (gameState.lesson) return; // the lesson card is there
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
    // stay on the main thread.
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
    // speed: 1 = real time, normal play = CurlingPhysics.PLAY_SPEED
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
        gameState.simSpeed = speed || 2 * CurlingPhysics.PLAY_SPEED; // a replay is a quick look back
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
    // --------------------------------------------------------
    // WATCHING A BEST SHOT
    // On a board of its own: a game against the computer is saved first and
    // waits. When the rocks stop they stay put, and a card asks what's next.
    // --------------------------------------------------------
    function playBestShot(shot) {
        LocalGame.park();
        gameState.botMode = false;
        resetGame();
        document.getElementById('tutorial-overlay').style.display = 'none';
        document.querySelectorAll('.tutorial-highlight').forEach(el => el.classList.remove('tutorial-highlight'));
        document.getElementById('lobby-screen').style.display = 'none';
        document.body.classList.add('watching');

        gameState._bestShot = shot;
        const still = (stones) => (stones || []).map(s => ({ ...s, vx: 0, vy: 0, omega: 0, angle: s.angle || 0, moving: false, active: s.active !== false }));
        gameState.stones = still(shot.preThrowStones);

        const params = shot.throwParams;
        const speed = CurlingPhysics.weightToSpeed(params.weight);
        const aimRad = params.aim * Math.PI / 180;
        const startY = P.hack + 1.0;
        const team = shot.throwerTeam || 'red';
        const stone = createStone(team, 0, startY, speed * Math.sin(aimRad), speed * Math.cos(aimRad),
            CurlingPhysics.rotationsToAngularVelocity(params.spinAmount, speed) * params.spinDir);
        stone.moving = true;
        gameState.stones.push(stone);
        gameState.deliveredStone = stone;
        stoneTrail = [{ x: 0, y: startY }];

        gameState.isReplaying = true;
        gameState.phase = 'delivering';
        gameState.currentTeam = team;
        VIEW.followStone = true;
        SplitWatch.start(params.weight);

        const timeline = params.sweepTimeline && params.sweepTimeline.length ? params.sweepTimeline : null;
        gameState._replaySweepTimeline = timeline;
        gameState.isSweeping = !timeline && !!params.sweepLevel && params.sweepLevel !== 'none';
        if (gameState.isSweeping) gameState.sweepLevel = params.sweepLevel;

        // Also called early, by Skip or on coming back from another app
        const gs = gameState;
        gameState._replayRestore = () => {
            if (gameState !== gs || !gs.isReplaying) return;
            if (gs.stones.some(s => s.moving) && shot.finalStones) {
                gs.stones = still(shot.finalStones);
                gs.deliveredStone = null;
            }
            gs.isReplaying = false;
            gs._replayRestore = null;
            gs._replaySweepTimeline = null;
            gs.isSweeping = false;
            gs.phase = 'watched'; // nobody's turn: the board just stays as it is
            VIEW.followStone = false;
            SplitWatch.hide();
            showBestShotLabels(shot);
            refreshShotTools();
            askAfterBestShot(shot);
        };
        showBestShotLabels(shot);
        refreshShotTools();
    }

    function showBestShotLabels(shot) {
        const label = document.getElementById('current-team-label');
        label.textContent = 'Best shot';
        label.style.color = '#fff';
        document.getElementById('stones-remaining').textContent = 'by ' + (shot.name || shot.username);
        document.getElementById('throw-btn').style.display = 'none';
        document.getElementById('sweep-toggle-btn').style.display = 'none';
        document.getElementById('spin-buttons').classList.remove('pick');
    }

    function askAfterBestShot(shot) {
        const votes = shot.voteCount + (shot.voteCount === 1 ? ' vote' : ' votes');
        const text = shot.isSelf ? `Your shot has ${votes} so far.`
            : shot.hasVoted ? `You voted for this shot. It has ${votes}.`
            : `What did you think? This shot has ${votes}.`;
        const buttons = [['All shots', closeBestShot], ['Watch again', () => playBestShot(shot)]];
        if (!shot.isSelf && !shot.hasVoted) {
            buttons.push(['\u2B50 Vote', () => { voteForShot(shot); askAfterBestShot(shot); }]);
        }
        showLessonCard('good', text, buttons);
    }

    function closeBestShot() {
        resetGame();
        renderBestShots(bestShots);
        showLobbyPanel('lobby-best-shots-panel');
        CurlingNetwork.sendGetBestShots(); // new votes may have come in
    }

    // Shown as counted right away; the server's answer corrects it if need be
    function voteForShot(shot) {
        if (shot.isSelf || shot.hasVoted) return;
        shot.hasVoted = true;
        shot.voteCount++;
        CurlingNetwork.sendVoteShot(shot.id);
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
                physicsAccumulator += frameTime * gameState.simSpeed; // same rate as the server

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
        drawLessonZone();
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
        if (gameState.phase === 'aiming') setupTurnControls();
    });

    document.getElementById('spin-ccw').addEventListener('click', () => {
        document.getElementById('spin-ccw').classList.add('active');
        document.getElementById('spin-cw').classList.remove('active');
        document.getElementById('spin-value').textContent = 'Out-turn';
        if (gameState.phase === 'aiming') setupTurnControls();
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
        hideLesson();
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
            simSpeed: CurlingPhysics.PLAY_SPEED,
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
        for (const level of ['none', 'light', 'hard']) {
            document.getElementById('sweep-' + level).classList.toggle('active', level === 'none');
        }
        _freshThrowKey = '';

        updateUI();
        if (!gameState.onlineMode) setupTurnControls();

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
        if (gameState.phase === 'aiming') {
            if (isBotTurn()) triggerBotTurn();
            else setupTurnControls();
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
        if (gameState.phase === 'aiming') setupTurnControls();
        else enableControlsForHuman();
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

    // One panel at a time, over the home screen
    function showLobbyPanel(panelId) {
        const panels = ['lobby-opening-panel', 'lobby-queue-panel', 'lobby-starting-panel', 'auth-panel', 'lobby-friends-panel', 'lobby-leaderboard-panel', 'lobby-history-panel', 'lobby-best-shots-panel', 'play-friend-panel', 'name-panel', 'visitors-panel', 'get-app-panel'];
        panels.forEach(id => {
            document.getElementById(id).style.display = id === panelId ? 'flex' : 'none';
        });
        const lobby = document.getElementById('lobby-screen');
        lobby.style.display = 'flex';
        lobby.scrollTop = 0;
        homeOpen = false;
        document.getElementById('welcome-screen').style.display = 'none';
    }

    const lobbyPanelOpen = (id) => document.getElementById('lobby-screen').style.display !== 'none' &&
        document.getElementById(id).style.display !== 'none';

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

    // v140: "🇺🇸 Brian D." with @brian22 under it, so two Brians are never mixed
    // up. The server only lets letters into names, so they are safe in HTML.
    const withFlag = (p) => (countryToFlag(p.country) + ' ' + (p.name || p.username || '')).trim();
    const who = (p) => `<span class="who">${withFlag(p)}${p.username && p.name && p.name !== p.username ? `<small>@${p.username}</small>` : ''}</span>`;
    const whoText = (p) => withFlag(p) + (p.name && p.name !== p.username ? ` (@${p.username})` : '');
    const myName = () => localStorage.getItem('curling_name') || localStorage.getItem('curling_username');
    const nameOfOpponent = (fallback) => gameState.opponentInfo ? gameState.opponentInfo.name || gameState.opponentInfo.username : fallback;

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
        const myLabel = myFlag + (myName() ? ' ' + myName() + ' (you)' : ' You');
        const oppLabel = oppFlag + ' ' + nameOfOpponent('Guest');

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

        nameLabel.innerHTML = who(opponent);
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

        const myCountry = localStorage.getItem('curling_country') || '';
        const oppInfo = gameState.opponentInfo;
        const myFlag = countryToFlag(myCountry);
        const oppFlag = countryToFlag(oppInfo ? oppInfo.country : '');

        let html = `<span style="color:#fff">${myFlag} ${myName() || 'You'}</span> <span>vs</span> <span style="color:#fff">${oppFlag} ${nameOfOpponent('Guest')}</span>`;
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
            const rankHtml = f.rank ? `<span class="rank-badge friend-rank" style="background:${f.rank.color}">${f.rank.name}</span>` : '';
            return `<div class="friend-item" data-user-id="${f.userId}">
                <div class="friend-status-dot ${f.status}"></div>
                <span class="friend-name">${who(f)}</span>
                ${rankHtml}
                <span class="friend-status-text">${statusLabel}</span>
                <button class="friend-invite-btn" data-user-id="${f.userId}">Invite</button>
                <button class="friend-remove-btn" data-user-id="${f.userId}" title="Remove friend">\u2715</button>
            </div>`;
        }).join('');

        container.querySelectorAll('.friend-invite-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                btn.disabled = true;
                inviteFriend(parseInt(btn.dataset.userId));
            });
        });

        container.querySelectorAll('.friend-remove-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const userId = parseInt(btn.dataset.userId);
                const friend = friendsList.find(f => f.userId === userId);
                if (friend && confirm('Remove ' + (friend.name || friend.username) + ' from your friends?')) CurlingNetwork.removeFriend(userId);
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
                <span class="lb-name">${who(p)}</span>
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
                <span class="history-opp">${who({ username: g.oppUsername, name: g.oppName, country: g.oppCountry })}
                    <span class="rank-badge" style="background:${badgeColor};color:${badgeText}">${g.oppRank.name}</span>
                </span>
                <span class="history-score">${g.myScore} - ${g.oppScore}</span>
                <span class="history-ends">${g.ends} ends</span>
                <span class="history-date">${dateStr}</span>
            </div>`;
        }).join('');
    }

    // v120: Render Best Shot of the Week list
    let bestShots = [];

    function renderBestShots(shots) {
        bestShots = shots || [];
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

        container.innerHTML = shots.map((shot, i) => {
            const rank = i + 1;
            const rankClass = rank <= 3 ? ' bs-rank-' + rank : '';
            const badgeColor = shot.rank ? shot.rank.color : '#888';
            const badgeText = (badgeColor === '#ffd54f' || badgeColor === '#e0e0e0') ? '#333' : '#fff';
            const badgeName = shot.rank ? shot.rank.name : '';
            const votedClass = shot.hasVoted || shot.isSelf ? ' voted' : '';
            const voteDisabled = (shot.isSelf || shot.hasVoted) ? ' disabled' : '';

            return `<div class="best-shot-row">
                <span class="bs-rank${rankClass}">#${rank}</span>
                <span class="bs-name">${who(shot)}
                    <span class="rank-badge" style="background:${badgeColor};color:${badgeText}">${badgeName}</span>
                </span>
                <span class="bs-votes">${shot.voteCount}\u2B50</span>
                <button class="bs-play-btn" data-shot-index="${i}">\u25B6 Play</button>
                <button class="bs-vote-btn${votedClass}" data-shot-id="${shot.id}"${voteDisabled}>${shot.isSelf ? 'Yours' : shot.hasVoted ? 'Voted' : 'Vote'}</button>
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
                voteForShot(shots.find(s => s.id === parseInt(btn.dataset.shotId)));
                renderBestShots(shots);
            });
        });
    }

    // The number on the app icon (home screen installs)
    function updateAppBadge(count) {
        if (!('setAppBadge' in navigator)) return;
        (count > 0 ? navigator.setAppBadge(count) : navigator.clearAppBadge()).catch(() => { });
    }

    // --------------------------------------------------------
    // HOME: invites and games waiting for you, then games waiting on them
    // --------------------------------------------------------
    const isSignedIn = () => !!localStorage.getItem('curling_token');

    function timeAgo(dateStr) {
        if (!dateStr) return '';
        const mins = Math.floor((Date.now() - new Date(dateStr).getTime()) / 60000);
        if (mins < 1) return 'just now';
        if (mins < 60) return mins + 'm ago';
        const hrs = Math.floor(mins / 60);
        return hrs < 24 ? hrs + 'h ago' : Math.floor(hrs / 24) + 'd ago';
    }

    function homeCard(g) {
        const ends = (g.totalEnds || 4) + ' ends';
        const wantsYou = g.isPendingInvite || g.isMyTurn;
        const message = g.unread && g.unread.length ? `<small class="home-game-message">\u{1F4AC} ${g.unread[g.unread.length - 1]}</small>` : '';
        const opponent = who({ username: g.opponentUsername, name: g.opponentName, country: g.opponentCountry });
        const card = (title, sub, act, label, x, xLabel) => `<div class="home-game${wantsYou ? ' wants-you' : ''}">
                <button type="button" class="home-game-main" data-act="${act}" data-code="${g.gameCode}">
                    <span class="home-game-text"><strong>${title}</strong><small>${sub}</small>${message}</span>
                    <span class="home-game-go">${label}</span>
                </button>
                <button type="button" class="home-game-x" data-act="${x}" data-code="${g.gameCode}" aria-label="${xLabel}" title="${xLabel}">\u2715</button>
            </div>`;
        if (g.isPendingInvite) return card(g.opponentName ? opponent : 'Someone', 'Invited you \u00B7 ' + ends, 'join', 'Play', 'decline', 'Decline invite');
        if (g.isWaiting) {
            return card(g.invitedUsername ? who({ username: g.invitedUsername, name: g.invitedName, country: g.invitedCountry }) : 'Your invite link', (g.invitedUsername ? 'Has not answered yet' : 'Nobody has joined yet') + ' \u00B7 ' + ends,
                'share', 'Send link', 'cancel', 'Cancel this game');
        }
        const [mine, theirs] = g.myTeam === 'red' ? [g.redScore, g.yellowScore] : [g.yellowScore, g.redScore];
        const dot = `<span class="presence-dot" style="background:${g.opponentOnline ? '#4caf50' : '#888'}"></span>`;
        return card(dot + (g.opponentName ? opponent : 'Opponent'),
            `End ${g.currentEnd || 1} of ${g.totalEnds || 4} \u00B7 You ${mine || 0}\u2013${theirs || 0}` + (g.isMyTurn ? '' : ` \u00B7 ${timeAgo(g.lastMoveAt)}`),
            'play', g.isMyTurn ? 'Play' : 'Their turn', 'forfeit', 'Forfeit this game');
    }

    const friendRequestCard = (r) => `<div class="home-game wants-you">
                <button type="button" class="home-game-main" data-act="friend-yes" data-code="${r.id}">
                    <span class="home-game-text"><strong>${who(r)}</strong><small>Wants to be your friend</small></span>
                    <span class="home-game-go">Accept</span>
                </button>
                <button type="button" class="home-game-x" data-act="friend-no" data-code="${r.id}" aria-label="Decline friend request" title="Decline friend request">\u2715</button>
            </div>`;

    function renderHomeGames() {
        const games = isSignedIn() ? myGamesList : [];
        const requests = isSignedIn() ? pendingRequests.incoming : [];
        const section = (title, list) => list.length ? `<h2>${title}</h2>` + list.map(homeCard).join('') : '';
        const active = games.filter(g => !g.isPendingInvite && !g.isWaiting);
        document.getElementById('home-now').innerHTML =
            section('Invites', games.filter(g => g.isPendingInvite)) + section('Your turn', active.filter(g => g.isMyTurn)) +
            (requests.length ? '<h2>Friend requests</h2>' + requests.map(friendRequestCard).join('') : '');
        document.getElementById('home-waiting').innerHTML =
            section('Waiting', [...active.filter(g => !g.isMyTurn), ...games.filter(g => g.isWaiting)]);
        document.getElementById('welcome-subtitle').style.display = games.length || requests.length ? 'none' : '';
    }

    function onHomeGameTap(e) {
        const btn = e.target.closest('button[data-act]');
        if (!btn) return;
        const code = btn.dataset.code;
        const drop = () => {
            myGamesList = myGamesList.filter(g => g.gameCode !== code);
            renderHomeGames();
        };
        switch (btn.dataset.act) {
            case 'friend-yes': btn.disabled = true; whenSignedIn(() => CurlingNetwork.acceptFriendRequest(parseInt(code))); break;
            case 'friend-no': btn.disabled = true; whenSignedIn(() => CurlingNetwork.denyFriendRequest(parseInt(code))); break;
            case 'join': openFromAlert(code, true); break;
            case 'play': openFromAlert(code, false); break;
            case 'share': shareGameLink(code).then(result => {
                if (result === 'copied') showLobbyToast('Link copied. Paste it to your friend.');
                if (result === 'shown') { showPlayFriend(); showInviteLink(code, 'Copy this link and send it to your friend:'); }
            }); break;
            case 'decline': whenSignedIn(() => CurlingNetwork.sendDeclineInvite(code)); drop(); break;
            case 'cancel':
                if (confirm('Cancel this game?')) {
                    if (unsentCode === code) unsentCode = null; whenSignedIn(() => CurlingNetwork.sendCancelGame(code)); drop(); }
                break;
            case 'forfeit':
                if (confirm('Forfeit this game? Your opponent will win.')) { whenSignedIn(() => CurlingNetwork.sendForfeitGame(code)); drop(); }
                break;
        }
    }
    document.getElementById('home-now').addEventListener('click', onHomeGameTap);
    document.getElementById('home-waiting').addEventListener('click', onHomeGameTap);

    // --------------------------------------------------------
    // SIGNING IN: whenSignedIn(fn) runs fn now, or right after the connection
    // and login (or sign-up) that it takes to get there
    // --------------------------------------------------------
    let signedInNow = false; // on this connection
    let afterSignIn = null;

    function updateHomeAccount() {
        const on = isSignedIn();
        document.getElementById('user-info-bar').style.display = on ? 'flex' : 'none';
        document.getElementById('logged-in-as').textContent = on ? whoText({
            username: localStorage.getItem('curling_username'), name: localStorage.getItem('curling_name'), country: localStorage.getItem('curling_country'),
        }) : '';
        if (!on) for (const id of ['add-name-btn', 'home-visitors']) document.getElementById(id).style.display = 'none';
        document.getElementById('home-log-in').style.display = on ? 'none' : '';
        document.getElementById('auth-logout').style.display = on ? '' : 'none';
        PushSetup.updateButtons();
    }

    function goOnline() {
        const fresh = !CurlingNetwork.isConnected();
        if (fresh) signedInNow = false;
        return CurlingNetwork.connect(SERVER_URL).then(() => {
            if (!googleClientId) CurlingNetwork.sendGetGoogleClientId();
            if (isSignedIn() && !signedInNow) CurlingNetwork.sendTokenLogin(localStorage.getItem('curling_token'));
        });
    }

    function whenSignedIn(fn) {
        if (isSignedIn() && signedInNow && CurlingNetwork.isConnected()) { fn(); return; }
        afterSignIn = fn;
        if (!isSignedIn()) {
            if (!_pendingJoinCode) document.getElementById('join-invite-banner').style.display = 'none';
            showAuthPanel();
        }
        goOnline().catch((err) => {
            console.error('[CONNECT] Failed to connect to server:', err);
            showLobbyToast('No connection. Check your internet and try again.');
            if (!isSignedIn()) { clearPendingGame(); showWelcome(); }
            // A game keeps waiting for the connection; anything else must not pop up later
            if (!_pendingJoinCode && !_pendingResumeCode) afterSignIn = null;
        });
    }

    // Login and sign-up forms: the connection may have dropped while the player
    // was off in a password app
    function sendWhenOnline(send) {
        goOnline().then(send).catch(() => showLobbyToast('No connection. Check your internet and try again.'));
    }

    // A game from an alert, an invite, a link or the home screen
    function openFromAlert(code, isInvite) {
        if (gameState.onlineMode && gameState.roomCode === code) {
            CurlingNetwork.requestState();
            return;
        }
        _pendingJoinCode = isInvite ? code : null;
        _pendingResumeCode = isInvite ? null : code;
        if (isSignedIn()) showLobbyPanel('lobby-opening-panel');
        whenSignedIn(openPendingGame);
        document.getElementById('join-invite-banner').style.display = 'none';
        if (isInvite && !isSignedIn()) showInviteGreeting();
    }

    // Someone opened a friend's link signed out: say who invited them and what to do
    function showInviteGreeting(from) {
        document.getElementById('join-invite-title').textContent = '\u{1F94C} ' + (from || 'A friend') + ' wants to play you at curling!';
        document.getElementById('join-invite-text').textContent = "Sign up and you're in the game. It's free.";
        document.getElementById('join-invite-banner').style.display = 'block';
        if (!from) goOnline().then(() => CurlingNetwork.sendGetInvite(_pendingJoinCode)).catch(() => { /* whenSignedIn says so */ });
    }

    // The codes stay pending until the server answers, so a connection that
    // drops right now asks again when it is back
    function openPendingGame() {
        showLobbyPanel('lobby-opening-panel');
        if (_pendingJoinCode) CurlingNetwork.joinRoom(_pendingJoinCode);
        else CurlingNetwork.sendResumeGame(_pendingResumeCode);
    }

    function clearPendingGame() {
        _pendingJoinCode = _pendingResumeCode = null;
    }

    // --------------------------------------------------------
    // PLAY A FRIEND: a link for anyone, one tap for friends
    // --------------------------------------------------------
    const onGameCreated = []; // what to do with each game we asked for, in order
    let unsentCode = null;    // a game whose link was not sent after all

    function createGame(then) {
        if (unsentCode) {
            const code = unsentCode;
            unsentCode = null;
            then(code);
            return;
        }
        whenSignedIn(() => {
            onGameCreated.push(then);
            CurlingNetwork.sendCreateAsyncGame(parseInt(document.querySelector('#friend-ends-selector .ends-btn.active').dataset.ends));
        });
    }

    function inviteFriend(userId) {
        createGame(code => CurlingNetwork.sendGameInvite(userId, code));
    }

    // Phones get their own share sheet; computers get the link copied
    async function shareGameLink(code) {
        const url = gameLink(code);
        const text = 'Play me at curling! Tap to join my game:';
        if (navigator.share && window.matchMedia('(pointer: coarse)').matches) {
            try {
                await navigator.share({ title: 'Online Curling', text, url });
                return 'shared';
            } catch (e) {
                if (e.name === 'AbortError') return 'cancelled';
            }
        }
        try {
            await navigator.clipboard.writeText(text + ' ' + url);
            return 'copied';
        } catch (_) {
            return 'shown';
        }
    }
    const gameLink = (code) => window.location.origin + '/?join=' + code;

    function showInviteLink(code, message) {
        document.getElementById('invite-link-result').style.display = 'block';
        document.getElementById('invite-link-msg').textContent = message;
        document.getElementById('invite-link-text').value = gameLink(code);
    }

    function showPlayFriend() {
        showLobbyPanel('play-friend-panel');
        document.getElementById('invite-link-result').style.display = 'none';
        document.getElementById('invite-link-btn').disabled = false;
        renderPlayFriendList();
        CurlingNetwork.getFriendsList();
    }

    function renderPlayFriendList() {
        const list = document.getElementById('play-friend-list');
        const order = { online: 0, in_game: 1, offline: 2 };
        list.innerHTML = [...friendsList].sort((a, b) => order[a.status] - order[b.status]).map(f => `<div class="friend-item">
                <div class="friend-status-dot ${f.status}"></div>
                <span class="friend-name">${who(f)}</span>
                <button class="friend-invite-btn" data-user-id="${f.userId}">Invite</button>
            </div>`).join('');
        list.querySelectorAll('.friend-invite-btn').forEach(btn => btn.addEventListener('click', () => {
            btn.disabled = true;
            inviteFriend(parseInt(btn.dataset.userId));
        }));
    }

    function renderPendingRequests(incoming, outgoing) {
        pendingRequests = { incoming, outgoing };
        renderHomeGames();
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
                <span class="request-name">${who(req)}</span>
                <small>wants to be your friend</small>
                <button class="request-accept-btn" data-user-id="${req.id}">Accept</button>
                <button class="request-deny-btn" data-user-id="${req.id}">Deny</button>
            </div>`;
        });
        outgoing.forEach(req => {
            html += `<div class="friend-request-item">
                <span class="request-name">${who(req)}</span>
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
    function showLobbyToast(message, ms) {
        const container = document.getElementById('lobby-toast-container');
        if (!container) return;
        const toast = document.createElement('div');
        toast.className = 'lobby-toast';
        toast.textContent = message;
        if (ms) toast.style.animationDuration = ms + 'ms';
        container.appendChild(toast);
        setTimeout(() => { toast.remove(); }, ms || 3000);
    }

    // ---- QUICK CHAT ----
    function showChatToast(text, from) {
        const container = document.getElementById('chat-toast-container');
        const toast = document.createElement('div');
        toast.className = 'chat-toast';
        const name = document.createElement('span');
        name.className = 'chat-from';
        name.textContent = from + ':';
        toast.append(name, text);
        container.appendChild(toast);
        setTimeout(() => { toast.remove(); }, 3000);
    }

    // v139: The messages of the game on screen. Opening Chat marks them read.
    const chatBtn = document.getElementById('chat-btn');
    const chatPopup = document.getElementById('chat-popup');
    let chatMessages = [];
    let chatCode = null;    // the game they belong to
    let chatSeenId = 0;     // newest unread message already shown as a toast

    const chatOpen = () => chatPopup.style.display !== 'none';

    // On entering a game, and again after every reconnect
    function loadMessages(code) {
        if (chatCode !== code) {
            chatCode = code;
            chatMessages = [];
            renderChat();
        }
        CurlingNetwork.sendGetMessages(code);
    }

    function readMessages() {
        if (!chatMessages.some(m => m.unread) || !CurlingNetwork.sendReadMessages(chatCode)) return;
        chatMessages.forEach(m => { m.unread = false; });
        const game = myGamesList.find(g => g.gameCode === chatCode);
        if (game) game.unread = [];
    }

    function renderChat() {
        if (chatOpen()) readMessages();
        const unread = chatMessages.some(m => m.unread);
        chatBtn.classList.toggle('has-unread', unread);
        chatBtn.title = unread ? 'New message' : 'Send a message';
        const log = document.getElementById('chat-log');
        log.replaceChildren(...chatMessages.map(m => {
            const row = document.createElement('div');
            row.className = 'chat-line' + (m.mine ? ' mine' : '');
            const when = document.createElement('small');
            when.textContent = timeAgo(m.at);
            row.append(m.text, when);
            return row;
        }));
        log.scrollTop = log.scrollHeight;
    }

    chatBtn.addEventListener('click', () => {
        chatPopup.style.display = chatOpen() ? 'none' : 'flex';
        renderChat();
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
            if (!CurlingNetwork.sendChatMessage(text)) {
                showLobbyToast('No connection. Your message was not sent.');
                return;
            }
            chatMessages.push({ text, mine: true, at: new Date().toISOString() });
            // The server takes one message a second
            const presets = document.querySelectorAll('.chat-preset');
            presets.forEach(b => { b.disabled = true; });
            setTimeout(() => presets.forEach(b => { b.disabled = false; }), 1200);
            const username = myName() || 'You';
            showChatToast(text, username);
            chatPopup.style.display = 'none';
        });
    });

    // ---- TUTORIAL ----
    const tutorialSteps = [
        { text: 'Adjust the Aim slider to angle your shot left or right.', target: 'aim-slider' },
        { text: 'Set Weight to control power \u2014 from a soft Guard to a hard Takeout.', target: 'weight-slider' },
        { text: 'Pick In or Out for every throw \u2014 it decides which way the stone curls.', target: 'spin-buttons' },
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
        _freshThrowKey = ''; // these are the opponent's settings, never ours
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
            // Frames pause while the app is in the background: don't finish
            // the opponent's animation on top of our own turn
            if (!gameState._opponentThrowPending) return;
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

    let googleClientId = null;
    let googleButtonShown = false;
    let loadGoogleScript = null;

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
            document.getElementById('mode-online').classList.add('active');
            for (const id of ['mode-1p', 'mode-2p']) document.getElementById(id).classList.remove('active');
            for (const id of ['difficulty-selector', 'ends-selector-local']) document.getElementById(id).classList.add('hidden');
            document.getElementById('chat-btn').style.display = '';
            document.getElementById('sync-btn').style.display = '';
            loadMessages(gameState.roomCode);
            updateModeUI();
            if (localStorage.getItem('curling_token')) CurlingNetwork.sendGetMyGames();
        }

        CurlingNetwork.onGameStart(({ yourTeam, opponent, totalEnds, isAsync, roomCode, opponentOnline, gameState: snap }) => {
            // A friend joined the game we made while we play the computer: don't
            // take the board away, just let them know (onInviteAccepted)
            if (isAsync && yourTeam === 'red' && LocalGame.onScreen()) {
                CurlingNetwork.sendLeaveCurrentGame();
                CurlingNetwork.forgetGame();
                return;
            }
            clearPendingGame();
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

        CurlingNetwork.onInviteInfo(({ code, found, from }) => {
            if (code !== _pendingJoinCode || isSignedIn()) return;
            if (found) { if (from) showInviteGreeting(from); return; }
            // Don't make them sign up only to find out the game is gone
            clearPendingGame();
            afterSignIn = showWelcome;
            document.getElementById('join-invite-title').textContent = 'That game is no longer open';
            document.getElementById('join-invite-text').textContent = 'Ask your friend for a new link, or sign up and invite them.';
        });

        CurlingNetwork.onRoomError(({ error, code }) => {
            clearPendingGame();
            showWelcome();
            showLobbyToast(error === 'Room not found' ? 'That game is no longer open. Ask your friend for a new link.'
                : error === 'Room is full' ? 'That game already has two players.' : error, 7000);
        });

        CurlingNetwork.onQueueWaiting(() => {
            showLobbyPanel('lobby-queue-panel');
        });

        CurlingNetwork.onRoomExpired(() => {
            showWelcome();
        });

        // Rejoined our seat (after reconnect, app switch, reload, push tap, deploy)
        CurlingNetwork.onReconnected(({ yourTeam, gameState: serverState, opponent, isAsync, roomCode, opponentOnline }) => {
            console.log('[GAME] onReconnected: team=' + yourTeam + ' room=' + roomCode + ' seq=' + (serverState && serverState.seq));
            clearPendingGame();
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
            console.log('[GAME] onDisconnect');
            signedInNow = false;
            if (!gameState.onlineMode) return; // a game against the computer plays on
            document.getElementById('throw-btn').disabled = true;
            ConnStatus.show('Reconnecting…');
        });

        CurlingNetwork.onSocketReopened(({ inGame }) => {
            if (!inGame) ConnStatus.ok();
        });

        CurlingNetwork.onReconnectFailed(({ reason } = {}) => {
            console.log('[GAME] onReconnectFailed reason=' + reason);
            ConnStatus.ok();
            clearPendingGame();
            const gone = reason === 'not_found' ? 'That game has ended.' : 'Could not open that game.';
            if (!gameState.onlineMode) {
                // Picked from a list; whatever was on screen stays as it was
                if (lobbyPanelOpen('lobby-opening-panel')) showWelcome();
                CurlingNetwork.sendGetMyGames();
                showLobbyToast(gone);
                return;
            }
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
            showWelcome();
            if (isSignedIn()) showLobbyToast(gone);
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
            renderPlayFriendList();
        });

        CurlingNetwork.onPendingRequests(({ incoming, outgoing }) => {
            pendingRequests = { incoming: incoming || [], outgoing: outgoing || [] };
            renderPendingRequests(pendingRequests.incoming, pendingRequests.outgoing);
        });

        CurlingNetwork.onFriendRequestSent((to) => {
            const successEl = document.getElementById('friend-add-success');
            successEl.textContent = 'Friend request sent to ' + whoText(to) + '. You\u2019ll hear when they accept.';
            successEl.style.display = 'block';
            document.getElementById('friend-add-error').style.display = 'none';
            document.getElementById('friend-username-input').value = '';
            setTimeout(() => { successEl.style.display = 'none'; }, 6000);
            CurlingNetwork.getPendingRequests();
        });

        CurlingNetwork.onFriendRequestReceived((from) => {
            showLobbyToast('\u{1F91D} ' + whoText(from) + ' wants to be your friend' + (homeOpen ? '' : '. Answer on the home screen.'), 8000);
            // Refresh pending requests to update badge and list
            CurlingNetwork.getPendingRequests();
        });

        CurlingNetwork.onFriendRequestAccepted((friend) => {
            showLobbyToast('\u{1F91D} You and ' + whoText(friend) + ' are now friends!', 6000);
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

        CurlingNetwork.onFriendRemoved(({ userId: friendId }) => {
            friendsList = friendsList.filter(f => f.userId !== friendId);
            renderFriendsList(friendsList);
            renderPlayFriendList();
        });

        CurlingNetwork.onFriendPresence(({ userId, status }) => {
            const friend = friendsList.find(f => f.userId === userId);
            if (friend) {
                friend.status = status;
                renderFriendsList(friendsList);
            }
        });

        CurlingNetwork.onGameInviteSent(({ toUsername }) => {
            if (lobbyPanelOpen('play-friend-panel') || lobbyPanelOpen('lobby-friends-panel')) showWelcome();
            showLobbyToast('Invite sent to ' + toUsername + '. It starts when they tap Play.', 5000);
        });

        CurlingNetwork.onGameInviteReceived(({ inviteId, fromUsername, fromRank, gameCode }) => {
            // v127b: For async game invites, refresh My Games instead of popup
            if (gameCode) {
                CurlingNetwork.sendGetMyGames();
                if (!homeOpen) showLobbyToast(fromUsername + ' invited you to a game!', 5000);
                return;
            }
            showGameInvite(inviteId, fromUsername, fromRank, gameCode);
        });

        CurlingNetwork.onGameInviteError(({ error }) => {
            showLobbyToast(error);
            CurlingNetwork.sendGetMyGames();
        });

        CurlingNetwork.onGameInviteDenied(({ byUsername }) => {
            showLobbyToast((byUsername || 'Your friend') + ' can\u2019t play right now.', 5000);
            CurlingNetwork.sendGetMyGames();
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
            const here = gameState.onlineMode && gameState.roomCode === gameCode;
            showLobbyToast((username || 'Your opponent') + ' joined your game' + (here ? '!' : '. It\u2019s your turn there.'), 5000);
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
                    const name = nameOfOpponent('Opponent');
                    showGameToast(online ? name + ' is back' : name + ' stepped away — we’ll notify them when it’s their turn', online ? 2500 : 4500);
                }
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

        CurlingNetwork.onVoteShotResult(({ success, error }) => {
            if (success) return; // already shown
            showLobbyToast(error || 'Your vote was not counted. Please try again.');
            CurlingNetwork.sendGetBestShots();
        });

        // ---- ASYNC MULTIPLAYER (v123) ----
        CurlingNetwork.onMyGames(({ games }) => {
            myGamesList = games || [];
            // Kept so the next visit opens with the list in place
            try { localStorage.setItem('curling_my_games', JSON.stringify(myGamesList)); } catch (_) { }
            renderHomeGames();
            renderGameSwitcher();
            updateAppBadge(myGamesList.filter(g => g.isMyTurn || g.isPendingInvite).length);
        });

        CurlingNetwork.onAsyncGameCreated(({ code }) => {
            const then = onGameCreated.shift();
            if (then) then(code);
            CurlingNetwork.sendGetMyGames();
        });

        CurlingNetwork.onGameLeft(() => {
            // v132: exitGame() already switched the screen; just refresh the list
            if (!gameState.onlineMode) CurlingNetwork.sendGetMyGames();
        });

        CurlingNetwork.onGameForfeited(() => {
            // Our forfeit was confirmed — refresh My Games
            CurlingNetwork.sendGetMyGames();
        });

        CurlingNetwork.onOpponentForfeited(({ username, gameCode }) => {
            if (gameState.onlineMode && (!gameCode || gameCode === gameState.roomCode)) returnToMyGames();
            showLobbyToast(username + ' forfeited. You win!', 6000);
        });

        // ---- CHAT ----
        CurlingNetwork.onChatMessage(({ text, from, gameCode }) => {
            showChatToast(text, from);
            if (!gameState.onlineMode || (gameCode && gameCode !== gameState.roomCode)) return;
            chatMessages.push({ text, mine: false, unread: true, at: new Date().toISOString() });
            renderChat();
        });

        CurlingNetwork.onMessages(({ code, messages }) => {
            if (code !== chatCode) return;
            chatMessages = messages;
            // Sent while we were away: say the latest one, once
            const latest = messages.filter(m => m.unread).pop();
            if (latest && latest.id > chatSeenId && !chatOpen() && gameState.onlineMode) {
                showChatToast(latest.text, nameOfOpponent('Opponent'));
            }
            if (latest) chatSeenId = Math.max(chatSeenId, latest.id);
            renderChat();
        });

        // ---- AUTH HANDLERS ----
        CurlingNetwork.onAuthSuccess(({ token, username, rank }) => {
            localStorage.setItem('curling_token', token);
            localStorage.setItem('curling_username', username);
            localStorage.setItem('curling_has_account', '1');
            signedInNow = true;
            updateHomeAccount();
            // Show rank badge
            if (rank) {
                updateRankBadge(rank);
            }
            const next = afterSignIn;
            afterSignIn = null;
            if (_pendingJoinCode || _pendingResumeCode) openPendingGame();
            else if (next) next();
            else if (lobbyPanelOpen('auth-panel')) showWelcome();
            CurlingNetwork.sendGetProfile();
            // v130: Subscribe silently if already allowed; otherwise show the
            // "Turn alerts" button (iOS only allows the prompt from a tap)
            PushSetup.init();
            updateModeUI();
            CurlingNetwork.sendGetMyGames();
            CurlingNetwork.getFriendsList();
            CurlingNetwork.getPendingRequests();
        });

        CurlingNetwork.onVapidKey(({ key }) => {
            PushSetup.onVapidKey(key);
        });

        // Something in a game or invite failed. The player stays signed in.
        CurlingNetwork.onGameError(({ error }) => {
            onGameCreated.length = 0;
            document.getElementById('invite-link-btn').disabled = false;
            if (lobbyPanelOpen('lobby-opening-panel')) { clearPendingGame(); showWelcome(); }
            else CurlingNetwork.sendGetMyGames();
            showLobbyToast(error, 5000);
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
            localStorage.removeItem('curling_name');
            pendingRequests = { incoming: [], outgoing: [] };
            localStorage.removeItem('curling_my_games');
            myGamesList = [];
            signedInNow = false;
            updateHomeAccount();
            renderHomeGames();
            if (gameState.onlineMode) return; // the game itself rejoined; keep playing
            const message = error === 'Session expired' ? 'Please log in again.'
                : error === 'Not logged in' ? 'Log in or sign up to play online.' : error;
            if (document.getElementById('lobby-screen').style.display === 'none') {
                if (homeOpen) showLobbyToast(message);
                return;
            }
            if (!lobbyPanelOpen('auth-panel')) showAuthPanel();
            const errEl = document.getElementById('auth-error');
            errEl.textContent = message;
            errEl.style.display = 'block';
            if (_pendingJoinCode) showInviteGreeting();
        });

        CurlingNetwork.onProfileData(({ profile }) => {
            if (profile) {
                document.getElementById('user-record').textContent =
                    `${profile.wins}W / ${profile.losses}L / ${profile.draws}D`;
                if (profile.rank) {
                    updateRankBadge(profile.rank);
                }
                localStorage.setItem('curling_country', profile.country || '');
                localStorage.setItem('curling_name', profile.name || '');
                myProfile = profile;
                document.getElementById('home-visitors').style.display = profile.isOwner ? '' : 'none';
                updateHomeAccount();
                // Accounts from before v140: ask once for what others will see
                document.getElementById('add-name-btn').style.display = profile.first_name && profile.country ? 'none' : '';
            }
        });

        CurlingNetwork.onProfileSaved(({ profile, error }) => {
            document.getElementById('name-save-btn').disabled = false;
            if (error) { showNameError(error); return; }
            CurlingNetwork.sendGetProfile();
            showLobbyToast('Saved. Other players see you as ' + whoText(profile) + '.', 5000);
            if (lobbyPanelOpen('name-panel')) showWelcome();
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
            googleClientId = clientId;
            showGoogleButton();
        });

        // v142: Needs both our server's answer and Google's script, and either
        // can be the slow one
        function showGoogleButton() {
            if (!googleClientId || googleButtonShown || typeof google === 'undefined' || !google.accounts) return;
            googleButtonShown = true;
            document.getElementById('google-signin-section').style.display = 'flex';
            google.accounts.id.initialize({
                client_id: googleClientId,
                callback: (response) => {
                    _googleCredential = response.credential;
                    sendWhenOnline(() => CurlingNetwork.sendGoogleLogin(response.credential));
                },
            });
            google.accounts.id.renderButton(
                document.getElementById('google-btn-container'),
                { theme: 'filled_black', size: 'large', width: 280 }
            );
        }
        loadGoogleScript = () => {
            if (googleButtonShown || document.getElementById('google-script')) return;
            const script = document.createElement('script');
            script.id = 'google-script';
            script.async = true;
            script.src = 'https://accounts.google.com/gsi/client';
            script.onload = showGoogleButton;
            script.onerror = () => script.remove(); // tried again when the sign-in screen opens
            document.head.appendChild(script);
        };
        loadGoogleScript();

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
            document.getElementById('google-first-name').value = firstName || '';
            document.getElementById('google-last-name').value = lastName || '';
            // Pre-fill username suggestion from Google first name
            const suggestion = (firstName || name || '').replace(/[^a-zA-Z0-9_]/g, '').substring(0, 20);
            if (suggestion.length >= 3) {
                document.getElementById('google-username').value = suggestion;
            }
        });
    }

    // Online mode button
    document.getElementById('mode-online').addEventListener('click', () => {
        settingsDropdown.classList.remove('open');
        settingsToggle.classList.remove('active');
        if (!gameState.onlineMode) showWelcome();
    });

    // Lobby button handlers
    const homeButton = (id, open) => document.getElementById(id).addEventListener('click', () => whenSignedIn(open));

    homeButton('lobby-queue', () => {
        showLobbyPanel('lobby-queue-panel');
        CurlingNetwork.joinQueue();
    });

    homeButton('home-play-friend', showPlayFriend);

    document.getElementById('home-log-in').addEventListener('click', () => {
        whenSignedIn(showWelcome);
        document.getElementById('auth-login-tab').click();
    });

    document.getElementById('lobby-cancel-opening').addEventListener('click', () => {
        clearPendingGame();
        CurlingNetwork.forgetGame();
        showWelcome();
    });

    document.getElementById('lobby-cancel-queue').addEventListener('click', () => {
        CurlingNetwork.leaveQueue();
        showWelcome();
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
    function showFriends() {
        showLobbyPanel('lobby-friends-panel');
        CurlingNetwork.getFriendsList();
        CurlingNetwork.getPendingRequests();
    }
    homeButton('lobby-friends', showFriends);

    // From a friend alert. A game on screen is kept in My Games.
    function openFriendsFromAlert() {
        if (gameState.onlineMode) {
            if (!gameState.persisted) return;
            exitGame();
        }
        whenSignedIn(showFriends);
    }

    // --------------------------------------------------------
    // v140: YOUR NAME AND FLAG
    // --------------------------------------------------------
    const COUNTRIES = ('AD AE AF AG AL AM AO AR AT AU AZ BA BB BD BE BF BG BH BI BJ BN BO BR BS BT BW BY BZ CA CD CF CG CH CI CL CM CN CO CR CU CV CY CZ ' +
        'DE DJ DK DM DO DZ EC EE EG ER ES ET FI FJ FM FO FR GA GB GD GE GH GL GM GN GQ GR GT GW GY HK HN HR HT HU ID IE IL IN IQ IR IS IT JM JO JP ' +
        'KE KG KH KI KM KN KP KR KW KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MG MH MK ML MM MN MR MT MU MV MW MX MY MZ NA NE NG NI NL NO NP NR NZ ' +
        'OM PA PE PG PH PK PL PR PS PT PW PY QA RO RS RU RW SA SB SC SD SE SG SI SK SL SM SN SO SR SS ST SV SY SZ TD TG TH TJ TL TM TN TO TR TT TV TW TZ ' +
        'UA UG US UY UZ VA VC VE VN VU WS XK YE ZA ZM ZW').split(' ');

    // Every country by name, starting on the one this device is set to.
    // SC is Scotland here (a curling nation), as it has been since the start.
    for (const id of ['reg-country', 'google-country', 'name-country']) {
        const select = document.getElementById(id);
        let names = null;
        try { names = new Intl.DisplayNames(['en'], { type: 'region' }); } catch (_) { /* old browser: codes */ }
        const label = (c) => c === 'SC' ? 'Scotland' : names ? names.of(c) : c;
        COUNTRIES.map(c => [c, label(c)]).sort((a, b) => a[1].localeCompare(b[1])).forEach(([c, text]) => {
            select.add(new Option(countryToFlag(c) + ' ' + text, c));
        });
        const here = ((navigator.language || '').match(/-([A-Z]{2})\b/) || [])[1];
        if (here !== 'SC' && COUNTRIES.includes(here)) select.value = here;
    }

    let myProfile = null;

    function showNameError(message) {
        const el = document.getElementById('name-error');
        el.textContent = message || '';
        el.style.display = message ? 'block' : 'none';
    }

    function showNamePanel() {
        const p = myProfile || {};
        document.getElementById('name-first').value = p.first_name || '';
        document.getElementById('name-last').value = p.last_name || '';
        if (p.country) document.getElementById('name-country').value = p.country;
        document.getElementById('name-save-btn').disabled = false;
        showNameError('');
        showLobbyPanel('name-panel');
    }
    homeButton('home-visitors', () => {
        showLobbyPanel('visitors-panel');
        CurlingNetwork.sendGetCounts();
    });
    document.getElementById('visitors-back').addEventListener('click', () => showWelcome());
    CurlingNetwork.onCounts(({ days }) => {
        const n = (d, k) => d.counts[k] || 0;
        const row = (d) => [
            new Date(d.day + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
            n(d, 'new') + n(d, 'back'), n(d, 'back'), n(d, 'signup'), n(d, 'invite_opened'),
            n(d, 'computer_start') + ' / ' + n(d, 'computer_done'), n(d, 'online_done'),
        ];
        document.getElementById('visitors-rows').innerHTML = days.map(d => '<tr>' + row(d).map(c => `<td>${c}</td>`).join('') + '</tr>').join('')
            || '<tr><td colspan="7">Nothing counted yet</td></tr>';
    });
    homeButton('add-name-btn', showNamePanel);
    homeButton('logged-in-as', showNamePanel);
    document.getElementById('name-back').addEventListener('click', () => showWelcome());
    document.getElementById('name-save-btn').addEventListener('click', () => {
        const [first, last, country] = ['name-first', 'name-last', 'name-country'].map(id => document.getElementById(id).value.trim());
        const missing = missingName(first, country);
        showNameError(missing);
        if (missing) return;
        document.getElementById('name-save-btn').disabled = true;
        whenSignedIn(() => CurlingNetwork.sendUpdateProfile(first, last, country));
    });

    // What a new player still has to fill in, or ''
    function missingName(first, country) {
        return !/\p{L}/u.test(first) ? 'Enter your first name' : !country ? 'Pick your country' : '';
    }

    document.getElementById('lobby-friends-back').addEventListener('click', () => {
        showWelcome();
    });

    // v117: Leaderboard button handlers
    homeButton('lobby-leaderboard', () => {
        showLobbyPanel('lobby-leaderboard-panel');
        CurlingNetwork.sendGetLeaderboard();
    });

    document.getElementById('lobby-leaderboard-back').addEventListener('click', () => {
        showWelcome();
    });

    // v118: Match History button handlers
    homeButton('lobby-history', () => {
        showLobbyPanel('lobby-history-panel');
        CurlingNetwork.sendGetGameHistory();
    });

    document.getElementById('lobby-history-back').addEventListener('click', () => {
        showWelcome();
    });

    // v120: Best Shots button handlers
    homeButton('lobby-best-shots', () => {
        showLobbyPanel('lobby-best-shots-panel');
        CurlingNetwork.sendGetBestShots();
    });

    document.getElementById('lobby-best-shots-back').addEventListener('click', () => {
        showWelcome();
    });

    // ---- PLAY A FRIEND ----
    document.querySelectorAll('#friend-ends-selector .ends-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('#friend-ends-selector .ends-btn').forEach(b => b.classList.toggle('active', b === btn));
            // The game whose link was never sent has the old length
            if (unsentCode) CurlingNetwork.sendCancelGame(unsentCode);
            unsentCode = null;
        });
    });

    document.getElementById('invite-link-btn').addEventListener('click', () => {
        const btn = document.getElementById('invite-link-btn');
        btn.disabled = true;
        createGame(async (code) => {
            const result = await shareGameLink(code);
            btn.disabled = false;
            if (result === 'cancelled') { unsentCode = code; return; }
            if (result === 'shared') {
                if (lobbyPanelOpen('play-friend-panel')) showWelcome();
                showLobbyToast('The game starts when your friend opens the link.', 5000);
                return;
            }
            showInviteLink(code, result === 'copied'
                ? 'Link copied! Paste it to your friend. The game starts when they open it.'
                : 'Copy this link and send it to your friend:');
        });
    });
    document.getElementById('invite-link-text').addEventListener('click', (e) => e.target.select());

    document.getElementById('find-player-btn').addEventListener('click', () => document.getElementById('lobby-friends').click());
    document.getElementById('play-friend-back').addEventListener('click', () => showWelcome());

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
            nameSpan.innerHTML = who(user);
            item.appendChild(nameSpan);
            if (user.rank) {
                const badge = document.createElement('span');
                badge.className = 'rank-badge';
                badge.textContent = user.rank.name;
                badge.style.background = user.rank.color;
                badge.style.color = user.rank.color === '#ffd54f' || user.rank.color === '#e0e0e0' ? '#333' : '#fff';
                item.appendChild(badge);
            }
            const playBtn = document.createElement('button');
            playBtn.className = 'friend-invite-btn';
            playBtn.textContent = 'Invite';
            playBtn.addEventListener('click', () => {
                playBtn.disabled = true;
                inviteFriend(user.id);
            });
            item.appendChild(playBtn);
            const addBtn = document.createElement('button');
            addBtn.className = 'lobby-btn search-add-btn';
            addBtn.textContent = 'Add friend';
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
        showLobbyPanel('auth-panel');
        loadGoogleScript();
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
        sendWhenOnline(() => CurlingNetwork.sendLogin(username, password));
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
        const missing = missingName(firstName, country);
        if (missing) {
            document.getElementById('auth-error').textContent = missing;
            document.getElementById('auth-error').style.display = 'block';
            return;
        }
        if (!!securityQuestion !== !!securityAnswer) {
            document.getElementById('auth-error').textContent = 'Password recovery needs both a question and an answer';
            document.getElementById('auth-error').style.display = 'block';
            return;
        }
        document.getElementById('auth-error').style.display = 'none';
        sendWhenOnline(() => CurlingNetwork.sendRegister(username, password, country, securityQuestion, securityAnswer, firstName, lastName));
    });

    for (const id of ['reg-password', 'reg-security-answer']) {
        document.getElementById(id).addEventListener('keydown', (e) => {
            if (e.code === 'Enter') document.getElementById('auth-register-btn').click();
        });
    }

    document.getElementById('google-username-submit').addEventListener('click', () => {
        const username = document.getElementById('google-username').value.trim();
        const country = document.getElementById('google-country').value;
        const firstName = document.getElementById('google-first-name').value.trim();
        const lastName = document.getElementById('google-last-name').value.trim();
        const missing = missingName(firstName, country);
        if (missing) {
            document.getElementById('auth-error').textContent = missing;
            document.getElementById('auth-error').style.display = 'block';
            return;
        }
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
        sendWhenOnline(() => CurlingNetwork.sendGoogleRegister(_googleCredential, username, country, firstName, lastName));
    });

    document.getElementById('google-username').addEventListener('keydown', (e) => {
        if (e.code === 'Enter') document.getElementById('google-username-submit').click();
    });

    document.getElementById('auth-skip').addEventListener('click', () => {
        // Online needs an account, so this just goes back
        afterSignIn = null;
        clearPendingGame();
        showWelcome();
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
        sendWhenOnline(() => CurlingNetwork.sendGetSecurityQuestion(recoveryUsername));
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
        sendWhenOnline(() => CurlingNetwork.sendResetPassword(recoveryUsername, answer, newPassword));
    });

    document.getElementById('recovery-new-password').addEventListener('keydown', (e) => {
        if (e.code === 'Enter') document.getElementById('recovery-reset-btn').click();
    });

    document.getElementById('auth-logout').addEventListener('click', () => {
        localStorage.removeItem('curling_token');
        localStorage.removeItem('curling_username');
        localStorage.removeItem('curling_country');
        localStorage.removeItem('curling_name');
        myProfile = null;
        localStorage.removeItem('curling_my_games');
        CurlingNetwork.disconnect();
        signedInNow = false;
        unsentCode = null;
        myGamesList = [];
        document.getElementById('user-record').textContent = '';
        document.getElementById('user-rank-badge').style.display = 'none';
        document.getElementById('user-rating').textContent = '';
        document.getElementById('google-username-form').style.display = 'none';
        _googleCredential = null;
        friendsList = [];
        pendingRequests = { incoming: [], outgoing: [] };
        updateFriendsBadge(0);
        updateAppBadge(0);
        showWelcome();
    });

    // Register online handlers immediately
    setupOnlineHandlers();

    // --------------------------------------------------------
    // HOME SCREEN
    // --------------------------------------------------------
    let welcomeHideTimer = null;
    let homeOpen = true;

    function dismissWelcome() {
        homeOpen = false;
        const el = document.getElementById('welcome-screen');
        el.style.opacity = '0';
        el.style.transition = 'opacity 0.25s';
        clearTimeout(welcomeHideTimer);
        welcomeHideTimer = setTimeout(() => { el.style.display = 'none'; }, 250);
    }

    // v138: Home. Every "Back" and "Menu" leads here. Signed-in players stay
    // connected, so games and invites show up as they happen.
    function showWelcome() {
        homeOpen = true;
        hideLobbyScreen();
        clearTimeout(welcomeHideTimer);
        const el = document.getElementById('welcome-screen');
        el.style.display = '';
        el.style.opacity = '1';
        refreshHome();
    }

    function refreshHome() {
        describeLocalGames();
        updateHomeAccount();
        renderHomeGames();
        if (!isSignedIn()) return;
        if (signedInNow && CurlingNetwork.isConnected()) CurlingNetwork.sendGetMyGames();
        else goOnline().catch(() => { /* network.js keeps trying */ });
    }

    function describeLocalGames() {
        document.getElementById('welcome-1p-desc').textContent = LocalGame.describe('1p', 'Practice');
        document.getElementById('welcome-2p-desc').textContent = LocalGame.describe('2p', 'Share one screen');
        const total = CurlingLessons.LESSONS.length;
        const done = lessonsDone().length;
        document.getElementById('welcome-learn-desc').textContent =
            done === 0 ? 'Quick lessons' : done < total ? `${done} of ${total} done` : 'All done \u2713';
    }

    document.getElementById('welcome-1p').addEventListener('click', () => {
        dismissWelcome();
        document.getElementById('mode-1p').click();
    });

    document.getElementById('welcome-2p').addEventListener('click', () => {
        dismissWelcome();
        document.getElementById('mode-2p').click();
    });

    // --------------------------------------------------------
    // v143: LEARN TO CURL (the lessons themselves are in lessons.js)
    // A lesson is one red throw on a prepared sheet, or a few set throws whose
    // paths stay on the ice to compare. Nothing is saved but which
    // lessons are done; a game against the computer waits where it was.
    // --------------------------------------------------------
    const LESSONS_KEY = 'curling_lessons_done';

    function lessonsDone() {
        try {
            const ids = JSON.parse(localStorage.getItem(LESSONS_KEY));
            return CurlingLessons.LESSONS.filter(l => ids.includes(l.id)).map(l => l.id);
        } catch (_) { return []; }
    }

    let lessonPaths = []; // [{ lesson, label, points }] thrown so far in this lesson
    const EXAMPLE = 'Example';

    // demo: the lesson makes the throw first, to show how it goes
    function startLesson(lesson, step = 0, demo = false) {
        // An example stays on the ice while the player tries to match it
        if (step === 0) lessonPaths = demo ? [] : lessonPaths.filter(p => p.lesson === lesson && p.label === EXAMPLE);
        LocalGame.park();
        try { localStorage.setItem('curling_tutorial_done', '1'); } catch (_) { } // the lessons cover those tips
        for (const id of ['game-over-screen', 'end-summary-overlay']) document.getElementById(id).style.display = 'none';
        gameState.botMode = false;
        resetGame();
        gameState.lesson = lesson;
        gameState._lessonStep = step;
        // Late in an end, so the free guard rule stays out of the way
        gameState.redThrown = 6;
        gameState.yellowThrown = 7;
        gameState.hammer = lesson.hammer ? TEAMS.RED : TEAMS.YELLOW;
        gameState.stones = lesson.stones.map(s => createStone(s.team === 'red' ? TEAMS.RED : TEAMS.YELLOW, s.x, s.y));
        document.body.classList.add('lesson');
        gameState._lessonDemo = demo;
        const { text } = lesson.steps ? lesson.steps[step] : lesson;
        const preset = demo ? { ...lesson.demo, aim: CurlingLessons.aimFor(lesson.demo.weight, lesson.demo.spin) }
            : lesson.steps ? lesson.steps[step].preset : lesson.preset;
        for (const id of lesson.steps || demo ? ['aim', 'spin', 'weight'] : lesson.lock || []) document.body.classList.add('lesson-lock-' + id);
        updateUI();
        setupTurnControls();
        if (preset) {
            for (const [id, value] of [['aim-slider', preset.aim], ['weight-slider', preset.weight]]) {
                if (value === undefined) continue;
                const slider = document.getElementById(id);
                slider.value = value;
                slider.dispatchEvent(new Event('input'));
            }
            if (preset.spin) document.getElementById(preset.spin > 0 ? 'spin-cw' : 'spin-ccw').click();
        }
        if (demo) { deliverStone(); return; }
        showLessonCard('', text, [['Skip', () => nextLesson(lesson)],
            ...(lesson.demo ? [['Show me', () => startLesson(lesson, 0, true)]] : [])]);
    }

    // The rock has stopped (or left play)
    function finishLesson() {
        const lesson = gameState.lesson;
        if (gameState._lessonOver) return;
        gameState._lessonOver = true;
        const rock = gameState.deliveredStone;
        const step = lesson.steps && lesson.steps[gameState._lessonStep];
        const demo = gameState._lessonDemo;
        lessonPaths.push({ lesson, label: demo ? EXAMPLE : step ? step.label : '', points: stoneTrail.slice() });
        if (demo) {
            showLessonCard('good', lesson.demo.after, [['Show me again', () => startLesson(lesson, 0, true)], ['Your turn', () => startLesson(lesson)]]);
            return;
        }
        if (step && gameState._lessonStep < lesson.steps.length - 1) {
            showLessonCard('good', step.after, [['Skip', () => nextLesson(lesson)], ['Next', () => startLesson(lesson, gameState._lessonStep + 1)]]);
            return;
        }
        const { ok, text } = step ? { ok: true, text: step.after } : lesson.judge({
            rock, others: gameState.stones.filter(s => s !== rock), shot: lessonShot(),
        });
        if (!ok) {
            showLessonCard('try', text, [['Skip', () => nextLesson(lesson)], ['Try again', () => startLesson(lesson)]]);
            return;
        }
        const done = lessonsDone();
        if (!done.includes(lesson.id)) {
            try { localStorage.setItem(LESSONS_KEY, JSON.stringify([...done, lesson.id])); } catch (_) { }
        }
        const last = lesson === CurlingLessons.LESSONS[CurlingLessons.LESSONS.length - 1];
        showLessonCard('good', last ? text + ' You are ready for a real game.' : text, [
            ['Again', () => startLesson(lesson)],
            last ? ['Play the computer', () => document.getElementById('mode-1p').click()] : ['Next lesson', () => nextLesson(lesson)],
        ]);
    }

    const lessonShot = () => ({
        aim: parseFloat(document.getElementById('aim-slider').value),
        weight: parseFloat(document.getElementById('weight-slider').value),
        spin: document.getElementById('spin-cw').classList.contains('active') ? 1 : -1,
    });

    function nextLesson(lesson) {
        const next = CurlingLessons.LESSONS[CurlingLessons.LESSONS.indexOf(lesson) + 1];
        if (next) startLesson(next);
        else showWelcome();
    }

    // The last button is the main one
    function showLessonCard(kind, text, buttons) {
        const card = document.getElementById('lesson-card');
        card.className = 'show ' + kind;
        document.getElementById('lesson-text').textContent = text;
        const row = document.getElementById('lesson-buttons');
        row.innerHTML = '';
        buttons.forEach(([label, onClick], i) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.textContent = label;
            btn.className = i === buttons.length - 1 && buttons.length > 1 ? 'main' : '';
            btn.addEventListener('click', onClick);
            row.appendChild(btn);
        });
    }

    function hideLesson() {
        document.body.classList.remove('watching', 'lesson', 'lesson-lock-aim', 'lesson-lock-spin', 'lesson-lock-weight');
        document.getElementById('lesson-card').className = '';
    }

    function drawLessonGuides() {
        const lesson = gameState.lesson;
        if (!lesson) return;
        ctx.save();
        ctx.lineCap = ctx.lineJoin = 'round';
        // After the throw: where it was aimed, against where it went
        if (gameState._lessonOver) {
            const a = lessonShot().aim * Math.PI / 180;
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';
            ctx.lineWidth = 2;
            ctx.setLineDash([8, 6]);
            ctx.beginPath();
            ctx.moveTo(toCanvasX(0), toCanvasY(1));
            ctx.lineTo(toCanvasX(Math.tan(a) * (P.farTeeLine - 1)), toCanvasY(P.farTeeLine));
            ctx.stroke();
            ctx.setLineDash([]);
        }
        const colors = ['#c62828', '#6a1b9a'];
        lessonPaths.forEach(({ label, points }, i) => {
            if (points.length < 2) return;
            ctx.strokeStyle = ctx.fillStyle = colors[i % colors.length];
            ctx.lineWidth = 4;
            ctx.beginPath();
            points.forEach((p, n) => ctx[n ? 'lineTo' : 'moveTo'](toCanvasX(p.x), toCanvasY(p.y)));
            ctx.stroke();
            if (!label) return;
            // Beside the path, in front of the rings, on the side it curled to
            const at = points.find(p => p.y > P.farTeeLine - HOUSE.twelveFoot - 0.7) || points[points.length - 1];
            const right = points[points.length - 1].x >= 0 && label !== 'Fast';
            ctx.font = 'bold 15px "Segoe UI", system-ui, sans-serif';
            ctx.textAlign = right ? 'left' : 'right';
            ctx.fillText(label, toCanvasX(at.x) + (right ? 9 : -9), toCanvasY(at.y));
        });
        if (lesson.broom && gameState.phase === 'aiming' && handlePicked()) drawLessonBroom();
        ctx.restore();
    }

    // The broom a skip holds as the target: aim here and the rock curls back
    function drawLessonBroom() {
        const { aim, weight, spin } = lessonShot();
        const target = CurlingLessons.aimFor(weight, spin);
        const x = toCanvasX(Math.tan(target * Math.PI / 180) * (P.farTeeLine - 1));
        const y = toCanvasY(P.farTeeLine);
        const on = Math.abs(aim - target) < 0.2;
        ctx.fillStyle = on ? 'rgba(67, 160, 71, 0.95)' : 'rgba(255, 179, 0, 0.95)';
        ctx.strokeStyle = '#222';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(x, y, 15, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.font = '17px "Segoe UI Emoji", "Apple Color Emoji", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#000';
        ctx.fillText('\u{1F9F9}', x, y + 1);
    }

    // Where the rock should stop, marked on the ice until it's thrown
    function drawLessonZone() {
        drawLessonGuides();
        const zone = gameState.lesson && gameState.phase === 'aiming' && gameState.lesson.zone;
        if (!zone) return;
        ctx.save();
        ctx.fillStyle = 'rgba(67, 160, 71, 0.22)';
        ctx.strokeStyle = '#2e7d32';
        ctx.lineWidth = 3;
        ctx.beginPath();
        if (zone === 'house') {
            ctx.arc(toCanvasX(0), toCanvasY(P.farTeeLine), toCanvasLen(HOUSE.twelveFoot + STONE_R), 0, Math.PI * 2);
        } else {
            const half = CurlingPhysics.SHEET.width / 2 - STONE_R;
            const top = toCanvasY(P.farTeeLine - HOUSE.twelveFoot - STONE_R);
            ctx.rect(toCanvasX(-half), top, toCanvasLen(half * 2), toCanvasY(P.farHogLine) - top);
            ctx.fill();
        }
        ctx.stroke();
        ctx.restore();
    }

    document.getElementById('welcome-learn').addEventListener('click', () => {
        dismissWelcome();
        const done = lessonsDone();
        startLesson(CurlingLessons.LESSONS.find(l => !done.includes(l.id)) || CurlingLessons.LESSONS[0]);
    });

    // --------------------------------------------------------
    // v142: VISITOR COUNTS
    // Adds one to a daily total. Nothing about the person or device is sent.
    // --------------------------------------------------------
    function countEvent(name) {
        try { navigator.sendBeacon('/count', name); } catch (_) { /* only a count */ }
    }

    (function countVisit() {
        const KEY = 'curling_last_visit';
        const today = new Date().toDateString();
        try {
            const last = localStorage.getItem(KEY);
            if (last === today) return;
            localStorage.setItem(KEY, today);
            countEvent(last ? 'back' : 'new');
        } catch (_) { /* storage blocked: not counted */ }
    })();

    // --------------------------------------------------------
    // GAMES OPENED FROM OUTSIDE
    // ?join=CODE  a friend's link, or an invite alert
    // ?game=CODE  an alert about a game already under way
    // ?friends=1  an alert about a friend request (it also waits on the home screen)
    // Signed out, the player signs up or logs in first and then lands in it.
    // --------------------------------------------------------
    let _pendingJoinCode = null;
    let _pendingResumeCode = null;
    let _googleCredential = null;

    (function openFromLink() {
        const params = new URLSearchParams(window.location.search);
        const join = params.get('join');
        const code = join || params.get('game');
        if (params.get('friends')) {
            history.replaceState({}, '', window.location.pathname);
            if (!CurlingNetwork.getActiveSession()) openFriendsFromAlert();
            return;
        }
        if (!code) return;
        if (join) countEvent('invite_opened');
        history.replaceState({}, '', window.location.pathname); // a refresh must not repeat it
        if (/^[a-z0-9]{4}$/i.test(code)) openFromAlert(code.toUpperCase(), !!join);
    })();

    // --------------------------------------------------------
    // AUTO-REJOIN ACTIVE GAME (page refresh / back swipe recovery)
    // --------------------------------------------------------
    (function checkActiveGameSession() {
        if (_pendingJoinCode || _pendingResumeCode) return; // opening another game right now

        const session = CurlingNetwork.getActiveSession();
        if (!session || !session.roomCode) return;

        console.log('[REJOIN] Found active session: room=' + session.roomCode + ' team=' + session.myTeam);

        // DON'T dismiss the welcome screen yet — wait until reconnect succeeds.
        // If reconnect fails, the player will see the normal welcome screen.
        // Just hide it temporarily so the game canvas is visible during reconnect.
        homeOpen = false;
        document.getElementById('welcome-screen').style.display = 'none';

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
            showWelcome();
        });
    })();

    // Neither a link nor a game to get back to: start at home, with the games
    // as they were last seen until the server answers
    if (homeOpen) {
        try { myGamesList = JSON.parse(localStorage.getItem('curling_my_games')) || []; } catch (_) { }
        refreshHome();
    }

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
