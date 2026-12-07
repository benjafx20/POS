CREATE TABLE login_attempts (
    attempt_key TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL CHECK (attempts > 0),
    window_started_at INTEGER NOT NULL
);

CREATE INDEX login_attempts_window_start ON login_attempts(window_started_at);
