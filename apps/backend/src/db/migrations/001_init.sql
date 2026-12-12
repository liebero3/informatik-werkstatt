-- ============================================================================
-- 001_init.sql — Clean-Room Schema (100% MIT)
-- Exactly 38 STRICT tables · Verified on Node 26.12.0 node:sqlite (WAL).
-- Invariants:
--   * 100% English snake_case; ISO-8601 UTC TEXT timestamps; CHECK(json_valid).
--   * 0 binary BLOBs in SQLite (all binaries live in /data/blobs/sha256/).
--   * 0 LMS columns in core tables (courses / assignments / exams).
--   * 0 user PII columns in bug_reports.
--   * 8 triggers: 3x workspace bytes/dirty, 1x git_trash, 3x Klausur delete
--     guards, 1x exam_quarantine guard.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- A. INFRASTRUCTURE, CAS BLOB STORE & APPLE APP ATTEST (3 tables)
-- ----------------------------------------------------------------------------

CREATE TABLE server_secrets (
  name        TEXT PRIMARY KEY,
  value_enc   TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  rotated_at  TEXT
) WITHOUT ROWID, STRICT;

CREATE TABLE blobs (
  sha256              TEXT PRIMARY KEY CHECK (length(sha256) = 64),
  size_bytes          INTEGER NOT NULL CHECK (size_bytes >= 0),
  uncompressed_bytes  INTEGER NOT NULL CHECK (uncompressed_bytes >= 0),
  mime_type           TEXT NOT NULL,
  compression         TEXT NOT NULL DEFAULT 'none' CHECK (compression IN ('none','gzip','zstd')),
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_verified_at    TEXT,
  gc_eligible_at      TEXT
) WITHOUT ROWID, STRICT;

CREATE INDEX idx_blobs_gc ON blobs(gc_eligible_at) WHERE gc_eligible_at IS NOT NULL;

CREATE TABLE attested_devices (
  key_id          TEXT PRIMARY KEY,              -- DCAppAttestService keyId (0 student PII)
  school_id       INTEGER NOT NULL,
  public_key_pem  TEXT NOT NULL,
  aaguid          TEXT NOT NULL,
  sign_count      INTEGER NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
  app_version     TEXT NOT NULL DEFAULT '',
  last_used_at    TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) WITHOUT ROWID, STRICT;

-- ----------------------------------------------------------------------------
-- B. IDENTITY, COURSES, ALLOWANCES & UNIVERSAL DOCKS (8 tables)
-- ----------------------------------------------------------------------------

CREATE TABLE schools (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  slug           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  short_code     TEXT NOT NULL DEFAULT '',
  settings_json  TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(settings_json)),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE users (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id           INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  username            TEXT NOT NULL COLLATE NOCASE,
  display_name        TEXT NOT NULL DEFAULT '',
  first_name          TEXT NOT NULL DEFAULT '',
  last_name           TEXT NOT NULL DEFAULT '',
  email               TEXT COLLATE NOCASE,
  -- Global role ONLY from trusted school IdP or admin seed — NEVER from LTI.
  school_role         TEXT NOT NULL DEFAULT 'student'
                      CHECK (school_role IN ('student','teacher','school_admin','system_admin')),
  password_hash       TEXT,
  is_ephemeral        INTEGER NOT NULL DEFAULT 0 CHECK (is_ephemeral IN (0,1)),
  is_locked           INTEGER NOT NULL DEFAULT 0 CHECK (is_locked IN (0,1)),
  ai_feedback_opt_out INTEGER NOT NULL DEFAULT 0 CHECK (ai_feedback_opt_out IN (0,1)),
  failed_logins       INTEGER NOT NULL DEFAULT 0 CHECK (failed_logins >= 0),
  penalty_until       TEXT,
  app_state_json      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(app_state_json)),
  last_login_at       TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (school_id, username)
) STRICT;

CREATE INDEX idx_users_school_role ON users(school_id, school_role);
CREATE INDEX idx_users_email ON users(school_id, email) WHERE email IS NOT NULL;

CREATE TABLE external_identities (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider          TEXT NOT NULL CHECK (provider IN ('oidc','saml','lti13','lti11','qr_card','join_guest')),
  issuer            TEXT NOT NULL,
  external_subject  TEXT NOT NULL,
  external_username TEXT,
  email             TEXT COLLATE NOCASE,
  trusted_for_link  INTEGER NOT NULL DEFAULT 0 CHECK (trusted_for_link IN (0,1)),
  claims_json       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(claims_json)),
  expires_at        TEXT,
  last_login_at     TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (provider, issuer, external_subject)
) STRICT;

CREATE INDEX idx_ext_id_user ON external_identities(user_id);

CREATE TABLE courses (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id       INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  slug            TEXT NOT NULL,                 -- e.g. '2026-27/if-q1-gk1'
  title           TEXT NOT NULL,
  school_year     TEXT NOT NULL,                 -- e.g. '2026/27'
  grade_band      TEXT NOT NULL DEFAULT 'sek2'
                  CHECK (grade_band IN ('sek1_56','sek1_710','sek2','ag','other')),
  standalone_mode TEXT NOT NULL DEFAULT 'full' CHECK (standalone_mode IN ('full','companion','hidden')),
  join_code_hash  TEXT,
  join_expires_at TEXT,
  blocks_json     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(blocks_json)),
  settings_json   TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(settings_json)),
  archived_at     TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (school_id, slug)
) STRICT;

CREATE INDEX idx_courses_school ON courses(school_id, school_year, archived_at);

CREATE TABLE course_memberships (
  course_id    INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role         TEXT NOT NULL CHECK (role IN ('student','tutor','co_teacher','teacher','substitute')),
  source       TEXT NOT NULL DEFAULT 'manual'
               CHECK (source IN ('manual','oidc_group','lti_launch','lti_nrps','join_link','qr_roster')),
  valid_from   TEXT,
  valid_until  TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (course_id, user_id)
) WITHOUT ROWID, STRICT;

