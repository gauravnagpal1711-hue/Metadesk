-- Stage-wise follow-ups + message templates (PostgreSQL). Safe to run on every boot.
--
-- Funnel stages come from the existing per-tenant `stages` table, linked to leads
-- through leads.stage_id / leads.stage_changed_at. Every row here belongs to one
-- user (= one business). campaign_name = '' means "all campaigns"; it matches
-- leads.campaign_name, the one campaign tag every lead source shares.

CREATE TABLE IF NOT EXISTS message_templates (
id SERIAL PRIMARY KEY,
user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
template_name TEXT NOT NULL,
campaign_name TEXT NOT NULL DEFAULT '',
stage_id INTEGER NOT NULL REFERENCES stages(id) ON DELETE CASCADE,
-- Appointment stages need two different messages; every other stage uses 'followup'.
purpose TEXT NOT NULL DEFAULT 'followup'
  CHECK (purpose IN ('followup', 'appointment_reminder', 'appointment_noshow')),
message_body TEXT NOT NULL,
language TEXT NOT NULL DEFAULT 'hinglish' CHECK (language IN ('hindi', 'english', 'hinglish')),
is_active BOOLEAN NOT NULL DEFAULT true,
deleted_at TIMESTAMPTZ, -- set by DELETE; is_active is just the on/off switch
created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS message_templates_user_idx ON message_templates(user_id, stage_id);

CREATE TABLE IF NOT EXISTS stage_followup_settings (
id SERIAL PRIMARY KEY,
user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
stage_id INTEGER NOT NULL REFERENCES stages(id) ON DELETE CASCADE,
campaign_name TEXT NOT NULL DEFAULT '',
follow_up_after_days INTEGER NOT NULL DEFAULT 1 CHECK (follow_up_after_days BETWEEN 1 AND 365),
appointment_reminder_days_before INTEGER NOT NULL DEFAULT 1 CHECK (appointment_reminder_days_before BETWEEN 0 AND 365),
appointment_noshow_days_after INTEGER NOT NULL DEFAULT 1 CHECK (appointment_noshow_days_after BETWEEN 1 AND 365),
is_active BOOLEAN NOT NULL DEFAULT true,
updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
UNIQUE (stage_id, campaign_name)
);
CREATE INDEX IF NOT EXISTS stage_followup_settings_user_idx ON stage_followup_settings(user_id);
-- Follow-up stages only: draft on each lead's own follow-up date instead of
-- follow_up_after_days after it entered the stage.
ALTER TABLE stage_followup_settings ADD COLUMN IF NOT EXISTS use_followup_date BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS followup_analysis_cache (
id SERIAL PRIMARY KEY,
user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
campaign_name TEXT NOT NULL DEFAULT '',
analyzed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
style_summary TEXT,
language_mix TEXT,
tone TEXT,
stage_phrases JSONB,
UNIQUE (user_id, campaign_name)
);

CREATE TABLE IF NOT EXISTS follow_up_drafts (
id SERIAL PRIMARY KEY,
user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
campaign_name TEXT NOT NULL DEFAULT '',
stage_id INTEGER NOT NULL REFERENCES stages(id) ON DELETE CASCADE,
template_id INTEGER REFERENCES message_templates(id) ON DELETE SET NULL,
kind TEXT NOT NULL DEFAULT 'followup'
  CHECK (kind IN ('followup', 'appointment_reminder', 'appointment_noshow')),
draft_message TEXT NOT NULL,
sequence_number INTEGER NOT NULL DEFAULT 1,
scheduled_for DATE NOT NULL,
status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'reviewed', 'sent', 'skipped')),
operator_notes TEXT,
sent_at TIMESTAMPTZ,
created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
-- One draft per lead, stage, kind and day, however often the generator runs.
UNIQUE (lead_id, stage_id, kind, scheduled_for)
);
CREATE INDEX IF NOT EXISTS follow_up_drafts_queue_idx ON follow_up_drafts(user_id, status, scheduled_for);
