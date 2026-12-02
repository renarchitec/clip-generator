PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  transcript_source TEXT NOT NULL DEFAULT 'youtube',
  primary_source_json TEXT,
  split_screen_json TEXT,
  source_watermark_json TEXT,
  hook_template TEXT,
  hook_motion_entrance TEXT NOT NULL DEFAULT 'none',
  hook_motion_exit TEXT NOT NULL DEFAULT 'none',
  run_seq INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'queued',
  stage TEXT,
  progress REAL NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'auto',
  reframe TEXT NOT NULL DEFAULT 'center_crop',
  captions INTEGER NOT NULL DEFAULT 1,
  two_speakers INTEGER NOT NULL DEFAULT 0,
  facecam INTEGER NOT NULL DEFAULT 0,
  aspect_ratio TEXT NOT NULL DEFAULT '9:16',
  caption_language TEXT NOT NULL DEFAULT 'auto',
  custom_hashtags_json TEXT NOT NULL DEFAULT '[]',
  max_source_sec INTEGER,
  description TEXT,
  clip_count INTEGER NOT NULL DEFAULT 3,
  target_duration_sec REAL NOT NULL DEFAULT 45,
  ranges_json TEXT,
  caption_style_json TEXT,
  watermark_json TEXT,
  outro_json TEXT,
  hook_banner INTEGER NOT NULL DEFAULT 0,
  normalize_audio INTEGER NOT NULL DEFAULT 1,
  error TEXT,
  message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS clips (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  start_sec REAL NOT NULL,
  end_sec REAL NOT NULL,
  file_path TEXT NOT NULL,
  caption TEXT,
  hashtags_json TEXT NOT NULL DEFAULT '[]',
  platform_captions_json TEXT,
  transcript TEXT,
  viral_score INTEGER,
  hook_text TEXT,
  created_at TEXT NOT NULL,
  downloaded_at TEXT,
  UNIQUE(job_id, file_path)
);
CREATE TABLE IF NOT EXISTS media_assets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  duration_sec REAL NOT NULL DEFAULT 0,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS media_assets_created_index ON media_assets(created_at);
CREATE TABLE IF NOT EXISTS workspace_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  settings_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS clips_job_index ON clips(job_id);
CREATE INDEX IF NOT EXISTS clips_created_index ON clips(created_at);
CREATE TABLE IF NOT EXISTS watermarks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  duration_sec REAL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outros (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  duration_sec REAL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS brief_history (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL UNIQUE,
  use_count INTEGER NOT NULL,
  last_used_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS kv_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS editor_jobs (
  job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  snapshot TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS editor_clips (
  clip_id TEXT PRIMARY KEY REFERENCES clips(id) ON DELETE CASCADE,
  settings TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS social_accounts (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  external_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  avatar_url TEXT,
  access_token_enc TEXT NOT NULL,
  refresh_token_enc TEXT,
  expires_at TEXT,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(platform, external_id)
);
CREATE TABLE IF NOT EXISTS publications (
  id TEXT PRIMARY KEY,
  clip_id TEXT NOT NULL,
  social_account_id TEXT,
  account_name TEXT,
  account_external_id TEXT,
  platform TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'direct',
  title TEXT NOT NULL DEFAULT '',
  caption TEXT NOT NULL DEFAULT '',
  privacy TEXT NOT NULL DEFAULT '',
  options_json TEXT,
  made_for_kids INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued',
  progress INTEGER NOT NULL DEFAULT 0,
  external_id TEXT,
  external_url TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  checks INTEGER NOT NULL DEFAULT 0,
  published_at TEXT,
  scheduled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS publications_clip_index ON publications(clip_id);
CREATE INDEX IF NOT EXISTS publications_status_index ON publications(status);
