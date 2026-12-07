CREATE TABLE audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type TEXT NOT NULL,
    actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    actor_username TEXT NOT NULL,
    actor_role TEXT NOT NULL DEFAULT '',
    target_id TEXT,
    details_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details_json)),
    client_ip TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX audit_events_created ON audit_events(created_at DESC, id DESC);
CREATE INDEX audit_events_type_created ON audit_events(event_type, created_at DESC);

CREATE TRIGGER users_keep_last_admin
BEFORE UPDATE OF role, active ON users
WHEN OLD.role = 'Administrador' AND OLD.active = 1
  AND (NEW.role != 'Administrador' OR NEW.active != 1)
  AND (SELECT COUNT(*) FROM users WHERE role = 'Administrador' AND active = 1) <= 1
BEGIN
    SELECT RAISE(ABORT, 'last_active_admin');
END;
