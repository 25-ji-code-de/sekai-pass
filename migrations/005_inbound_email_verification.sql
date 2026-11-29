CREATE TABLE IF NOT EXISTS inbound_email_verifications (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    session_hash TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at INTEGER NOT NULL,
    received_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_inbound_email_verifications_expires ON inbound_email_verifications(expires_at);
