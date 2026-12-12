-- Wave C2: Additive schema for realtime pair-programming & live-help collaboration.
-- Strictly zero BLOBs in SQLite; STRICT tables with cascading foreign keys.

CREATE TABLE workspace_collaborators (
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  collab_role  TEXT NOT NULL CHECK (collab_role IN ('driver', 'navigator', 'teacher_guest')),
  color_slot   INTEGER NOT NULL CHECK (color_slot BETWEEN 0 AND 7),
  joined_at    INTEGER NOT NULL,
  left_at      INTEGER,
  PRIMARY KEY (workspace_id, user_id)
) STRICT;

CREATE INDEX idx_wc_active_ws ON workspace_collaborators(workspace_id, left_at);
CREATE INDEX idx_wc_active_user ON workspace_collaborators(user_id, left_at);

-- Contributor attribution per snapshot (zero keystroke surveillance).
CREATE TABLE snapshot_contributors (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (snapshot_id, user_id)
) STRICT;

CREATE INDEX idx_sc_user ON snapshot_contributors(user_id);