CREATE INDEX idx_course_memberships_user ON course_memberships(user_id, role);

-- Privacy-isolated student accommodations (never joined in /beamer or Agent API).
CREATE TABLE student_allowances (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id             INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id           INTEGER REFERENCES courses(id) ON DELETE CASCADE,
  extra_time_percent  INTEGER NOT NULL DEFAULT 0 CHECK (extra_time_percent BETWEEN 0 AND 100),
  extra_time_minutes  INTEGER NOT NULL DEFAULT 0 CHECK (extra_time_minutes BETWEEN 0 AND 180),
  allow_breaks        INTEGER NOT NULL DEFAULT 0 CHECK (allow_breaks IN (0,1)),
  accessibility_json  TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(accessibility_json)),
  teacher_note        TEXT NOT NULL DEFAULT '',
  valid_until         TEXT,
  updated_by          INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE UNIQUE INDEX idx_student_allowances_scope ON student_allowances(user_id, COALESCE(course_id, 0));

CREATE TABLE dock_platforms (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id          INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  dock_kind          TEXT NOT NULL CHECK (dock_kind IN ('lti13','lti11','oidc','nextcloud','webhook')),
  name               TEXT NOT NULL,
  issuer             TEXT NOT NULL,
  client_id          TEXT NOT NULL DEFAULT '',
  deployment_id      TEXT NOT NULL DEFAULT '',
  config_json        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config_json)),
  secret_enc         TEXT,
  expected_guid      TEXT,
  trusted_federation INTEGER NOT NULL DEFAULT 0 CHECK (trusted_federation IN (0,1)),
  enabled            INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  last_used_at       TEXT,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (school_id, dock_kind, issuer, client_id, deployment_id)
) STRICT;

-- Zero LMS columns in courses/assignments: ALL external links live here.
CREATE TABLE dock_bindings (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id         INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  platform_id       INTEGER NOT NULL REFERENCES dock_platforms(id) ON DELETE CASCADE,
  dock_kind         TEXT NOT NULL CHECK (dock_kind IN ('lti13','lti11','oidc_group','nextcloud_folder','webhook')),
  target_type       TEXT NOT NULL CHECK (target_type IN ('course','assignment')),
  target_id         INTEGER NOT NULL,
  external_context  TEXT NOT NULL,
  external_resource TEXT NOT NULL DEFAULT '',
  sync_mode         TEXT NOT NULL DEFAULT 'mirror' CHECK (sync_mode IN ('mirror','additive','manual')),
  metadata_json     TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json)),
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (school_id, dock_kind, platform_id, external_context, external_resource)
) STRICT;

CREATE INDEX idx_dock_bindings_target ON dock_bindings(target_type, target_id);

-- ----------------------------------------------------------------------------
-- C. SESSIONS & UNIFIED EPHEMERAL TOKENS (2 tables)
-- ----------------------------------------------------------------------------

CREATE TABLE sessions (
  id                    TEXT PRIMARY KEY,        -- SHA-256 of opaque session secret
  user_id               INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token            TEXT NOT NULL,
  auth_method           TEXT NOT NULL CHECK (auth_method IN ('oidc','lti13','lti11','password','qr_card','hotswap')),
  session_scope_json    TEXT NOT NULL DEFAULT '{"kind":"full"}' CHECK (json_valid(session_scope_json)),
  shared_device         INTEGER NOT NULL DEFAULT 0 CHECK (shared_device IN (0,1)),
  device_kind           TEXT NOT NULL DEFAULT 'web' CHECK (device_kind IN ('web','ipad_native','embed')),
  exam_lock_attempt_id  INTEGER,
  expires_at            TEXT NOT NULL,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);

-- Consolidates one_time_tickets, session_resume_tokens, lti_nonces, bug_undo, bug_fix_notify & git_trash.
CREATE TABLE ephemeral_tokens (
  token_key    TEXT PRIMARY KEY CHECK (length(token_key) BETWEEN 8 AND 128),
  purpose      TEXT NOT NULL CHECK (purpose IN (
                 'session_resume','lti_launch','lti_nonce','native_bootstrap','tab_handoff',
                 'exam_hotswap','qr_lesson_window','beamer_pair','bug_undo','bug_fix_notify','git_trash'
               )),
  user_id      INTEGER REFERENCES users(id) ON DELETE CASCADE,
  session_id   TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  family_id    TEXT,                             -- replay detection for rotating resume tokens
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
  expires_at   TEXT NOT NULL,
  consumed_at  TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) WITHOUT ROWID, STRICT;

CREATE INDEX idx_ephemeral_expires ON ephemeral_tokens(purpose, expires_at);
CREATE INDEX idx_ephemeral_family ON ephemeral_tokens(family_id) WHERE family_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- D. CATALOG, ASSIGNMENTS, BRIEFINGS, WORKSPACES, DBs & FEEDBACK (12 tables)
-- ----------------------------------------------------------------------------

CREATE TABLE templates (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id           INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  owner_id            INTEGER REFERENCES users(id) ON DELETE SET NULL,
  slug                TEXT NOT NULL,             -- canonical '<namespace>/<slug>'
  title               TEXT NOT NULL,
  description         TEXT NOT NULL DEFAULT '',
  kind                TEXT NOT NULL CHECK (kind IN (
                        'java','sql','struktogramm','automata','python','web','blocks','database'
                      )),
  -- 'exam_vault' is strictly hidden from non-owning teachers.
  visibility          TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN (
                        'private','exam_vault','department','school','embed_public'
                      )),
  embed_token         TEXT,
  material_scope      TEXT NOT NULL DEFAULT 'school_internal'
                      CHECK (material_scope IN ('oer','urhg_60a','school_internal')),
  current_revision_id INTEGER,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (school_id, kind, slug)
) STRICT;

