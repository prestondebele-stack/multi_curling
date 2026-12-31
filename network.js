// ============================================================
// CURLING NETWORK - Client-side WebSocket manager
// ============================================================

const CurlingNetwork = (() => {
    let ws = null;
    let serverUrl = null;
    let myTeam = null;
    let roomCode = null;
    let reconnectAttempts = 0;
    let reconnectTimer = null;
    let heartbeatTimer = null;
    let intentionalClose = false;
    let lastPongTime = Date.now();
    let isReconnecting = false;       // Guard against parallel reconnect cycles
    let hasActiveGame = false;        // True once game_start or reconnected received
    let isAsyncGame = false;          // v126d: True for async games
    let seatToken = null;             // v130: secret proving which seat is ours (survives guest rejoin)
    let seatTaken = false;            // v130: another tab/device took our seat — don't auto-rejoin
    const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // v130: games persist server-side now
    let pongVerifyTimer = null;

    // v130: Keep a connection whenever we're in a game OR signed in (lobby needs
    // live My Games / invites too). Only an explicit disconnect() stops this.
    function wantConnection() {
        if (intentionalClose) return false;
        if (roomCode) return true;
        try { return !!localStorage.getItem('curling_token'); } catch (_) { return false; }
    }

    // Persist active game session to sessionStorage + localStorage so page refresh,
    // back swipe, AND full tab close/reopen can rejoin.
    // sessionStorage = same-tab only (survives refresh, lost on tab close)
    // localStorage  = persists across tabs/closes (uses timestamp for 6-min TTL)
    function saveActiveSession() {
        try {
            if (roomCode) {
                sessionStorage.setItem('curling_active_room', roomCode);
                localStorage.setItem('curling_active_room', roomCode);
            }
            if (myTeam) {
                sessionStorage.setItem('curling_active_team', myTeam);
                localStorage.setItem('curling_active_team', myTeam);
            }
            if (seatToken) {
                sessionStorage.setItem('curling_seat_token', seatToken);
                localStorage.setItem('curling_seat_token', seatToken);
            }
            localStorage.setItem('curling_session_ts', String(Date.now()));
        } catch (e) { /* storage unavailable */ }
    }
    function clearActiveSession() {
        try {
            sessionStorage.removeItem('curling_active_room');
            sessionStorage.removeItem('curling_active_team');
            sessionStorage.removeItem('curling_seat_token');
            localStorage.removeItem('curling_active_room');
            localStorage.removeItem('curling_active_team');
            localStorage.removeItem('curling_seat_token');
            localStorage.removeItem('curling_session_ts');
        } catch (e) { /* storage unavailable */ }
    }

    // v130: The one rejoin message. The server identifies our seat by the
    // signed-in user (authToken) or by seatToken — never by a guess.
    function sendRejoin() {
        if (!roomCode) return false;
        seatTaken = false;
        let authToken = null;
        try { authToken = localStorage.getItem('curling_token'); } catch (_) { }
        return send({
            type: 'reconnect',
            code: roomCode,
            team: myTeam || undefined,
            seatToken: seatToken || undefined,
            authToken: authToken || undefined,
        });
    }

    function sendPresence(visible) {
        if (roomCode) send({ type: 'presence', visible });
    }

    // v130: Verify the socket is truly alive (mobile browsers keep dead sockets
    // "OPEN" after an app switch). Always arms the zombie check — the old
    // sendPing() did not, which left the client waiting forever.
    function verifyConnection() {
        if (!(ws && ws.readyState === WebSocket.OPEN)) {
            if (ws && ws.readyState === WebSocket.CONNECTING) return;
            if (wantConnection()) {
                reconnectAttempts = 0;
                isReconnecting = false;
                attemptReconnect();
            }
            return;
        }
        if (pongVerifyTimer) { clearTimeout(pongVerifyTimer); pongVerifyTimer = null; }
        lastPongTime = Date.now();
        send({ type: 'ping' });
        startHeartbeat();
        pongVerifyTimer = setTimeout(() => {
            pongVerifyTimer = null;
            if (ws && ws.readyState === WebSocket.OPEN && wantConnection()) {
                console.log('[VERIFY] No pong in 3s — connection is a zombie, reconnecting');
                const dead = ws;
                ws = null;
                try { dead.close(); } catch (_) { }
                reconnectAttempts = 0;
                isReconnecting = false;
                if (callbacks.onDisconnect) callbacks.onDisconnect();
                attemptReconnect();
            }
        }, 3000);
    }

    // Event callbacks
    const callbacks = {
        onGameStart: null,
        onThrowRejected: null,
        // v112: New server-authoritative callbacks
        onThrowResult: null,          // Server finished physics — both players get final state
        onSyncPositions: null,        // Server tick real-time stone positions
        onOpponentThrowStarted: null, // Opponent threw — server is simulating
        onOpponentSweepChange: null,  // Opponent changed sweep level actively
        onOpponentDisconnected: null,
        onOpponentReconnected: null,
        onOpponentLeft: null,
        onRematchRequested: null,
        onRematchAccepted: null,
        onRoomCreated: null,
        onRoomJoined: null,
        onRoomError: null,
        onQueueWaiting: null,
        onRoomExpired: null,
        onDisconnect: null,
        onReconnected: null,
        onReconnectFailed: null,
        onAuthSuccess: null,
        onAuthError: null,
        onGameError: null,
        onProfileData: null,
        onRatingUpdate: null,
        onSecurityQuestion: null,
        onPasswordResetSuccess: null,
        onVapidKey: null,
        // Google Sign-In
        onGoogleClientId: null,
        onGoogleNeedsUsername: null,
        // Friends
        onFriendsList: null,
        onPendingRequests: null,
        onFriendRequestSent: null,
        onFriendRequestReceived: null,
        onFriendRequestAccepted: null,
        onFriendRequestDenied: null,
        onFriendRequestError: null,
        onFriendRemoved: null,
        onFriendPresence: null,
        // Game invites
        onGameInviteSent: null,
        onGameInviteReceived: null,
        onGameInviteError: null,
        onGameInviteDenied: null,
        onGameInviteCancelled: null,
        // Search
        onSearchResults: null,
        // Best Shots
        onBestShots: null,
        onShotSubmitResult: null,
        onVoteShotResult: null,
        // Async Multiplayer (v123)
        onMyGames: null,
        onAsyncGameCreated: null,
        onGameLeft: null,
        onGameForfeited: null,
        onGameCancelled: null,
        onInviteDeclined: null, // v127b
        onInviteAccepted: null, // v127b
        onOpponentPresence: null, // v128
        onOpponentForfeited: null,
        // Connection verified (pong received after tab refocus)
        onConnectionVerified: null,
        // Chat
        onChatMessage: null,
        onMessages: null,
        onInviteInfo: null,
        // v130
        onState: null,
        onSeatTaken: null,
        onGameModeChanged: null,
        onThrowAck: null,
        onSocketReopened: null,
    };

    function send(data) {
        if (ws && ws.readyState === WebSocket.OPEN) {
            try {
                ws.send(JSON.stringify(data));
                return true;
            } catch (e) {
                console.error('[NET] send() failed:', e.message);
                return false;
            }
        }
        console.warn('[NET] send() dropped — ws not open. type=' + (data && data.type) + ' readyState=' + (ws ? ws.readyState : 'null'));
        return false;
    }

    function startHeartbeat() {
        stopHeartbeat();
        lastPongTime = Date.now();
        heartbeatTimer = setInterval(() => {
            // ONLY check for stale connections when the tab is VISIBLE.
            // When the tab is backgrounded, browsers throttle setInterval to
            // 60s+ which makes sinceLastPong spike even on healthy connections.
            // The server has its own generous 6-minute heartbeat — let it decide.
            if (!document.hidden) {
                const sinceLastPong = Date.now() - lastPongTime;
                if (sinceLastPong > 25000 && ws && ws.readyState === WebSocket.OPEN) {
                    console.log('[HEARTBEAT] No response for 25s (tab visible), forcing reconnect');
                    const dead = ws;
                    ws = null;
                    try { dead.close(); } catch (_) { }
                    stopHeartbeat();
                    if (wantConnection()) {
                        if (callbacks.onDisconnect) callbacks.onDisconnect();
                        reconnectAttempts = 0;
                        isReconnecting = false;
                        attemptReconnect();
                    }
                    return;
                }
            }
            send({ type: 'ping' });
        }, 10000);
    }

    function stopHeartbeat() {
        if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
        }
    }

    function handleMessage(event) {
        let data;
        try {
            data = JSON.parse(event.data);
        } catch {
            return;
        }

        switch (data.type) {
            case 'pong':
                lastPongTime = Date.now();
                // Connection verified alive — cancel any pending zombie check
                if (pongVerifyTimer) {
                    clearTimeout(pongVerifyTimer);
                    pongVerifyTimer = null;
                    if (callbacks.onConnectionVerified) callbacks.onConnectionVerified({
                        inRoom: data.inRoom || null,
                        seq: data.seq,
                        epoch: data.epoch,
                        currentTeam: data.currentTeam,
                        throwInProgress: data.throwInProgress,
                    });
                }
                break;

            // v130: full authoritative snapshot (reply to get_state / duplicate throw)
            case 'state':
                if (callbacks.onState) callbacks.onState(data);
                break;

            case 'seat_taken':
                seatTaken = true;
                if (callbacks.onSeatTaken) callbacks.onSeatTaken(data);
                break;

            case 'game_mode_changed':
                if (data.mode === 'async') isAsyncGame = true;
                if (callbacks.onGameModeChanged) callbacks.onGameModeChanged(data);
                break;

            case 'room_created':
                roomCode = data.code;
                saveActiveSession();
                if (callbacks.onRoomCreated) callbacks.onRoomCreated({ code: data.code });
                break;

            case 'room_joined':
                roomCode = data.code;
                saveActiveSession();
                if (callbacks.onRoomJoined) callbacks.onRoomJoined({ code: data.code });
                break;

            case 'room_not_found':
                if (callbacks.onRoomError) callbacks.onRoomError({ error: 'Room not found', code: data.code });
                break;

            case 'room_full':
                if (callbacks.onRoomError) callbacks.onRoomError({ error: 'Room is full', code: data.code });
                break;

            case 'queue_waiting':
                if (callbacks.onQueueWaiting) callbacks.onQueueWaiting();
                break;

            case 'game_start':
                myTeam = data.yourTeam;
                if (data.roomCode) roomCode = data.roomCode;
                isAsyncGame = !!data.isAsync;
                if (data.seatToken) seatToken = data.seatToken;
                seatTaken = false;
                reconnectAttempts = 0;
                isReconnecting = false;
                hasActiveGame = true;
                saveActiveSession();
                if (callbacks.onGameStart) callbacks.onGameStart({ yourTeam: data.yourTeam, opponent: data.opponent || null, totalEnds: data.totalEnds || 6, isAsync: data.isAsync || false, roomCode: data.roomCode || roomCode, opponentOnline: data.opponentOnline, gameState: data.gameState || null });
                break;

            case 'throw_ack':
                console.log('[NET] Throw acknowledged by server — physics running on server');
                if (callbacks.onThrowAck) callbacks.onThrowAck(data);
                break;

            case 'throw_rejected':
                console.log('[NET] Throw REJECTED by server: ' + data.reason + ' serverCurrentTeam=' + data.serverCurrentTeam);
                if (callbacks.onThrowRejected) callbacks.onThrowRejected({
                    reason: data.reason,
                    serverCurrentTeam: data.serverCurrentTeam,
                    gameState: data.gameState || null,
                });
                break;

            // v112: Server completed physics — final state for BOTH players
            case 'throw_result':
                console.log('[NET] throw_result: currentTeam=' + data.currentTeam + ' stones=' + (data.stones ? data.stones.length : 0) + ' endComplete=' + data.endComplete + ' gameOver=' + data.gameOver);
                if (callbacks.onThrowResult) callbacks.onThrowResult(data);
                break;

            // v112: Opponent started a throw — server is simulating
            case 'opponent_throw_started':
                console.log('[NET] opponent_throw_started');
                if (callbacks.onOpponentThrowStarted) callbacks.onOpponentThrowStarted(data);
                break;

            case 'sync_positions':
                if (callbacks.onSyncPositions) callbacks.onSyncPositions(data);
                break;

            case 'opponent_sweep_change':
                if (callbacks.onOpponentSweepChange) callbacks.onOpponentSweepChange(data);
                break;

            // Legacy no-ops (kept for backward compatibility)
            case 'opponent_throw':
            case 'opponent_sweep_change':
            case 'opponent_sweep_start':
            case 'opponent_sweep_stop':
            case 'opponent_stone_positions':
            case 'authoritative_state':
            case 'settle_nudge':
            case 'turn_correction':
            case 'end_transition':
                break;

            case 'chat_message':
                if (callbacks.onChatMessage) callbacks.onChatMessage(data);
                break;
            case 'invite_info':
                if (callbacks.onInviteInfo) callbacks.onInviteInfo(data);
                break;
            case 'messages':
                if (callbacks.onMessages) callbacks.onMessages(data);
                break;

            case 'opponent_disconnected':
                if (callbacks.onOpponentDisconnected) callbacks.onOpponentDisconnected();
                break;

            case 'opponent_reconnected':
                if (callbacks.onOpponentReconnected) callbacks.onOpponentReconnected({ opponent: data.opponent || null });
                break;

            case 'opponent_left':
                hasActiveGame = false;
                clearActiveSession();
                if (callbacks.onOpponentLeft) callbacks.onOpponentLeft();
                break;

            case 'rematch_requested':
                if (callbacks.onRematchRequested) callbacks.onRematchRequested();
                break;

            case 'rematch_accepted':
                myTeam = data.yourTeam;
                hasActiveGame = true;
                saveActiveSession();
                if (callbacks.onRematchAccepted) callbacks.onRematchAccepted({ yourTeam: data.yourTeam, opponent: data.opponent || null, totalEnds: data.totalEnds || 4 });
                break;

            case 'reconnected':
                myTeam = data.yourTeam;
                if (data.roomCode) roomCode = data.roomCode;
                isAsyncGame = !!data.isAsync;
                if (data.seatToken) seatToken = data.seatToken;
                seatTaken = false;
                reconnectAttempts = 0;
                isReconnecting = false;
                hasActiveGame = true;
                saveActiveSession();
                // v112: Server sends full authoritative game state
                if (callbacks.onReconnected) callbacks.onReconnected({
                    yourTeam: data.yourTeam,
                    gameState: data.gameState || null,
                    opponent: data.opponent || null,
                    isAsync: data.isAsync || false,
                    roomCode: data.roomCode || roomCode,
                    opponentOnline: data.opponentOnline,
                });
                break;

            case 'reconnect_failed':
                // v130: 'not_found' / 'not_your_game' are definitive — the game is
                // gone or isn't ours. Only transient errors are retried.
                if (hasActiveGame && reconnectAttempts < 10 && data.reason === 'error') {
                    reconnectAttempts++;
                    const retryDelay = Math.min(500 * Math.pow(2, reconnectAttempts - 1), 8000);
                    console.log('[RECONNECT] Server returned reconnect_failed but game active — retrying in ' + retryDelay + 'ms (attempt ' + reconnectAttempts + ')');
                    // If ws is still open, just re-send the reconnect message after a delay
                    // (no need to open a new ws — the connection is fine, slot just isn't free yet)
                    if (ws && ws.readyState === WebSocket.OPEN && roomCode) {
                        setTimeout(() => { sendRejoin(); }, retryDelay);
                    } else {
                        // Connection is dead — use the full reconnect cycle
                        isReconnecting = false;
                        attemptReconnect();
                    }
                } else {
                    isReconnecting = false;
                    hasActiveGame = false;
                    roomCode = null;
                    seatToken = null;
                    clearActiveSession();
                    if (callbacks.onReconnectFailed) callbacks.onReconnectFailed({ reason: data.reason || null });
                }
                break;

            case 'room_expired':
                if (callbacks.onRoomExpired) callbacks.onRoomExpired();
                break;

            // Auth
            case 'auth_success':
                if (callbacks.onAuthSuccess) callbacks.onAuthSuccess({
                    token: data.token,
                    username: data.username,
                    rank: data.rank || null,
                });
                break;

            case 'game_error':
                if (callbacks.onGameError) callbacks.onGameError({ error: data.error });
                break;

            case 'auth_error':
                if (callbacks.onAuthError) callbacks.onAuthError({ error: data.error });
                break;

            case 'profile_data':
                if (callbacks.onProfileData) callbacks.onProfileData({ profile: data.profile });
                break;

            case 'counts':
                if (callbacks.onCounts) callbacks.onCounts(data);
                break;

            case 'profile_saved':
                if (callbacks.onProfileSaved) callbacks.onProfileSaved(data);
                break;

            case 'leaderboard':
                if (callbacks.onLeaderboard) callbacks.onLeaderboard({ players: data.players || [] });
                break;

            case 'game_history':
                if (callbacks.onGameHistory) callbacks.onGameHistory({ games: data.games || [] });
                break;

            case 'rating_update':
                if (callbacks.onRatingUpdate) callbacks.onRatingUpdate({ rank: data.rank });
                break;

            case 'security_question':
                if (callbacks.onSecurityQuestion) callbacks.onSecurityQuestion({ question: data.question });
                break;

            case 'password_reset_success':
                if (callbacks.onPasswordResetSuccess) callbacks.onPasswordResetSuccess();
                break;

            case 'google_client_id':
                if (callbacks.onGoogleClientId) callbacks.onGoogleClientId({ clientId: data.clientId });
                break;

            case 'google_needs_username':
                if (callbacks.onGoogleNeedsUsername) callbacks.onGoogleNeedsUsername({ name: data.name, firstName: data.firstName, lastName: data.lastName });
                break;

            case 'vapid_key':
                if (callbacks.onVapidKey) callbacks.onVapidKey({ key: data.key });
                break;

            // Friends
            case 'friends_list':
                if (callbacks.onFriendsList) callbacks.onFriendsList({ friends: data.friends });
                break;
            case 'pending_requests':
                if (callbacks.onPendingRequests) callbacks.onPendingRequests({ incoming: data.incoming, outgoing: data.outgoing });
                break;
            case 'friend_request_sent':
                if (callbacks.onFriendRequestSent) callbacks.onFriendRequestSent(data);
                break;
            case 'friend_request_received':
                if (callbacks.onFriendRequestReceived) callbacks.onFriendRequestReceived(data);
                break;
            case 'friend_request_accepted':
                if (callbacks.onFriendRequestAccepted) callbacks.onFriendRequestAccepted(data);
                break;
            case 'friend_request_denied':
                if (callbacks.onFriendRequestDenied) callbacks.onFriendRequestDenied({ userId: data.userId });
                break;
            case 'friend_request_error':
                if (callbacks.onFriendRequestError) callbacks.onFriendRequestError({ error: data.error });
                break;
            case 'friend_removed':
                if (callbacks.onFriendRemoved) callbacks.onFriendRemoved({ userId: data.userId });
                break;
            case 'friend_presence':
                if (callbacks.onFriendPresence) callbacks.onFriendPresence({ userId: data.userId, username: data.username, status: data.status });
                break;
            // Game invites
            case 'game_invite_sent':
                if (callbacks.onGameInviteSent) callbacks.onGameInviteSent({ inviteId: data.inviteId, toUsername: data.toUsername });
                break;
            case 'game_invite_received':
                if (callbacks.onGameInviteReceived) callbacks.onGameInviteReceived({ inviteId: data.inviteId, fromUserId: data.fromUserId, fromUsername: data.fromUsername, fromRank: data.fromRank, gameCode: data.gameCode || null });
                break;
            case 'game_invite_error':
                if (callbacks.onGameInviteError) callbacks.onGameInviteError({ error: data.error });
                break;
            case 'game_invite_denied':
                if (callbacks.onGameInviteDenied) callbacks.onGameInviteDenied({ inviteId: data.inviteId, byUsername: data.byUsername });
                break;
            case 'game_invite_cancelled':
                if (callbacks.onGameInviteCancelled) callbacks.onGameInviteCancelled({ inviteId: data.inviteId });
                break;
            // Search
            case 'search_results':
                if (callbacks.onSearchResults) callbacks.onSearchResults({ results: data.results || [] });
                break;
            // Best Shots
            case 'best_shots':
                if (callbacks.onBestShots) callbacks.onBestShots({ shots: data.shots || [] });
                break;
            case 'shot_submit_result':
                if (callbacks.onShotSubmitResult) callbacks.onShotSubmitResult(data);
                break;
            case 'vote_shot_result':
                if (callbacks.onVoteShotResult) callbacks.onVoteShotResult(data);
                break;
            // Async Multiplayer (v123)
            case 'my_games':
                if (callbacks.onMyGames) callbacks.onMyGames(data);
                break;
            case 'my_games_changed': // v132: a game we're not looking at moved on
                send({ type: 'get_my_games' });
                break;
            case 'async_game_created':
                if (callbacks.onAsyncGameCreated) callbacks.onAsyncGameCreated(data);
                break;
            case 'game_left':
                if (callbacks.onGameLeft) callbacks.onGameLeft(data);
                break;
            case 'game_forfeited':
                if (callbacks.onGameForfeited) callbacks.onGameForfeited(data);
                break;
            case 'game_cancelled':
                if (callbacks.onGameCancelled) callbacks.onGameCancelled(data);
                break;
            case 'invite_declined':
                if (callbacks.onInviteDeclined) callbacks.onInviteDeclined(data);
                break;
            case 'invite_accepted':
                if (callbacks.onInviteAccepted) callbacks.onInviteAccepted(data);
                break;
            case 'opponent_presence':
                if (callbacks.onOpponentPresence) callbacks.onOpponentPresence(data);
                break;
            case 'opponent_forfeited':
                if (callbacks.onOpponentForfeited) callbacks.onOpponentForfeited(data);
                break;
            // v112: Legacy message types — no-ops (handled above in the combined case block)
        }
    }

    function attemptReconnect() {
        // If we already have a healthy connection, no need to reconnect
        if (ws && ws.readyState === WebSocket.OPEN) {
            if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
            isReconnecting = false;
            return;
        }

        // If another reconnect cycle is already scheduled/connecting, leave it
        // alone. (v130: this check must come BEFORE clearing the timer — the
        // dead socket's late close event used to cancel the pending attempt
        // and then bail here, stranding the client on "Reconnecting…".)
        if (isReconnecting) return;

        // Cancel any stale timer to avoid stacking
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }

        if (!wantConnection()) return;

        // Keep trying forever (backoff caps at 8s). Giving up on a live game is
        // what used to strand players after an app switch.
        const maxAttempts = Infinity;
        if (reconnectAttempts >= maxAttempts) {
            isReconnecting = false;
            hasActiveGame = false;
            if (callbacks.onReconnectFailed) callbacks.onReconnectFailed();
            return;
        }

        isReconnecting = true;
        reconnectAttempts++;
        // Backoff: 500ms, 1s, 2s, 4s, 8s max
        const delay = Math.min(500 * Math.pow(2, reconnectAttempts - 1), 8000);

        reconnectTimer = setTimeout(() => {
            // Double-check — a different code path may have reconnected us
            if (ws && ws.readyState === WebSocket.OPEN) {
                isReconnecting = false;
                return;
            }

            let newWs;
            try {
                newWs = new WebSocket(serverUrl);
            } catch (e) {
                isReconnecting = false;
                attemptReconnect();
                return;
            }

            // Track this specific WebSocket so we can ignore stale close events
            const thisWs = newWs;

            newWs.onopen = () => {
                if (intentionalClose || (ws && ws.readyState === WebSocket.OPEN)) {
                    // Hung up, or connected another way, while this one was opening
                    isReconnecting = false;
                    newWs.close();
                    return;
                }
                ws = newWs;
                ws.onmessage = (ev) => { if (thisWs === ws) handleMessage(ev); };
                ws.onclose = (ev) => { if (thisWs === ws || !ws) handleClose(ev); };
                ws.onerror = (evt) => {
                    console.error('[NET] WS error after reconnect open:', evt.type || 'unknown');
                };
                isReconnecting = false;
                startHeartbeat();
                // Re-auth for lobby features, then rejoin the seat (the rejoin
                // carries the auth token itself, so ordering doesn't matter).
                const savedToken = localStorage.getItem('curling_token');
                if (savedToken) {
                    send({ type: 'token_login', token: savedToken });
                }
                if (roomCode && !seatTaken) sendRejoin();
                if (callbacks.onSocketReopened) callbacks.onSocketReopened({ inGame: !!roomCode });
            };

            newWs.onerror = (evt) => {
                console.warn('[NET] WS error during reconnect attempt #' + reconnectAttempts + ':', evt.type || 'unknown');
                // Don't double-trigger (onclose will also fire)
            };

            newWs.onclose = () => {
                // ONLY continue reconnecting if this WebSocket is still the current one.
                // If a newer WebSocket already took over, ignore this stale close event.
                if (thisWs !== ws && ws && ws.readyState !== WebSocket.CLOSED) {
                    return; // A newer connection is already working/connecting — ignore
                }
                isReconnecting = false;
                if (wantConnection()) {
                    attemptReconnect();
                }
            };
        }, delay);
    }

    function handleClose(event) {
        console.log('[NET] WS closed: code=' + (event?.code || '?') + ' reason=' + (event?.reason || 'none') + ' wasClean=' + (event?.wasClean || false));
        stopHeartbeat();

        // CRITICAL: Only start reconnect if this close event is from the CURRENT ws.
        // When we reconnect with a new WebSocket, the old one may fire its close
        // event later. We must ignore stale close events from old sockets.
        // We can't easily check identity here since ws may have been reassigned,
        // but we CAN check if we already have a working connection.
        if (ws && ws.readyState === WebSocket.OPEN) {
            // Current connection is fine — this close event is from an old socket
            return;
        }

        if (wantConnection()) {
            if (callbacks.onDisconnect) callbacks.onDisconnect();
            attemptReconnect();
        }
    }

    // --- Tab visibility handling ---
    // When the tab is backgrounded, Android Chrome kills the TCP connection
    // but the JS WebSocket.readyState may still report OPEN (stale state).
    // We MUST verify the connection is truly alive by demanding a pong.

    // v130: Tell the server whether we're looking at the game (drives the
    // opponent's "away" indicator and the "your turn" push), and verify the
    // connection the moment we come back.
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            sendPresence(false);
            return;
        }
        if (seatTaken) return; // another device has this game — wait for "Play here"
        if (!wantConnection()) return;
        if (ws && ws.readyState === WebSocket.OPEN) sendPresence(true);
        verifyConnection();
    });

    // bfcache restore (iOS Safari back/forward, some Android app switches)
    window.addEventListener('pageshow', (e) => {
        if (e.persisted && !seatTaken && wantConnection()) verifyConnection();
    });

    window.addEventListener('focus', () => {
        // Some Android WebViews skip visibilitychange — focus is a cheap backup
        if (!document.hidden && roomCode && !seatTaken && Date.now() - lastPongTime > 15000) verifyConnection();
    });

    // --- Network online/offline handling ---
    // These fire INSTANTLY when the device loses/gains connectivity (WiFi drop,
    // airplane mode toggle). visibilitychange does NOT fire for network changes.
    window.addEventListener('offline', () => {
        console.log('[NETWORK] Device went offline — will verify on next visibility check');
        // Don't call onDisconnect here — the offline event is unreliable on mobile
        // (fires for transient network blips, app switches, notification shade).
        // Let the heartbeat or visibility handler detect actual WS death.
    });

    window.addEventListener('online', () => {
        console.log('[NETWORK] Device came back online');
        if (!wantConnection() || seatTaken) return;
        verifyConnection();
    });

    // --- Tab close / navigation away ---
    // pagehide is reliable on all platforms (including iOS Safari).
    // beforeunload is unreliable on iOS and blocks bfcache.
    window.addEventListener('pagehide', () => {
        // Persist session so a full tab close + reopen can rejoin
        saveActiveSession();
        sendPresence(false);
    });

    // Public API
    let connecting = null; // the connect() in progress, shared by everyone who asks

    return {
        connect(url) {
            serverUrl = url;
            intentionalClose = false;
            // Already connected (e.g. lobby → game) — don't open a second socket
            if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve();
            if (connecting) return connecting;

            connecting = new Promise((resolve, reject) => {
                try {
                    ws = new WebSocket(url);
                } catch (e) {
                    reject(e);
                    return;
                }

                ws.onopen = () => {
                    reconnectAttempts = 0;
                    startHeartbeat();
                    resolve();
                };

                const thisWs = ws;
                ws.onmessage = (ev) => { if (thisWs === ws) handleMessage(ev); };
                ws.onclose = (ev) => { if (thisWs === ws || !ws) handleClose(ev); };
                ws.onerror = () => {
                    reject(new Error('WebSocket connection failed'));
                };
            }).finally(() => { connecting = null; });
            return connecting;
        },

        disconnect() {
            intentionalClose = true;
            isReconnecting = false;
            hasActiveGame = false;
            stopHeartbeat();
            if (reconnectTimer) {
                clearTimeout(reconnectTimer);
                reconnectTimer = null;
            }
            if (pongVerifyTimer) {
                clearTimeout(pongVerifyTimer);
                pongVerifyTimer = null;
            }
            if (ws) {
                ws.close();
                ws = null;
            }
            myTeam = null;
            roomCode = null;
            seatToken = null;
            seatTaken = false;
            isAsyncGame = false;
            reconnectAttempts = 0;
            clearActiveSession();
        },

        isConnected() {
            return ws && ws.readyState === WebSocket.OPEN;
        },

        // Rejoin active game after page refresh / back swipe
        sendReconnect(code, team, token) {
            roomCode = code.toUpperCase();
            if (team) myTeam = team;
            if (token) seatToken = token;
            hasActiveGame = true;
            return sendRejoin();
        },
        // v130: re-take our seat (e.g. "Play here" after seat_taken)
        rejoin() {
            hasActiveGame = true;
            if (ws && ws.readyState === WebSocket.OPEN) return sendRejoin();
            seatTaken = false;
            verifyConnection();
            return false;
        },
        requestState() { return send({ type: 'get_state' }); },
        verifyConnection() { verifyConnection(); },
        sendPresence(visible) { sendPresence(visible); },
        // Called when leaving a game screen so we stop auto-rejoining it
        forgetGame() {
            roomCode = null;
            seatToken = null;
            myTeam = null;
            hasActiveGame = false;
            isAsyncGame = false;
            seatTaken = false;
            clearActiveSession();
        },

        // Lobby
        createRoom(totalEnds) { send({ type: 'create_room', totalEnds: totalEnds || 6 }); },
        joinRoom(code) { send({ type: 'join_room', code: code.toUpperCase() }); },
        joinQueue() { send({ type: 'join_queue' }); },
        leaveQueue() { send({ type: 'leave_queue' }); },

        // Connectivity
        sendPing() { verifyConnection(); },

        // Gameplay
        // v112: sendThrow includes sweepLevel — server runs physics
        sendThrow(params) {
            return send({
                type: 'throw',
                aim: params.aim,
                weight: params.weight,
                spinDir: params.spinDir,
                spinAmount: params.spinAmount,
                sweepLevel: params.sweepLevel || 'none',
                throwId: params.throwId || undefined,
            });
        },
        sendSweepChange(level) { send({ type: 'sweep_change', level }); },
        sendRematch() { send({ type: 'rematch' }); },
        sendLeave() { send({ type: 'leave' }); },
        sendChatMessage(text) { return send({ type: 'chat_message', text }); },
        sendGetInvite(code) { send({ type: 'get_invite', code }); },
        sendGetMessages(code) { send({ type: 'get_messages', code }); },
        sendReadMessages(code) { return send({ type: 'read_messages', code }); },

        // v112: These are no longer needed — server handles everything
        // Kept as no-ops for any remaining code paths
        sendGameStateSync() { /* no-op in v112 */ },
        sendEndTransition() { /* no-op in v112 */ },
        sendThrowSettled() { return true; /* no-op in v112 */ },
        sendGameOver() { /* no-op in v112 — server records results */ },

        // Auth
        sendLogin(username, password) { send({ type: 'login', username, password }); },
        sendRegister(username, password, country, securityQuestion, securityAnswer, firstName, lastName) { send({ type: 'register', username, password, country, securityQuestion, securityAnswer, firstName, lastName }); },
        sendTokenLogin(token) { send({ type: 'token_login', token }); },
        sendGetProfile() { send({ type: 'get_profile' }); },
        sendUpdateProfile(firstName, lastName, country) { return send({ type: 'update_profile', firstName, lastName, country }); },
        sendGetCounts() { send({ type: 'get_counts' }); },
        onCounts(cb) { callbacks.onCounts = cb; },
        onProfileSaved(cb) { callbacks.onProfileSaved = cb; },
        sendGetLeaderboard() { send({ type: 'get_leaderboard' }); },
        sendGetGameHistory() { send({ type: 'get_game_history' }); },
        sendGetSecurityQuestion(username) { send({ type: 'get_security_question', username }); },
        sendResetPassword(username, answer, newPassword) { send({ type: 'reset_password', username, answer, newPassword }); },
        sendGetGoogleClientId() { send({ type: 'get_google_client_id' }); },
        sendGoogleLogin(credential) { send({ type: 'google_login', credential }); },
        sendGoogleRegister(credential, username, country, firstName, lastName) { send({ type: 'google_register', credential, username, country, firstName, lastName }); },
        sendGetVapidKey() { send({ type: 'get_vapid_key' }); },
        sendPushSubscribe(subscription) { send({ type: 'push_subscribe', subscription }); },
        sendPushUnsubscribe(endpoint) { send({ type: 'push_unsubscribe', endpoint }); },

        // Best Shots
        sendSubmitShot() { send({ type: 'submit_shot' }); }, // the server knows the last shot
        sendGetBestShots() { send({ type: 'get_best_shots' }); },
        sendVoteShot(shotId) { send({ type: 'vote_shot', shotId }); },

        // Async Multiplayer (v123)
        sendGetMyGames() { send({ type: 'get_my_games' }); },
        sendCreateAsyncGame(totalEnds) { send({ type: 'create_async_game', totalEnds }); },
        sendResumeGame(code) {
            roomCode = (code || '').toUpperCase();
            hasActiveGame = true;
            seatTaken = false;
            let authToken = null;
            try { authToken = localStorage.getItem('curling_token'); } catch (_) { }
            return send({ type: 'resume_game', code: roomCode, authToken: authToken || undefined });
        },
        sendJoinAsyncGame(code) { send({ type: 'join_async_game', code }); },
        sendForfeitGame(code) { send({ type: 'forfeit_game', code }); },
        sendCancelGame(code) { send({ type: 'cancel_game', code }); },
        sendDeclineInvite(code) { send({ type: 'decline_invite', code }); }, // v127b
        sendLeaveCurrentGame() { send({ type: 'leave_current_game' }); },

        // Search
        sendSearchUsers(query) { send({ type: 'search_users', query }); },

        // Friends
        sendFriendRequest(username) { send({ type: 'send_friend_request', username }); },
        acceptFriendRequest(fromUserId) { send({ type: 'accept_friend_request', fromUserId }); },
        denyFriendRequest(fromUserId) { send({ type: 'deny_friend_request', fromUserId }); },
        removeFriend(friendId) { send({ type: 'remove_friend', friendId }); },
        getFriendsList() { send({ type: 'get_friends_list' }); },
        getPendingRequests() { send({ type: 'get_pending_requests' }); },
        sendGameInvite(toUserId, gameCode) { const msg = { type: 'send_game_invite', toUserId }; if (gameCode) msg.gameCode = gameCode; send(msg); },
        acceptGameInvite(inviteId) { send({ type: 'accept_game_invite', inviteId }); },
        denyGameInvite(inviteId) { send({ type: 'deny_game_invite', inviteId }); },
        cancelGameInvite(inviteId) { send({ type: 'cancel_game_invite', inviteId }); },

        // Event registration
        onGameStart(cb) { callbacks.onGameStart = cb; },
        onThrowRejected(cb) { callbacks.onThrowRejected = cb; },
        // v112: New server-authoritative callbacks
        onThrowResult(cb) { callbacks.onThrowResult = cb; },
        onSyncPositions(cb) { callbacks.onSyncPositions = cb; },
        onOpponentThrowStarted(cb) { callbacks.onOpponentThrowStarted = cb; },
        onOpponentSweepChange(cb) { callbacks.onOpponentSweepChange = cb; },
        onOpponentDisconnected(cb) { callbacks.onOpponentDisconnected = cb; },
        onOpponentReconnected(cb) { callbacks.onOpponentReconnected = cb; },
        onOpponentLeft(cb) { callbacks.onOpponentLeft = cb; },
        onRematchRequested(cb) { callbacks.onRematchRequested = cb; },
        onRematchAccepted(cb) { callbacks.onRematchAccepted = cb; },
        onRoomCreated(cb) { callbacks.onRoomCreated = cb; },
        onRoomJoined(cb) { callbacks.onRoomJoined = cb; },
        onRoomError(cb) { callbacks.onRoomError = cb; },
        onQueueWaiting(cb) { callbacks.onQueueWaiting = cb; },
        onRoomExpired(cb) { callbacks.onRoomExpired = cb; },
        onDisconnect(cb) { callbacks.onDisconnect = cb; },
        onReconnected(cb) { callbacks.onReconnected = cb; },
        onReconnectFailed(cb) { callbacks.onReconnectFailed = cb; },
        onAuthSuccess(cb) { callbacks.onAuthSuccess = cb; },
        onAuthError(cb) { callbacks.onAuthError = cb; },
        onGameError(cb) { callbacks.onGameError = cb; },
        onProfileData(cb) { callbacks.onProfileData = cb; },
        onLeaderboard(cb) { callbacks.onLeaderboard = cb; },
        onGameHistory(cb) { callbacks.onGameHistory = cb; },
        onRatingUpdate(cb) { callbacks.onRatingUpdate = cb; },
        onSecurityQuestion(cb) { callbacks.onSecurityQuestion = cb; },
        onPasswordResetSuccess(cb) { callbacks.onPasswordResetSuccess = cb; },
        onGoogleClientId(cb) { callbacks.onGoogleClientId = cb; },
        onGoogleNeedsUsername(cb) { callbacks.onGoogleNeedsUsername = cb; },
        onVapidKey(cb) { callbacks.onVapidKey = cb; },
        // Friends
        onFriendsList(cb) { callbacks.onFriendsList = cb; },
        onPendingRequests(cb) { callbacks.onPendingRequests = cb; },
        onFriendRequestSent(cb) { callbacks.onFriendRequestSent = cb; },
        onFriendRequestReceived(cb) { callbacks.onFriendRequestReceived = cb; },
        onFriendRequestAccepted(cb) { callbacks.onFriendRequestAccepted = cb; },
        onFriendRequestDenied(cb) { callbacks.onFriendRequestDenied = cb; },
        onFriendRequestError(cb) { callbacks.onFriendRequestError = cb; },
        onFriendRemoved(cb) { callbacks.onFriendRemoved = cb; },
        onFriendPresence(cb) { callbacks.onFriendPresence = cb; },
        // Game invites
        onGameInviteSent(cb) { callbacks.onGameInviteSent = cb; },
        onGameInviteReceived(cb) { callbacks.onGameInviteReceived = cb; },
        onGameInviteError(cb) { callbacks.onGameInviteError = cb; },
        onGameInviteDenied(cb) { callbacks.onGameInviteDenied = cb; },
        onGameInviteCancelled(cb) { callbacks.onGameInviteCancelled = cb; },
        // Best Shots
        onBestShots(cb) { callbacks.onBestShots = cb; },
        onShotSubmitResult(cb) { callbacks.onShotSubmitResult = cb; },
        onVoteShotResult(cb) { callbacks.onVoteShotResult = cb; },
        // Async Multiplayer (v123)
        onMyGames(cb) { callbacks.onMyGames = cb; },
        onAsyncGameCreated(cb) { callbacks.onAsyncGameCreated = cb; },
        onGameLeft(cb) { callbacks.onGameLeft = cb; },
        onGameForfeited(cb) { callbacks.onGameForfeited = cb; },
        onGameCancelled(cb) { callbacks.onGameCancelled = cb; },
        onInviteDeclined(cb) { callbacks.onInviteDeclined = cb; }, // v127b
        onInviteAccepted(cb) { callbacks.onInviteAccepted = cb; }, // v127b
        onOpponentPresence(cb) { callbacks.onOpponentPresence = cb; }, // v128
        onOpponentForfeited(cb) { callbacks.onOpponentForfeited = cb; },
        // Search
        onSearchResults(cb) { callbacks.onSearchResults = cb; },
        // Connection verified
        onConnectionVerified(cb) { callbacks.onConnectionVerified = cb; },
        // Chat
        onChatMessage(cb) { callbacks.onChatMessage = cb; },
        onInviteInfo(cb) { callbacks.onInviteInfo = cb; },
        onMessages(cb) { callbacks.onMessages = cb; },
        // v130
        onState(cb) { callbacks.onState = cb; },
        onSeatTaken(cb) { callbacks.onSeatTaken = cb; },
        onGameModeChanged(cb) { callbacks.onGameModeChanged = cb; },
        onThrowAck(cb) { callbacks.onThrowAck = cb; },
        onSocketReopened(cb) { callbacks.onSocketReopened = cb; },
        // v112: Legacy no-op registrations (for any old code paths)
        onOpponentThrow(cb) { /* no-op in v112 */ },
        onAuthoritativeState(cb) { /* no-op in v112 */ },
        onSettleNudge(cb) { /* no-op in v112 */ },
        onTurnCorrection(cb) { /* no-op in v112 */ },
        onEndTransition(cb) { /* no-op in v112 */ },

        // State
        getMyTeam() { return myTeam; },
        getRoomCode() { return roomCode; },

        // Active game session persistence (for page refresh / back swipe / tab close recovery)
        getActiveSession() {
            // 1) Try sessionStorage first (same-tab, survives refresh)
            try {
                const code = sessionStorage.getItem('curling_active_room');
                const team = sessionStorage.getItem('curling_active_team');
                const tok = sessionStorage.getItem('curling_seat_token');
                if (code) return { roomCode: code, myTeam: team || null, seatToken: tok || null };
            } catch (e) { /* sessionStorage unavailable */ }
            // 2) Fall back to localStorage (survives tab close, 6-minute TTL)
            try {
                const code = localStorage.getItem('curling_active_room');
                const team = localStorage.getItem('curling_active_team');
                const tok = localStorage.getItem('curling_seat_token');
                const ts = parseInt(localStorage.getItem('curling_session_ts') || '0', 10);
                if (code && (Date.now() - ts) < SESSION_TTL_MS) {
                    return { roomCode: code, myTeam: team || null, seatToken: tok || null };
                }
                // Stale — clean up
                if (code) {
                    localStorage.removeItem('curling_active_room');
                    localStorage.removeItem('curling_active_team');
                    localStorage.removeItem('curling_seat_token');
                    localStorage.removeItem('curling_session_ts');
                }
            } catch (e) { /* localStorage unavailable */ }
            return null;
        },
        clearActiveSession() { clearActiveSession(); },
    };
})();
