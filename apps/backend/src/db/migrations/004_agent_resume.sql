-- Check results agents can rely on, and acknowledgements to resume a run with.

-- Hash of all files of the workspace when it was checked. NULL means "not known".
ALTER TABLE verification_runs ADD COLUMN state_sha256 TEXT
  CHECK (state_sha256 IS NULL OR length(state_sha256) = 64);

-- Nothing has written to this table so far. It asked for a Git commit, but learners change files
-- without one; `content_revision` is the hash the agent got together with the files.
DROP TABLE agent_acks;
CREATE TABLE agent_acks (
  key_id            INTEGER NOT NULL REFERENCES agent_keys(id) ON DELETE CASCADE,
  workspace_id      INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  content_revision  TEXT NOT NULL CHECK (length(content_revision) = 64),
  acked_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (key_id, workspace_id)
) WITHOUT ROWID, STRICT;