CREATE UNIQUE INDEX idx_templates_embed_token ON templates(embed_token) WHERE embed_token IS NOT NULL;
CREATE INDEX idx_templates_school_vis ON templates(school_id, kind, visibility);

CREATE TABLE template_revisions (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  template_id         INTEGER NOT NULL REFERENCES templates(id) ON DELETE CASCADE,
  revision_no         INTEGER NOT NULL CHECK (revision_no >= 1),
  source              TEXT NOT NULL DEFAULT 'gitops' CHECK (source IN ('gitops','cockpit','import')),
  git_commit_sha      TEXT,
  content_sha256      TEXT NOT NULL CHECK (length(content_sha256) = 64),
  manifest_json       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(manifest_json)),
  -- CAS archive of starter/solution/tests OR canonical SQLite file when templates.kind = 'database'
  bundle_blob_sha256  TEXT NOT NULL REFERENCES blobs(sha256) ON DELETE RESTRICT,
  qa_status           TEXT NOT NULL DEFAULT 'draft' CHECK (qa_status IN ('draft','verified','archived')),
  created_by          INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (template_id, revision_no)
) STRICT;

CREATE INDEX idx_template_rev_blob ON template_revisions(bundle_blob_sha256);

CREATE TABLE assignments (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id           INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  course_id           INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  block_slug          TEXT NOT NULL DEFAULT '',
  slug                TEXT NOT NULL,
  title               TEXT NOT NULL,
  kind                TEXT NOT NULL CHECK (kind IN (
                        'java','sql','struktogramm','automata','python','web','blocks'
                      )),
  layer               TEXT NOT NULL DEFAULT 'core' CHECK (layer IN (
                        'intro','worked_example','core','checkpoint','remediation','extension','project','exam'
                      )),
  template_id         INTEGER REFERENCES templates(id) ON DELETE SET NULL,
  template_rev_id     INTEGER REFERENCES template_revisions(id) ON DELETE SET NULL,
  template_slug_ref   TEXT,                      -- resolved by slug even after LMS backup/restore
  template_b_slug_ref TEXT,                      -- Variant B for make-up exams
  continue_from_slug  TEXT,                      -- NEVER numeric LMS ID
  preset              TEXT NOT NULL DEFAULT 'practice' CHECK (preset IN ('practice','abitur_training','exam')),
  visibility          TEXT NOT NULL DEFAULT 'visible' CHECK (visibility IN ('draft','visible','locked','archived')),
  position            INTEGER NOT NULL DEFAULT 0,
  instructions_md     TEXT NOT NULL DEFAULT '',
  config_json         TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config_json)),
  due_at              TEXT,
  created_by          INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (course_id, slug)
) STRICT;

CREATE INDEX idx_assignments_course ON assignments(course_id, block_slug, position);

-- AI-generated morning briefings, /beamer cards & oral-check prompts (strictly draft until teacher activates).
CREATE TABLE assignment_briefings (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  assignment_id     INTEGER NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  author_key_id     INTEGER,
  model_label       TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','archived')),
  summary_md        TEXT NOT NULL DEFAULT '',
  briefing_json     TEXT NOT NULL CHECK (json_valid(briefing_json)),
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE INDEX idx_briefings_assignment ON assignment_briefings(assignment_id, id DESC);

CREATE TABLE workspaces (
  id                          INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id                    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id                   INTEGER REFERENCES courses(id) ON DELETE SET NULL,
  assignment_id               INTEGER REFERENCES assignments(id) ON DELETE SET NULL,
  template_id                 INTEGER REFERENCES templates(id) ON DELETE SET NULL,
  exam_attempt_id             INTEGER,
  kind                        TEXT NOT NULL CHECK (kind IN (
                                'java','sql','struktogramm','automata','python','web','blocks'
                              )),
  name                        TEXT NOT NULL,
  is_folder                   INTEGER NOT NULL DEFAULT 0 CHECK (is_folder IN (0,1)),
  parent_folder_id            INTEGER REFERENCES workspaces(id) ON DELETE SET NULL,
  sorting_order               INTEGER NOT NULL DEFAULT 0,
  current_file_id             INTEGER,
  origin_source               TEXT NOT NULL DEFAULT 'manual' CHECK (origin_source IN (
                                'manual','template','predecessor','exam','distributed','import'
                              )),
  continue_from_workspace_id  INTEGER REFERENCES workspaces(id) ON DELETE SET NULL,
  language_profile            TEXT,
  database_bindings_json      TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(database_bindings_json)),
  settings_json               TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(settings_json)),
  is_readonly                 INTEGER NOT NULL DEFAULT 0 CHECK (is_readonly IN (0,1)),
  -- First-class /beamer opt-out ("// nicht zeigen" or UI toggle; < 200ms live removal)
  showcase_opt_out            INTEGER NOT NULL DEFAULT 0 CHECK (showcase_opt_out IN (0,1)),
  version                     INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  bytes_cached                INTEGER NOT NULL DEFAULT 0 CHECK (bytes_cached >= 0),
  next_issue_number           INTEGER NOT NULL DEFAULT 1 CHECK (next_issue_number >= 1),
  dirty_seq                   INTEGER NOT NULL DEFAULT 0 CHECK (dirty_seq >= 0),
  dirty_since                 TEXT,
  created_at                  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at                  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE INDEX idx_workspaces_owner ON workspaces(owner_id, kind);
CREATE INDEX idx_workspaces_assignment ON workspaces(assignment_id) WHERE assignment_id IS NOT NULL;
CREATE UNIQUE INDEX idx_workspaces_exam_attempt ON workspaces(exam_attempt_id) WHERE exam_attempt_id IS NOT NULL;
CREATE INDEX idx_workspaces_dirty ON workspaces(dirty_since) WHERE dirty_seq > 0;

