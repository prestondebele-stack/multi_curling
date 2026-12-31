// ============================================================
// DATABASE - PostgreSQL connection and schema management
// ============================================================

const { Pool } = require('pg');

let pool = null;
let dbAvailable = false;

function init() {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
        console.log('No DATABASE_URL set — running without database (no accounts)');
        return;
    }

    // Test mode: in-memory Postgres emulator (dev dependency) so the full
    // persistence path can be exercised without a real database.
    if (connectionString === 'pg-mem') {
        const { newDb, DataType } = require('pg-mem');
        const mem = newDb();
        // pg-mem has no date_trunc; Shot of the Week needs the 'week' form
        const weekStart = (unit, d) => {
            const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
            day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7);
            return day;
        };
        for (const type of [DataType.timestamp, DataType.timestamptz]) {
            mem.public.registerFunction({ name: 'date_trunc', args: [DataType.text, type], returns: type, implementation: weekStart });
        }
        const adapter = mem.adapters.createPg();
        pool = new adapter.Pool();
        console.log('Using in-memory pg-mem database (test mode)');
        return;
    }

    pool = new Pool({
        connectionString,
        ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
        max: 20,
        min: 2,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 5000,
        statement_timeout: 10000, // Kill queries after 10s
    });

    pool.on('error', (err) => {
        console.error('Database pool error:', err.message);
    });
}

