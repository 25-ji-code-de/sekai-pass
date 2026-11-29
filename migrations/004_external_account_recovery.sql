-- Administrator-approved, expiring recovery for a specific existing account.
-- No public endpoint can issue a grant; provider proof is still required.
CREATE TABLE IF NOT EXISTS external_account_recoveries (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider = 'google'),
    email TEXT NOT NULL,
    approved_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    approved_by TEXT NOT NULL,
    reason TEXT NOT NULL,
    consumed_at INTEGER,
    consumed_subject TEXT,
    PRIMARY KEY (user_id, provider)
);
