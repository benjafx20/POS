CREATE TABLE promotions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120),
    subtitle TEXT NOT NULL DEFAULT '' CHECK (length(subtitle) <= 200),
    validity TEXT NOT NULL DEFAULT '' CHECK (length(validity) <= 100),
    file_type TEXT NOT NULL CHECK (file_type IN ('image', 'video')),
    object_key TEXT NOT NULL,
    duration_seconds INTEGER NOT NULL CHECK (duration_seconds BETWEEN 1 AND 120),
    display_order INTEGER NOT NULL CHECK (display_order BETWEEN 0 AND 999),
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX promotions_active_order ON promotions(active, display_order, id);
