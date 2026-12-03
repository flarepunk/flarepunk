-- Support Modal ("Send feedback") submissions. Every message is stored before the email is sent,
-- so a failed send never loses feedback. email_status: pending → sent | failed.
CREATE TABLE feedback (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('feature', 'support', 'bug', 'general')),
  message TEXT NOT NULL,
  user_email TEXT,
  user_name TEXT,
  account_id TEXT,
  cf_connection_id TEXT,
  project TEXT,
  page TEXT,
  viewport TEXT,
  user_agent TEXT,
  email_status TEXT NOT NULL DEFAULT 'pending' CHECK (email_status IN ('pending', 'sent', 'failed')),
  email_message_id TEXT,
  email_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX feedback_created ON feedback (created_at);
CREATE INDEX feedback_status ON feedback (email_status);