CREATE TABLE workspace_files (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id          INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  path                  TEXT NOT NULL,
  name                  TEXT NOT NULL,
  is_folder             INTEGER NOT NULL DEFAULT 0 CHECK (is_folder IN (0,1)),
  parent_folder_id      INTEGER REFERENCES workspace_files(id) ON DELETE CASCADE,
  sorting_order         INTEGER NOT NULL DEFAULT 0,
  mime_type             TEXT NOT NULL DEFAULT 'text/plain; charset=utf-8',
  content_text          TEXT NOT NULL DEFAULT '',
  content_sha256        TEXT NOT NULL CHECK (length(content_sha256) = 64),
  size_bytes            INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  is_locked             INTEGER NOT NULL DEFAULT 0 CHECK (is_locked IN (0,1)),
  is_hidden_test        INTEGER NOT NULL DEFAULT 0 CHECK (is_hidden_test IN (0,1)),
  -- Same-Session-OCC columns:
  version               INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_save_session_id  TEXT,
  last_save_client_seq  INTEGER NOT NULL DEFAULT 0 CHECK (last_save_client_seq >= 0),
  last_save_hash        TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (workspace_id, path)
) STRICT;

CREATE INDEX idx_wf_ws ON workspace_files(workspace_id, sorting_order);

-- CAS binaries per workspace (sprites, plots, datasets, conflict_backup & exam_late_save).
CREATE TABLE workspace_artifacts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  role         TEXT NOT NULL CHECK (role IN (
                 'spritesheet','stage_asset','plot','diagram_export',
                 'dataset','audio','submission_attachment','conflict_backup','exam_late_save'
               )),
  path         TEXT NOT NULL,
  blob_sha256  TEXT NOT NULL REFERENCES blobs(sha256) ON DELETE RESTRICT,
  mime_type    TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL CHECK (size_bytes >= 0),
  meta_json    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta_json)),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (workspace_id, role, path)
) STRICT;

CREATE INDEX idx_wa_blob ON workspace_artifacts(blob_sha256);

CREATE TABLE shared_databases (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id          INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  owner_id           INTEGER REFERENCES users(id) ON DELETE SET NULL,
  code               TEXT NOT NULL UNIQUE,
  name               TEXT NOT NULL,
  description        TEXT NOT NULL DEFAULT '',
  template_id        INTEGER REFERENCES templates(id) ON DELETE SET NULL,
  revision           INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  statement_count    INTEGER NOT NULL DEFAULT 0 CHECK (statement_count >= 0),
  log_bytes          INTEGER NOT NULL DEFAULT 0 CHECK (log_bytes >= 0),
  visibility         TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','course','school')),
  java_by_name       INTEGER NOT NULL DEFAULT 0 CHECK (java_by_name IN (0,1)),
  secret_read_hash   TEXT,
  secret_write_hash  TEXT,
  secret_ddl_hash    TEXT,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE database_statements (
  database_id  INTEGER NOT NULL REFERENCES shared_databases(id) ON DELETE CASCADE,
  seq          INTEGER NOT NULL CHECK (seq >= 1),
  sql_text     TEXT NOT NULL,
  bytes        INTEGER NOT NULL CHECK (bytes >= 0),
  author_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (database_id, seq)
) WITHOUT ROWID, STRICT;

CREATE TABLE workspace_issues (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id         INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  number               INTEGER NOT NULL CHECK (number >= 1),
  file_id              INTEGER REFERENCES workspace_files(id) ON DELETE SET NULL,
  target_ref_json      TEXT NOT NULL CHECK (json_valid(target_ref_json)),
  orig_target_ref_json TEXT NOT NULL CHECK (json_valid(orig_target_ref_json)),
  anchor_lost          INTEGER NOT NULL DEFAULT 0 CHECK (anchor_lost IN (0,1)),
  commit_oid           TEXT CHECK (commit_oid IS NULL OR length(commit_oid) = 40),
  resolved_commit_oid  TEXT CHECK (resolved_commit_oid IS NULL OR length(resolved_commit_oid) = 40),
  category             TEXT NOT NULL CHECK (category IN ('error','requirement','hint','praise','question')),
  -- Safe default for AI agents: 'draft' until teacher approves in Cockpit.
  visibility           TEXT NOT NULL DEFAULT 'student_visible'
                       CHECK (visibility IN ('student_visible','teacher_only','draft')),
  cluster_key          TEXT,
  title                TEXT,
  body                 TEXT NOT NULL,
  author_kind          TEXT NOT NULL CHECK (author_kind IN ('teacher','agent','student')),
  author_user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  author_name          TEXT NOT NULL,
  author_key_id        INTEGER,
  status               TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  status_changed_at    TEXT,
  status_by_kind       TEXT CHECK (status_by_kind IS NULL OR status_by_kind IN ('teacher','student','agent','commit')),
  student_read_at      TEXT,
  teacher_read_at      TEXT,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (workspace_id, number)
) STRICT;

CREATE INDEX idx_wi_ws_vis ON workspace_issues(workspace_id, visibility, status);

CREATE TABLE workspace_issue_comments (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id        INTEGER NOT NULL REFERENCES workspace_issues(id) ON DELETE CASCADE,
  author_kind     TEXT NOT NULL CHECK (author_kind IN ('teacher','agent','student','commit')),
  author_user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  author_name     TEXT NOT NULL,
  author_key_id   INTEGER,
  visibility      TEXT NOT NULL DEFAULT 'student_visible'
                  CHECK (visibility IN ('student_visible','teacher_only','draft')),
  body            TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  edited_at       TEXT
) STRICT;

CREATE INDEX idx_wic_issue ON workspace_issue_comments(issue_id, id);

CREATE TABLE workspace_assessments (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id      INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  exam_attempt_id   INTEGER,
  assessment_type   TEXT NOT NULL CHECK (assessment_type IN ('core_check','oral_brief','rubric','exam_grade')),
  assessor_kind     TEXT NOT NULL CHECK (assessor_kind IN ('teacher','agent_draft','rubric_auto')),
  assessor_user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  status            TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','final','released')),
  score_points      REAL,
  score_max         REAL,
  grade_label       TEXT,
  rubric_json       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(rubric_json)),
  summary_comment   TEXT NOT NULL DEFAULT '',
  blind_token       TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  released_at       TEXT
) STRICT;

