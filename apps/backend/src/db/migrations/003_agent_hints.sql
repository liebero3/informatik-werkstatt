-- Repeatable agent requests and hints that know which text they refer to.
-- Additive: rows from before keep NULL, which means "not known".

-- `idempotency_key` comes from the agent or is 'sha256:' || request_sha256.
-- `request_sha256` recognises the same content. Together with `read_sha256`, the baseSha256 of
-- the request, it recognises a repetition, also after the learner has changed the file.
-- `base_sha256` is workspace_files.content_sha256 of the text the hint was written for. A
-- different hash of the file today means that the lines may no longer fit.
ALTER TABLE workspace_issues ADD COLUMN idempotency_key TEXT;
ALTER TABLE workspace_issues ADD COLUMN request_sha256 TEXT
  CHECK (request_sha256 IS NULL OR length(request_sha256) = 64);
ALTER TABLE workspace_issues ADD COLUMN read_sha256 TEXT
  CHECK (read_sha256 IS NULL OR length(read_sha256) = 64);
ALTER TABLE workspace_issues ADD COLUMN base_sha256 TEXT
  CHECK (base_sha256 IS NULL OR length(base_sha256) = 64);

CREATE UNIQUE INDEX idx_wi_agent_request
  ON workspace_issues(workspace_id, author_key_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE assignment_briefings ADD COLUMN idempotency_key TEXT;
ALTER TABLE assignment_briefings ADD COLUMN request_sha256 TEXT
  CHECK (request_sha256 IS NULL OR length(request_sha256) = 64);

CREATE UNIQUE INDEX idx_briefings_agent_request
  ON assignment_briefings(assignment_id, author_key_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
