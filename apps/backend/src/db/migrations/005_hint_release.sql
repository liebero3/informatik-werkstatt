-- What a hint was before a teacher released it, so that taking it back restores a note for the
-- teacher as one. NULL means that no teacher has released it.
ALTER TABLE workspace_issues ADD COLUMN visibility_before_release TEXT
  CHECK (visibility_before_release IS NULL OR visibility_before_release IN ('teacher_only','draft'));