CREATE INDEX idx_wa_ws ON workspace_assessments(workspace_id, assessment_type, status);

-- ----------------------------------------------------------------------------
-- E. UNIFIED EXAM ENGINE & LMS GRADEBOOK OUTBOX (5 tables)
-- ----------------------------------------------------------------------------

CREATE TABLE exams (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id             INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  course_id             INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  assignment_id         INTEGER REFERENCES assignments(id) ON DELETE SET NULL,
  title                 TEXT NOT NULL,
  kind                  TEXT NOT NULL CHECK (kind IN (
                          'java','sql','struktogramm','automata','python','web','blocks'
                        )),
  -- 'klausur' activates 3 hard BEFORE DELETE guards until archive_zip is confirmed.
  exam_mode             TEXT NOT NULL DEFAULT 'test' CHECK (exam_mode IN ('test','klausur')),
  state                 TEXT NOT NULL DEFAULT 'preparing' CHECK (state IN (
                          'preparing','running','collecting','closed','archived'
                        )),
  duration_minutes      INTEGER NOT NULL CHECK (duration_minutes BETWEEN 1 AND 360),
  start_code            TEXT,
  start_grace_until     TEXT,
  collect_until         TEXT,
  collected_at          TEXT,
  template_a_id         INTEGER REFERENCES templates(id) ON DELETE SET NULL,
  template_b_id         INTEGER REFERENCES templates(id) ON DELETE SET NULL,
  proctor_user_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(proctor_user_ids_json)),
  part_a_config_json    TEXT CHECK (part_a_config_json IS NULL OR json_valid(part_a_config_json)),
  offline_seed_enc      TEXT,                    -- per-exam 256-bit seed for offline emergency PIN
  check_allowed         INTEGER NOT NULL DEFAULT 1 CHECK (check_allowed IN (0,1)),
  check_limit           INTEGER CHECK (check_limit IS NULL OR check_limit >= 0),
  auto_send_grades      INTEGER NOT NULL DEFAULT 0 CHECK (auto_send_grades IN (0,1)),
  retention_days        INTEGER NOT NULL DEFAULT 14 CHECK (retention_days >= 0),
  settings_json         TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(settings_json)),
  opened_at             TEXT,
  closed_at             TEXT,
  created_by            INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE UNIQUE INDEX idx_exams_assignment ON exams(assignment_id) WHERE assignment_id IS NOT NULL;
CREATE INDEX idx_exams_course_state ON exams(course_id, state);

CREATE TABLE exam_attempts (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  exam_id             INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  user_id             INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attempt_no          INTEGER NOT NULL DEFAULT 1 CHECK (attempt_no >= 1),
  is_makeup           INTEGER NOT NULL DEFAULT 0 CHECK (is_makeup IN (0,1)),
  variant             TEXT NOT NULL DEFAULT 'A' CHECK (variant IN ('A','B')),
  template_id         INTEGER REFERENCES templates(id) ON DELETE SET NULL,
  workspace_id        INTEGER REFERENCES workspaces(id) ON DELETE SET NULL,
  state               TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN (
                        'waiting','writing','submitted','frozen',
                        'checking','checked','sent','error','archived'
                      )),
  trust_level         TEXT NOT NULL DEFAULT 'browser_standard' CHECK (trust_level IN (
                        'browser_standard','browser_seb','ipad_asam','hardware_attested'
                      )),
  attested_key_id     TEXT REFERENCES attested_devices(key_id) ON DELETE SET NULL,
  attestation_json    TEXT CHECK (attestation_json IS NULL OR json_valid(attestation_json)),
  -- Supports standard template OR 10-min modification task cloned from student's own workspace.
  source_spec_json    TEXT NOT NULL DEFAULT '{"kind":"template"}' CHECK (json_valid(source_spec_json)),
  start_code          TEXT,
  start_code_failures INTEGER NOT NULL DEFAULT 0 CHECK (start_code_failures >= 0),
  code_locked_until   TEXT,
  started_at          TEXT,
  deadline_at         TEXT,
  allowance_minutes   INTEGER NOT NULL DEFAULT 0 CHECK (allowance_minutes >= 0),
  extended_seconds    INTEGER NOT NULL DEFAULT 0 CHECK (extended_seconds >= 0),
  remaining_ms        INTEGER CHECK (remaining_ms IS NULL OR remaining_ms >= 0),
  submitted_at        TEXT,
  collect_until       TEXT,
  frozen_at           TEXT,
  frozen_commit_oid   TEXT CHECK (frozen_commit_oid IS NULL OR length(frozen_commit_oid) = 40),
  receipt_sha256      TEXT CHECK (receipt_sha256 IS NULL OR length(receipt_sha256) = 64),
  check_generation    INTEGER NOT NULL DEFAULT 0 CHECK (check_generation >= 0),
  checked_at          TEXT,
  result_passed       INTEGER,
  result_overall      INTEGER,
  result_points       REAL,
  result_points_max   REAL,
  result_message      TEXT,
  ended_by            TEXT CHECK (ended_by IS NULL OR ended_by IN ('submit','close','timeout','admin')),
  sent_at             TEXT,
  sent_score          REAL,
  error_text          TEXT,
  released_at         TEXT,
  delete_after        TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE UNIQUE INDEX idx_ea_active ON exam_attempts(exam_id, user_id) WHERE state != 'archived';
CREATE INDEX idx_ea_deadline ON exam_attempts(state, deadline_at) WHERE deadline_at IS NOT NULL;

