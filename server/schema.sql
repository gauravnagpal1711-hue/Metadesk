-- Meta Ads Manager schema. Safe to run on every boot.

-- Tenants. One user = one business = one isolated workspace. Domain tables get a
-- user_id column in a later migration; for now this just backs login/signup.
CREATE TABLE IF NOT EXISTS users (
id SERIAL PRIMARY KEY,
username TEXT UNIQUE NOT NULL,
password_hash TEXT NOT NULL,
business_name TEXT,
created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
last_login_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS creatives (
id SERIAL PRIMARY KEY,
kind TEXT NOT NULL DEFAULT 'image', -- image | video
prompt TEXT NOT NULL,
headline TEXT,
primary_text TEXT,
cta TEXT,
provider TEXT,
image_data TEXT, -- base64 data URL
video_url TEXT,
status TEXT NOT NULL DEFAULT 'draft', -- review | draft | approved | used
label TEXT,
cta_type TEXT,             -- Meta CTA enum, e.g. WHATSAPP_MESSAGE | SIGN_UP | LEARN_MORE
destination_type TEXT,     -- whatsapp | lead_form | website
destination_value TEXT,    -- WhatsApp phone (digits) | lead-form id | URL
link_url TEXT,             -- display/click URL for a website destination
created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE creatives ADD COLUMN IF NOT EXISTS label TEXT;
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS cta_type TEXT;
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS destination_type TEXT;
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS destination_value TEXT;
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS link_url TEXT;
-- Campaign details entered up front in "Set up for campaign" / Create campaign,
-- kept with the artwork so they pre-fill next time. { name, daily_budget, audience, start_at, end_at }
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS campaign_defaults JSONB;
-- Veo (Gemini/Vertex) video generation is a long-running job: video_status
-- tracks it (pending | ready | failed) while video_operation_name holds the
-- job to poll; video_url gets a base64 data URL once ready (same shape as
-- image_data, kept under its existing column name for compatibility).
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS video_status TEXT;
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS video_operation_name TEXT;
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS video_error TEXT;
-- An uploaded video is a file on the app volume (services/creativeVideos.js):
-- video_file is its name and video_url is /api/creatives/<id>/video.
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS video_file TEXT;
-- A freshly generated image/video lands as status='review': it shows in the
-- gallery as an unsaved draft until the user Saves it (→ 'draft'), Discards it
-- (deleted), or ignores it — in which case it's auto-deleted once
-- review_expires_at (generation time + 30 days) passes. Uploads skip 'review'.
ALTER TABLE creatives ADD COLUMN IF NOT EXISTS review_expires_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS creatives_review_idx ON creatives(review_expires_at) WHERE status = 'review';

CREATE TABLE IF NOT EXISTS campaigns (
id TEXT PRIMARY KEY, -- Meta campaign id
name TEXT NOT NULL,
objective TEXT,
status TEXT,
effective_status TEXT,
daily_budget NUMERIC,
lifetime_budget NUMERIC,
spend NUMERIC DEFAULT 0,
impressions BIGINT DEFAULT 0,
clicks BIGINT DEFAULT 0,
leads_count INTEGER DEFAULT 0,
ctr NUMERIC DEFAULT 0,
cpl NUMERIC DEFAULT 0,
raw JSONB,
synced_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS stages (
id SERIAL PRIMARY KEY,
name TEXT NOT NULL,
position INTEGER NOT NULL,
color TEXT NOT NULL DEFAULT '#5B6478',
is_won BOOLEAN NOT NULL DEFAULT false,
is_lost BOOLEAN NOT NULL DEFAULT false,
requires_appointment_date BOOLEAN NOT NULL DEFAULT false,
requires_followup_date BOOLEAN NOT NULL DEFAULT false
);

ALTER TABLE stages ADD COLUMN IF NOT EXISTS requires_appointment_date BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE stages ADD COLUMN IF NOT EXISTS requires_followup_date BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS leads (
id SERIAL PRIMARY KEY,
meta_lead_id TEXT UNIQUE,
form_id TEXT,
campaign_id TEXT REFERENCES campaigns(id) ON DELETE SET NULL,
campaign_name TEXT,
full_name TEXT,
phone TEXT,
email TEXT,
city TEXT,
source TEXT NOT NULL DEFAULT 'meta', -- meta | whatsapp | manual
wants_whatsapp BOOLEAN NOT NULL DEFAULT false,
is_meta_verified BOOLEAN NOT NULL DEFAULT false,
stage_id INTEGER REFERENCES stages(id) ON DELETE SET NULL,
board_order INTEGER NOT NULL DEFAULT 0,
value NUMERIC DEFAULT 0,
fields JSONB,
custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
appointment_date TIMESTAMPTZ,
followup_date TIMESTAMPTZ,
created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE leads ADD COLUMN IF NOT EXISTS custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS appointment_date TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS followup_date TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_contacted_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS lost_reason TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE leads ADD COLUMN IF NOT EXISTS stage_changed_at TIMESTAMPTZ NOT NULL DEFAULT now();
-- Click-to-WhatsApp ad this lead came from: { title, body, source_url, source_id, thumbnail }
ALTER TABLE leads ADD COLUMN IF NOT EXISTS ad_referral JSONB;
-- Last time the user opened this lead's WhatsApp chat in the app. Inbound
-- messages newer than this count as unread (see LEAD_ENRICH.unread_count).
ALTER TABLE leads ADD COLUMN IF NOT EXISTS wa_last_read_at TIMESTAMPTZ;
-- Automatic appointment WhatsApp messages: which appointment_date each
-- message was last sent for (so a reschedule re-sends, a re-save doesn't).
ALTER TABLE leads ADD COLUMN IF NOT EXISTS appt_confirm_sent_for TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS appt_confirm_sent_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS appt_reminder_sent_for TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS leads_stage_idx ON leads(stage_id);
CREATE INDEX IF NOT EXISTS leads_phone_idx ON leads(phone);
CREATE INDEX IF NOT EXISTS leads_followup_idx ON leads(followup_date);
CREATE INDEX IF NOT EXISTS leads_tags_idx ON leads USING GIN (tags);

CREATE TABLE IF NOT EXISTS messages (
id SERIAL PRIMARY KEY,
lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
direction TEXT NOT NULL, -- in | out
channel TEXT NOT NULL DEFAULT 'whatsapp',
body TEXT,
wa_message_id TEXT,
media_data TEXT, -- base64 data URL
media_mime TEXT,
created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_data TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_mime TEXT;
-- Extra WhatsApp payload: { reply_to:{body,fromMe}, ad_reply:{title,body,source_url},
-- subtype, buttons:[{text,url}] } — lets the app mirror the phone conversation.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS meta JSONB;
-- Outbound delivery state from WhatsApp Web's ack events: sent | delivered | read.
-- Inbound messages stay 'sent' (unused) — only outbound ticks are rendered.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'sent';
-- Deleted from the Conversation tab, or revoked ("delete for everyone") on WhatsApp.
-- Kept as a tombstone instead of being removed so a later history sync doesn't
-- re-import it: every read path filters deleted_at IS NULL, while the
-- alreadyStored() de-dupe check deliberately still sees the row.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
-- Starring is an Ads Desk-only bookmark — WhatsApp itself has no API to read or
-- write a phone's own star state, so this deliberately does not mirror the phone.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS starred BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS messages_lead_idx ON messages(lead_id, created_at);

CREATE TABLE IF NOT EXISTS remarks (
id SERIAL PRIMARY KEY,
lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
body TEXT NOT NULL,
author TEXT DEFAULT 'me',
created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS activity (
id SERIAL PRIMARY KEY,
lead_id INTEGER REFERENCES leads(id) ON DELETE CASCADE,
kind TEXT NOT NULL,
detail TEXT,
author TEXT DEFAULT 'me',
created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE activity ADD COLUMN IF NOT EXISTS author TEXT DEFAULT 'me';

CREATE TABLE IF NOT EXISTS settings (
key TEXT PRIMARY KEY,
value JSONB NOT NULL,
updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- settings is per-tenant: db.js backfills user_id and swaps the primary key to
-- (user_id, key) once the first user exists.

CREATE TABLE IF NOT EXISTS pending_messages (
id SERIAL PRIMARY KEY,
phone TEXT NOT NULL,
body TEXT NOT NULL,
channel TEXT NOT NULL DEFAULT 'whatsapp',
created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE pending_messages ADD COLUMN IF NOT EXISTS direction TEXT NOT NULL DEFAULT 'in';
ALTER TABLE pending_messages ADD COLUMN IF NOT EXISTS wa_message_id TEXT;
ALTER TABLE pending_messages ADD COLUMN IF NOT EXISTS media_data TEXT;
ALTER TABLE pending_messages ADD COLUMN IF NOT EXISTS media_mime TEXT;
ALTER TABLE pending_messages ADD COLUMN IF NOT EXISTS meta JSONB;
ALTER TABLE pending_messages ALTER COLUMN body DROP NOT NULL; -- media/system messages have no text

CREATE INDEX IF NOT EXISTS pending_messages_phone_idx ON pending_messages(phone);

CREATE TABLE IF NOT EXISTS tasks (
id SERIAL PRIMARY KEY,
lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
kind TEXT NOT NULL DEFAULT 'todo', -- todo | call | meeting | whatsapp | email
title TEXT NOT NULL,
due_at TIMESTAMPTZ,
done BOOLEAN NOT NULL DEFAULT false,
done_at TIMESTAMPTZ,
created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tasks_due_idx ON tasks(done, due_at);
CREATE INDEX IF NOT EXISTS tasks_lead_idx ON tasks(lead_id);

CREATE TABLE IF NOT EXISTS saved_views (
id SERIAL PRIMARY KEY,
name TEXT NOT NULL,
filters JSONB NOT NULL DEFAULT '{}'::jsonb,
layout TEXT NOT NULL DEFAULT 'board', -- board | table
position INTEGER NOT NULL DEFAULT 0,
created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Requested changes to a live campaign. name/budget/status apply instantly via
-- PATCH /api/campaigns/:id; audience/schedule/creative changes are queued here
-- for Claude Code's MCP connector to apply.
CREATE TABLE IF NOT EXISTS campaign_edits (
id SERIAL PRIMARY KEY,
meta_campaign_id TEXT NOT NULL,
campaign_name TEXT,
changes JSONB NOT NULL DEFAULT '{}'::jsonb,
status TEXT NOT NULL DEFAULT 'ready', -- ready | applied | archived
notes TEXT,
created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
applied_at TIMESTAMPTZ
);

-- Campaign briefs: the app assembles these; Claude Code creates the real Meta
-- campaign from a brief (via MCP) and writes the meta_* ids back here.
CREATE TABLE IF NOT EXISTS campaign_briefs (
id SERIAL PRIMARY KEY,
name TEXT NOT NULL,
objective TEXT NOT NULL DEFAULT 'OUTCOME_LEADS',
creative_id INTEGER REFERENCES creatives(id) ON DELETE SET NULL,
daily_budget NUMERIC,
audience JSONB NOT NULL DEFAULT '{}'::jsonb, -- { cities:[], radius_km, age_min, age_max, genders:[] }
start_at TIMESTAMPTZ,
end_at TIMESTAMPTZ,
status TEXT NOT NULL DEFAULT 'draft', -- draft | ready | queued | info_needed | created | live | archived
-- notes doubles as the message channel: when status = 'info_needed', Claude's
-- MCP connector writes the question it needs answered here.
meta_campaign_id TEXT,
meta_adset_id TEXT,
meta_creative_id TEXT,
meta_ad_id TEXT,
meta_image_hash TEXT,
notes TEXT,
created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ─────────────────────────────────────────────────────────────────────────────
-- Multi-tenant. Every workspace row belongs to a user (= one business). Columns
-- are added nullable here; db.js backfills them to the first user, then the app
-- filters every read and stamps every write with req.user.id.
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE creatives        ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE campaigns        ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE stages           ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE leads            ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE messages         ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE remarks          ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE activity         ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE tasks            ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE saved_views      ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE pending_messages ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE campaign_edits   ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE campaign_briefs  ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE settings         ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS creatives_user_idx        ON creatives(user_id);
CREATE INDEX IF NOT EXISTS campaigns_user_idx        ON campaigns(user_id);
CREATE INDEX IF NOT EXISTS stages_user_idx           ON stages(user_id);
CREATE INDEX IF NOT EXISTS leads_user_idx            ON leads(user_id);
CREATE INDEX IF NOT EXISTS messages_user_idx         ON messages(user_id);
CREATE INDEX IF NOT EXISTS tasks_user_idx            ON tasks(user_id);
CREATE INDEX IF NOT EXISTS saved_views_user_idx      ON saved_views(user_id);
CREATE INDEX IF NOT EXISTS campaign_briefs_user_idx  ON campaign_briefs(user_id);
CREATE INDEX IF NOT EXISTS campaign_edits_user_idx   ON campaign_edits(user_id);
CREATE INDEX IF NOT EXISTS pending_messages_user_idx ON pending_messages(user_id);

-- Per-tenant Meta connection (replaces the single global 'meta_connection'
-- setting). One row per user.
CREATE TABLE IF NOT EXISTS meta_connections (
user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
access_token TEXT,
fb_user_id TEXT,
fb_name TEXT,
ad_account_id TEXT,
page_id TEXT,
page_token TEXT,
expires_at TIMESTAMPTZ,
connected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Per-tenant WhatsApp. Cloud API creds live here; the Baileys (WhatsApp Web)
-- session files live on disk at <WA_SESSION_DIR>/<user_id>/ and this row just
-- tracks whether that user has a paired session to auto-start on boot.
CREATE TABLE IF NOT EXISTS wa_connections (
user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
cloud_phone_number_id TEXT,
cloud_token TEXT,
cloud_verify_token TEXT,
web_paired BOOLEAN NOT NULL DEFAULT false,
web_phone TEXT,
updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wa_connections_phone_number_id_idx ON wa_connections(cloud_phone_number_id);

-- Chat speed: every incoming/outgoing message is de-duplicated and ticked by its
-- WhatsApp id, and every lead drawer / board card looks these up by lead.
CREATE INDEX IF NOT EXISTS messages_wa_id_idx ON messages(user_id, wa_message_id);
CREATE INDEX IF NOT EXISTS remarks_lead_idx ON remarks(lead_id);
CREATE INDEX IF NOT EXISTS activity_lead_idx ON activity(lead_id, created_at);
