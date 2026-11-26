-- Track writes from both generations of the app without changing users rows.
CREATE TABLE IF NOT EXISTS user_revisions (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users (id) ON UPDATE CASCADE ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0)
);

INSERT OR IGNORE INTO user_revisions (user_id)
SELECT id FROM users;

CREATE TRIGGER IF NOT EXISTS initialize_user_revision
AFTER INSERT ON users
BEGIN
  INSERT INTO user_revisions (user_id) VALUES (NEW.id);
END;

CREATE TRIGGER IF NOT EXISTS advance_user_revision
AFTER UPDATE ON users
BEGIN
  UPDATE user_revisions SET revision = revision + 1 WHERE user_id = NEW.id;
END;

CREATE VIEW IF NOT EXISTS users_with_revision AS
SELECT
  users.id, users.auth_provider_user_id, users.email, users.email_lookup,
  users.username, users.username_lookup, users.role, users.status,
  users.created_at, users.updated_at, user_revisions.revision
FROM users
LEFT JOIN user_revisions ON user_revisions.user_id = users.id;