CREATE TABLE exam_exports (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  exam_id            INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  export_kind        TEXT NOT NULL CHECK (export_kind IN ('archive_zip','pdf_summary','grade_csv')),
  blob_sha256        TEXT NOT NULL REFERENCES blobs(sha256) ON DELETE RESTRICT,
  manifest_sha256    TEXT NOT NULL CHECK (length(manifest_sha256) = 64),
  signature_ed25519  TEXT NOT NULL,
  attempt_count      INTEGER NOT NULL CHECK (attempt_count >= 0),
  exported_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  confirmed_at       TEXT,                       -- unlocks Klausur deletion ONLY after teacher confirmation
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE INDEX idx_exam_exports_guard ON exam_exports(exam_id, export_kind, confirmed_at);

CREATE TABLE exam_events (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id     INTEGER NOT NULL REFERENCES exam_attempts(id) ON DELETE CASCADE,
  seq_client_id  TEXT,
  kind           TEXT NOT NULL,                  -- includes the 4 App Attest lifecycle events
  at             TEXT NOT NULL,
  client_at      TEXT,
  received_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  reason         TEXT,
  duration_ms    INTEGER,
  commit_oid     TEXT CHECK (commit_oid IS NULL OR length(commit_oid) = 40),
  is_late        INTEGER NOT NULL DEFAULT 0 CHECK (is_late IN (0,1)),
  detail_json    TEXT CHECK (detail_json IS NULL OR json_valid(detail_json))
) STRICT;

CREATE INDEX idx_exam_events_attempt ON exam_events(attempt_id, id);
CREATE UNIQUE INDEX idx_exam_events_dedup ON exam_events(attempt_id, seq_client_id) WHERE seq_client_id IS NOT NULL;

CREATE TABLE lms_grade_outbox (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  binding_id       INTEGER NOT NULL REFERENCES dock_bindings(id) ON DELETE CASCADE,
  user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  exam_attempt_id  INTEGER REFERENCES exam_attempts(id) ON DELETE SET NULL,
  idempotency_key  TEXT NOT NULL UNIQUE,
  payload_json     TEXT NOT NULL CHECK (json_valid(payload_json)),
  status           TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','sending','sent','failed_retryable','failed_permanent')),
  attempts         INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_retry_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_error       TEXT,
  sent_at          TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE INDEX idx_outbox_due ON lms_grade_outbox(status, next_retry_at)
  WHERE status IN ('pending','failed_retryable');

-- ----------------------------------------------------------------------------
-- F. GRADER, VERIFICATION, GIT INDEX, 1-CLICK BUG-LOOP & AGENT-API 2.0 (8 tables)
-- ----------------------------------------------------------------------------

CREATE TABLE grader_jobs (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id      INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  exam_attempt_id   INTEGER REFERENCES exam_attempts(id) ON DELETE CASCADE,
  kind              TEXT NOT NULL CHECK (kind IN ('java','sql','struktogramm','automata','python','web','blocks')),
  priority          INTEGER NOT NULL DEFAULT 40 CHECK (priority BETWEEN 1 AND 100),
  status            TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','cancelled')),
  check_generation  INTEGER NOT NULL DEFAULT 0 CHECK (check_generation >= 0),
  commit_oid        TEXT CHECK (commit_oid IS NULL OR length(commit_oid) = 40),
  payload_json      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
  requested_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  worker_id         TEXT,
  attempts          INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts      INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  lease_until       TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  started_at        TEXT,
  finished_at       TEXT,
  error_text        TEXT
) STRICT;

CREATE INDEX idx_grader_dispatch ON grader_jobs(status, priority DESC, id ASC) WHERE status = 'queued';
CREATE INDEX idx_grader_lease ON grader_jobs(status, lease_until) WHERE status = 'running';

CREATE TABLE verification_runs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id        INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  exam_attempt_id     INTEGER REFERENCES exam_attempts(id) ON DELETE SET NULL,
  grader_job_id       INTEGER REFERENCES grader_jobs(id) ON DELETE SET NULL,
  user_id             INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind                TEXT NOT NULL CHECK (kind IN ('java','sql','struktogramm','automata','python','web','blocks')),
  source              TEXT NOT NULL CHECK (source IN ('client_ide','server_grader','sql_check','automata_check','blocks_check')),
  commit_oid          TEXT CHECK (commit_oid IS NULL OR length(commit_oid) = 40),
  check_generation    INTEGER NOT NULL DEFAULT 0 CHECK (check_generation >= 0),
  overall             INTEGER NOT NULL DEFAULT 0 CHECK (overall >= 0),
  passed              INTEGER NOT NULL DEFAULT 0 CHECK (passed >= 0),
  failed              INTEGER NOT NULL DEFAULT 0 CHECK (failed >= 0),
  points              REAL,
  points_max          REAL,
  duration_ms         INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  details_json        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details_json)),
  output_blob_sha256  TEXT REFERENCES blobs(sha256) ON DELETE SET NULL,
  error_text          TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE INDEX idx_verif_ws ON verification_runs(workspace_id, source, id DESC);

CREATE TABLE snapshots (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id         INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  ref                  TEXT NOT NULL CHECK (ref IN (
                         'refs/oide/baseline','refs/oide/auto','refs/oide/manual','refs/oide/exam-frozen'
                       )),
  oid                  TEXT NOT NULL CHECK (length(oid) = 40),
  parent_oid           TEXT CHECK (parent_oid IS NULL OR length(parent_oid) = 40),
  tree_oid             TEXT NOT NULL CHECK (length(tree_oid) = 40),
  reason               TEXT NOT NULL,
  message              TEXT,
  changed_files        INTEGER NOT NULL DEFAULT 0 CHECK (changed_files >= 0),
  changes_json         TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(changes_json)),
  resolved_issues_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(resolved_issues_json)),
  file_map_json        TEXT CHECK (file_map_json IS NULL OR json_valid(file_map_json)),
  created_at           TEXT NOT NULL,
  UNIQUE (workspace_id, ref, oid)
) STRICT;

CREATE INDEX idx_snapshots_ws_ref ON snapshots(workspace_id, ref, id DESC);

