CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, is_admin INTEGER DEFAULT 0, created_at TEXT);
CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, public_key TEXT NOT NULL, counter INTEGER DEFAULT 0, transports TEXT, created_at TEXT, last_used_at TEXT);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT, created_at TEXT, label TEXT);
CREATE TABLE IF NOT EXISTS invites (code_hash TEXT PRIMARY KEY, name TEXT NOT NULL, is_admin INTEGER DEFAULT 0, existing_user_id TEXT, expires_at TEXT, used_by TEXT, used_at TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS challenges (id TEXT PRIMARY KEY, kind TEXT, user_id TEXT, invite_hash TEXT, challenge TEXT, expires_at TEXT);
CREATE TABLE IF NOT EXISTS item_people (hash TEXT, person TEXT, source TEXT, added_by TEXT, added_at TEXT, removed_by TEXT, removed_at TEXT, PRIMARY KEY(hash,person));
CREATE TABLE IF NOT EXISTS face_refs (id TEXT PRIMARY KEY, person TEXT NOT NULL, s3_key TEXT NOT NULL, src TEXT, added_by TEXT, created_at TEXT, deleted_at TEXT);