async function initSchema() {
    if (!pool) return;

    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS users (
                id SERIAL PRIMARY KEY,
                username VARCHAR(20) UNIQUE NOT NULL,
                password_hash VARCHAR(72) NOT NULL,
                country VARCHAR(2) DEFAULT '',
                wins INTEGER DEFAULT 0,
                losses INTEGER DEFAULT 0,
                draws INTEGER DEFAULT 0,
                rating INTEGER DEFAULT 1200,
                created_at TIMESTAMP DEFAULT NOW(),
                last_seen TIMESTAMP DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS friendships (
                id SERIAL PRIMARY KEY,
                user_id INTEGER REFERENCES users(id),
                friend_id INTEGER REFERENCES users(id),
                status VARCHAR(10) DEFAULT 'pending',
                created_at TIMESTAMP DEFAULT NOW(),
                UNIQUE(user_id, friend_id)
            );

            CREATE TABLE IF NOT EXISTS game_history (
                id SERIAL PRIMARY KEY,
                red_user_id INTEGER REFERENCES users(id),
                yellow_user_id INTEGER REFERENCES users(id),
                red_score INTEGER,
                yellow_score INTEGER,
                winner_id INTEGER REFERENCES users(id),
                end_count INTEGER,
                played_at TIMESTAMP DEFAULT NOW()
            );
        `);
        // Add security question columns (safe migration for existing DBs)
        await pool.query(`
            ALTER TABLE users ADD COLUMN IF NOT EXISTS security_question VARCHAR(100) DEFAULT '';
            ALTER TABLE users ADD COLUMN IF NOT EXISTS security_answer_hash VARCHAR(72) DEFAULT '';
        `);

        // Add first/last name columns (safe migration for existing DBs)
        await pool.query(`
            ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name VARCHAR(30) DEFAULT '';
            ALTER TABLE users ADD COLUMN IF NOT EXISTS last_name VARCHAR(30) DEFAULT '';
        `);

        // Google Sign-In column (safe migration for existing DBs)
        await pool.query(`
            ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id VARCHAR(30) DEFAULT NULL;
        `);
        // Partial unique index: only one row per google_id, but allow many NULLs
        await pool.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_id ON users (google_id) WHERE google_id IS NOT NULL;
        `);

        // Push notification subscriptions
        await pool.query(`
            CREATE TABLE IF NOT EXISTS push_subscriptions (
                id SERIAL PRIMARY KEY,
                user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                endpoint TEXT NOT NULL,
                p256dh TEXT NOT NULL,
                auth TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT NOW(),
                UNIQUE(endpoint)
            );
        `);

        // Best Shot of the Week
        await pool.query(`
            CREATE TABLE IF NOT EXISTS shot_submissions (
                id SERIAL PRIMARY KEY,
                user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                throw_params JSONB NOT NULL,
                pre_throw_stones JSONB NOT NULL,
                final_stones JSONB NOT NULL,
                thrower_team VARCHAR(6) NOT NULL,
                week_start DATE NOT NULL,
                vote_count INTEGER DEFAULT 0,
                submitted_at TIMESTAMP DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_shots_week ON shot_submissions(week_start);
            CREATE INDEX IF NOT EXISTS idx_shots_user_week ON shot_submissions(user_id, week_start);

            CREATE TABLE IF NOT EXISTS shot_votes (
                id SERIAL PRIMARY KEY,
                user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                shot_id INTEGER REFERENCES shot_submissions(id) ON DELETE CASCADE,
                voted_at TIMESTAMP DEFAULT NOW(),
                UNIQUE(user_id, shot_id)
            );
        `);

        // v123: Async Multiplayer — persistent game state
        await pool.query(`
            CREATE TABLE IF NOT EXISTS async_games (
                id SERIAL PRIMARY KEY,
                game_code VARCHAR(8) UNIQUE NOT NULL,
                red_user_id INTEGER REFERENCES users(id),
                yellow_user_id INTEGER REFERENCES users(id),
                current_team VARCHAR(6) NOT NULL DEFAULT 'red',
                phase VARCHAR(20) NOT NULL DEFAULT 'waiting',
                settled_stones JSONB DEFAULT '[]',
                red_thrown INTEGER DEFAULT 0,
                yellow_thrown INTEGER DEFAULT 0,
                current_end INTEGER DEFAULT 1,
                total_ends INTEGER DEFAULT 4,
                red_score INTEGER DEFAULT 0,
                yellow_score INTEGER DEFAULT 0,
                hammer VARCHAR(6) DEFAULT 'yellow',
                end_scores JSONB DEFAULT '[]',
                fgz_protected_stones JSONB DEFAULT '[]',
                last_throw_params JSONB,
                last_pre_throw_stones JSONB,
                created_at TIMESTAMP DEFAULT NOW(),
                updated_at TIMESTAMP DEFAULT NOW(),
                last_move_at TIMESTAMP DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_async_red ON async_games(red_user_id) WHERE phase != 'finished';
            CREATE INDEX IF NOT EXISTS idx_async_yellow ON async_games(yellow_user_id) WHERE phase != 'finished';

            -- v125: Track invited friend on waiting game cards
            ALTER TABLE async_games ADD COLUMN IF NOT EXISTS invited_username VARCHAR(30) DEFAULT NULL;

            -- v127b: Track invited user ID so invites show in their My Games
            ALTER TABLE async_games ADD COLUMN IF NOT EXISTS invited_user_id INTEGER DEFAULT NULL;
        `);

        // v130: Live games are persisted too (mode='live'), state version for
        // client resync, and reminder bookkeeping (at most one per day).
        // v136: either player can nominate a shot; the same shot counts once
        await pool.query(`ALTER TABLE shot_submissions ADD COLUMN IF NOT EXISTS nominated_by INTEGER DEFAULT NULL;`);
        await pool.query(`ALTER TABLE shot_submissions ADD COLUMN IF NOT EXISTS shot_key VARCHAR(80) DEFAULT NULL;`);
        await pool.query(`ALTER TABLE async_games ADD COLUMN IF NOT EXISTS mode VARCHAR(10) DEFAULT 'async';`);
        await pool.query(`ALTER TABLE async_games ADD COLUMN IF NOT EXISTS seq INTEGER DEFAULT 0;`);
        await pool.query(`ALTER TABLE async_games ADD COLUMN IF NOT EXISTS reminded_at TIMESTAMP DEFAULT NULL;`);

        // v142: Visitor counts: daily totals only, nothing about any person
        await pool.query(`
            CREATE TABLE IF NOT EXISTS daily_counts (
                day VARCHAR(10) NOT NULL,
                event VARCHAR(20) NOT NULL,
                n INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (day, event)
            );
        `);

        // v139: Messages stay with their game, unread until the other player opens them
        await pool.query(`
            CREATE TABLE IF NOT EXISTS game_messages (
                id SERIAL PRIMARY KEY,
                game_code VARCHAR(8) NOT NULL,
                from_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                to_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                text VARCHAR(80) NOT NULL,
                is_read BOOLEAN NOT NULL DEFAULT FALSE,
                created_at TIMESTAMP DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_messages_game ON game_messages(game_code);
            CREATE INDEX IF NOT EXISTS idx_messages_to ON game_messages(to_user_id);
        `);

        // v130: Login sessions survive server restarts / deploys
        await pool.query(`
            CREATE TABLE IF NOT EXISTS sessions (
                token VARCHAR(64) PRIMARY KEY,
                user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                username VARCHAR(30) NOT NULL,
                created_at TIMESTAMP DEFAULT NOW(),
                last_used_at TIMESTAMP DEFAULT NOW()
            );
        `);

        dbAvailable = true;
        console.log('Database schema initialized');
    } catch (err) {
        console.error('Database schema initialization failed:', err.message);
    }
}

function query(text, params) {
    if (!pool) return Promise.reject(new Error('No database'));
    return pool.query(text, params);
}

function isAvailable() {
    return dbAvailable;
}

module.exports = { init, initSchema, query, isAvailable };