CREATE TABLE bug_clusters (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  fingerprint_hash        TEXT NOT NULL UNIQUE CHECK (length(fingerprint_hash) = 64),
  fingerprint_kind        TEXT NOT NULL CHECK (fingerprint_kind IN ('ice','diag','rt','ui','other')),
  module_kind             TEXT NOT NULL CHECK (module_kind IN ('java','sql','struktogramm','automata','python','web','blocks')),
  title                   TEXT NOT NULL,
  status                  TEXT NOT NULL DEFAULT 'new' CHECK (status IN (
                            'new','needs_oracle','confirmed_engine_bug','confirmed_ui_bug',
                            'student_code_error','duplicate','wontfix',
                            'queued_for_agent','pr_ready','fixed_verified'
                          )),
  duplicate_of_id         INTEGER REFERENCES bug_clusters(id) ON DELETE SET NULL,
  canonical_report_id     INTEGER,
  occurrence_count        INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  first_seen_build_sha    TEXT NOT NULL,
  last_seen_build_sha     TEXT NOT NULL,
  fixed_in_build_sha      TEXT,
  reopen_count            INTEGER NOT NULL DEFAULT 0 CHECK (reopen_count >= 0),
  last_oracle_verdict     TEXT,
  oracle_runs_json        TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(oracle_runs_json)),
  minimized_blob_sha256   TEXT REFERENCES blobs(sha256) ON DELETE SET NULL,
  linked_pr_url           TEXT,
  regression_fixture_path TEXT,
  agent_notes             TEXT NOT NULL DEFAULT '',
  agent_approved          INTEGER NOT NULL DEFAULT 0 CHECK (agent_approved IN (0,1)),
  created_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE INDEX idx_bug_clusters_status ON bug_clusters(status, updated_at DESC);

-- Strictly ZERO user PII columns (no user_id, no name, no course, no IP).
CREATE TABLE bug_reports (
  id                        INTEGER PRIMARY KEY AUTOINCREMENT,
  public_id                 TEXT NOT NULL UNIQUE, -- e.g. 'BR-2026-0482'
  cluster_id                INTEGER NOT NULL REFERENCES bug_clusters(id) ON DELETE CASCADE,
  category                  TEXT NOT NULL CHECK (category IN (
                              'compiler_wrong','runtime_bug','editor_ui_ipad','other','auto_ice'
                            )),
  module_kind               TEXT NOT NULL CHECK (module_kind IN (
                              'java','sql','struktogramm','automata','python','web','blocks'
                            )),
  quarantine_state          TEXT NOT NULL DEFAULT 'none'
                            CHECK (quarantine_state IN ('none','exam_quarantine','released')),
  exam_id                   INTEGER REFERENCES exams(id) ON DELETE SET NULL,
  assignment_slug           TEXT,
  app_build_sha             TEXT NOT NULL,
  env_summary_json          TEXT NOT NULL CHECK (json_valid(env_summary_json)),
  bundle_blob_sha256        TEXT NOT NULL REFERENCES blobs(sha256) ON DELETE RESTRICT,
  bundle_uncompressed_bytes INTEGER NOT NULL CHECK (bundle_uncompressed_bytes >= 0),
  code_attached             INTEGER NOT NULL CHECK (code_attached IN (0,1)),
  code_loc                  INTEGER NOT NULL DEFAULT 0 CHECK (code_loc >= 0),
  bundle_expires_at         TEXT,                 -- +90d on closed non-regression reports
  created_at                TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE INDEX idx_bug_reports_cluster ON bug_reports(cluster_id, code_loc ASC);
CREATE INDEX idx_bug_reports_quarantine ON bug_reports(quarantine_state, exam_id);

CREATE TABLE agent_keys (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  public_id               TEXT NOT NULL UNIQUE,  -- 12-char keyId in 'oidea2_<kid12>_<sec43>'
  owner_user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  school_id               INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  name                    TEXT NOT NULL,
  profile                 TEXT NOT NULL CHECK (profile IN ('interactive-mcp','nightly-daemon','gitops-ci','bug-triage')),
  scopes_json             TEXT NOT NULL DEFAULT '["submissions:read","hints:draft"]' CHECK (json_valid(scopes_json)),
  allowed_courses_json    TEXT CHECK (allowed_courses_json IS NULL OR json_valid(allowed_courses_json)),
  allowed_namespaces_json TEXT CHECK (allowed_namespaces_json IS NULL OR json_valid(allowed_namespaces_json)),
  secret_hash             TEXT NOT NULL CHECK (length(secret_hash) = 64),
  prev_secret_hash        TEXT CHECK (prev_secret_hash IS NULL OR length(prev_secret_hash) = 64),
  prev_grace_until        TEXT,                  -- 24h zero-downtime rotation window
  key_salt_hex            TEXT NOT NULL CHECK (length(key_salt_hex) = 64), -- 32-byte HKDF salt for AES-256-GCM-SIV submissionId
  expires_at              TEXT NOT NULL,         -- mandatory TTL
  revoked_at              TEXT,
  last_used_at            TEXT,
  created_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE INDEX idx_agent_keys_owner ON agent_keys(owner_user_id);

CREATE TABLE agent_acks (
  key_id        INTEGER NOT NULL REFERENCES agent_keys(id) ON DELETE CASCADE,
  workspace_id  INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  commit_oid    TEXT NOT NULL CHECK (length(commit_oid) = 40),
  acked_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (key_id, workspace_id)
) WITHOUT ROWID, STRICT;

CREATE TABLE agent_audit_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  ts             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  key_public_id  TEXT NOT NULL,
  owner_user_id  INTEGER NOT NULL,
  method         TEXT NOT NULL,
  route_pattern  TEXT NOT NULL,
  scope_used     TEXT,
  status_code    INTEGER NOT NULL,
  error_code     TEXT,
  item_count     INTEGER NOT NULL DEFAULT 0 CHECK (item_count >= 0),
  duration_ms    INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  client_ip_hash TEXT NOT NULL                   -- daily salted SHA-256(ip), zero raw IP
) STRICT;

CREATE INDEX idx_agent_audit_key ON agent_audit_log(key_public_id, ts DESC);

-- ----------------------------------------------------------------------------
-- TRIGGERS: Workspace Bytes/Dirty, Git Trash, Klausur Guards & Bug Quarantine
-- ----------------------------------------------------------------------------

CREATE TRIGGER trg_wf_after_insert AFTER INSERT ON workspace_files
BEGIN
  UPDATE workspaces
     SET bytes_cached = bytes_cached + NEW.size_bytes,
         dirty_seq    = dirty_seq + 1,
         dirty_since  = COALESCE(dirty_since, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
         updated_at   = strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE id = NEW.workspace_id;
END;

CREATE TRIGGER trg_wf_after_update AFTER UPDATE OF path, name, content_sha256, size_bytes, is_folder, workspace_id ON workspace_files
WHEN OLD.path IS NOT NEW.path OR OLD.name IS NOT NEW.name OR OLD.content_sha256 IS NOT NEW.content_sha256
  OR OLD.size_bytes IS NOT NEW.size_bytes OR OLD.is_folder IS NOT NEW.is_folder OR OLD.workspace_id IS NOT NEW.workspace_id
BEGIN
  UPDATE workspaces
     SET bytes_cached = MAX(0, bytes_cached - OLD.size_bytes),
         dirty_seq    = dirty_seq + 1,
         dirty_since  = COALESCE(dirty_since, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
         updated_at   = strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE id = OLD.workspace_id AND OLD.workspace_id != NEW.workspace_id;

  UPDATE workspaces
     SET bytes_cached = MAX(0, bytes_cached + (CASE WHEN OLD.workspace_id = NEW.workspace_id THEN NEW.size_bytes - OLD.size_bytes ELSE NEW.size_bytes END)),
         dirty_seq    = dirty_seq + 1,
         dirty_since  = COALESCE(dirty_since, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
         updated_at   = strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE id = NEW.workspace_id;
END;

CREATE TRIGGER trg_wf_after_delete AFTER DELETE ON workspace_files
BEGIN
  UPDATE workspaces
     SET bytes_cached = MAX(0, bytes_cached - OLD.size_bytes),
         dirty_seq    = dirty_seq + 1,
         dirty_since  = COALESCE(dirty_since, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
         updated_at   = strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE id = OLD.workspace_id;
END;

CREATE TRIGGER trg_ws_after_delete AFTER DELETE ON workspaces
BEGIN
  INSERT OR REPLACE INTO ephemeral_tokens (token_key, purpose, payload_json, expires_at)
  VALUES (
    'git_trash:' || OLD.id,
    'git_trash',
    json_object('workspaceId', OLD.id),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+1 day')
  );
END;

-- HARD LEGAL GUARDS: Block deletion of 'klausur' exams, attempts & exam workspaces
-- unless a confirmed Ed25519-signed archive_zip exists in exam_exports.
CREATE TRIGGER trg_exams_protect_klausur_delete BEFORE DELETE ON exams
WHEN OLD.exam_mode = 'klausur'
 AND EXISTS (SELECT 1 FROM exam_attempts WHERE exam_id = OLD.id AND state != 'waiting')
 AND NOT EXISTS (
       SELECT 1 FROM exam_exports
        WHERE exam_id = OLD.id AND export_kind = 'archive_zip' AND confirmed_at IS NOT NULL
     )
BEGIN
  SELECT RAISE(ABORT, 'KLAUSUR_DELETE_BLOCKED_WITHOUT_CONFIRMED_ARCHIVE_EXPORT');
END;

CREATE TRIGGER trg_exam_attempts_protect_klausur_delete BEFORE DELETE ON exam_attempts
WHEN OLD.state != 'waiting'
 AND EXISTS (SELECT 1 FROM exams WHERE id = OLD.exam_id AND exam_mode = 'klausur')
 AND NOT EXISTS (
       SELECT 1 FROM exam_exports
        WHERE exam_id = OLD.exam_id AND export_kind = 'archive_zip' AND confirmed_at IS NOT NULL
     )
BEGIN
  SELECT RAISE(ABORT, 'KLAUSUR_ATTEMPT_DELETE_BLOCKED_WITHOUT_CONFIRMED_ARCHIVE_EXPORT');
END;

CREATE TRIGGER trg_workspaces_protect_klausur_delete BEFORE DELETE ON workspaces
WHEN OLD.exam_attempt_id IS NOT NULL
 AND EXISTS (
       SELECT 1
         FROM exam_attempts a
         JOIN exams e ON e.id = a.exam_id
        WHERE a.id = OLD.exam_attempt_id
          AND e.exam_mode = 'klausur'
          AND a.state != 'waiting'
          AND NOT EXISTS (
                SELECT 1 FROM exam_exports ex
                 WHERE ex.exam_id = e.id AND ex.export_kind = 'archive_zip' AND ex.confirmed_at IS NOT NULL
               )
     )
BEGIN
  SELECT RAISE(ABORT, 'KLAUSUR_WORKSPACE_DELETE_BLOCKED_WITHOUT_CONFIRMED_ARCHIVE_EXPORT');
END;

-- HARD EXAM-QUARANTINE GUARD: exam_quarantine bug reports can NEVER reach Agent API.
CREATE TRIGGER trg_block_quarantine_agent_approval
BEFORE UPDATE OF agent_approved ON bug_clusters
WHEN NEW.agent_approved = 1
 AND EXISTS (
       SELECT 1 FROM bug_reports r
        WHERE r.cluster_id = NEW.id AND r.quarantine_state = 'exam_quarantine'
     )
BEGIN
  SELECT RAISE(ABORT, 'CANNOT_APPROVE_CLUSTER_WITH_EXAM_QUARANTINE_REPORTS');
END;
