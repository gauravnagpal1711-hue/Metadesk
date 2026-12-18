-- Existing Customers (PostgreSQL). Safe to run on every boot.
--
-- A separate module from the lead funnel: nothing here touches leads, follow_up_drafts or stages.
-- Customers themselves live in a Google Sheet, so they have no table; what we keep is what the app
-- adds on top: offers, opt-outs, per-customer state, the draft queue and the message log.
-- Every row belongs to one user (= one business). A customer is identified by `mobile`: the last
-- 10 digits of their number.

CREATE TABLE IF NOT EXISTS ec_offers (
id SERIAL PRIMARY KEY,
user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
title TEXT NOT NULL,
description TEXT,
price NUMERIC(10,2) CHECK (price IS NULL OR price >= 0),
-- Categories from config/existingCustomers.js, e.g. {facial,"hair spa"}.
suitable_services TEXT[] NOT NULL DEFAULT '{}',
is_active BOOLEAN NOT NULL DEFAULT true,
created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ec_offers_user_idx ON ec_offers(user_id, is_active);

-- The picture, kept like the app's other media: a base64 data URL in the database (Railway's disk
-- does not persist across deploys). One current picture per offer; older ones are replaced.
CREATE TABLE IF NOT EXISTS ec_offer_images (
id SERIAL PRIMARY KEY,
offer_id INTEGER NOT NULL REFERENCES ec_offers(id) ON DELETE CASCADE,
user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
mime TEXT NOT NULL,
data TEXT NOT NULL, -- base64 data URL
size_bytes INTEGER NOT NULL DEFAULT 0,
created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ec_offer_images_offer_idx ON ec_offer_images(offer_id, id DESC);

CREATE TABLE IF NOT EXISTS ec_opt_out (
user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
mobile TEXT NOT NULL,
opted_out_at TIMESTAMPTZ NOT NULL DEFAULT now(),
PRIMARY KEY (user_id, mobile)
);

CREATE TABLE IF NOT EXISTS ec_customer_state (
user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
mobile TEXT NOT NULL,
name TEXT,
last_visit DATE,
median_gaps JSONB NOT NULL DEFAULT '{}',   -- { "threading": 28, ... } the customer's own median gap per service
last_sent_at TIMESTAMPTZ,                  -- last feedback / recall / check-in (the 14-day limit)
last_offer_at TIMESTAMPTZ,                 -- last offer (the separate 15-day limit)
unanswered_count INTEGER NOT NULL DEFAULT 0,
paused_until DATE,
updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
PRIMARY KEY (user_id, mobile)
);

CREATE TABLE IF NOT EXISTS ec_drafts (
id SERIAL PRIMARY KEY,
user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
mobile TEXT NOT NULL,
customer_name TEXT,
kind TEXT NOT NULL CHECK (kind IN ('feedback', 'recall', 'checkin', 'offer')),
services TEXT[] NOT NULL DEFAULT '{}',
visit_date DATE,          -- the visit this message is about
due_date DATE,
draft_message TEXT NOT NULL,
offer_id INTEGER REFERENCES ec_offers(id) ON DELETE SET NULL,
style_variant TEXT,
language TEXT,
-- No message from this customer in the last 24 hours, so WhatsApp Cloud API needs an approved template.
needs_template BOOLEAN NOT NULL DEFAULT false,
status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'skipped')),
snoozed_until DATE,
-- 'feedback:9876543210:2026-12-01': one draft per customer, kind and visit, however often generation runs.
dedupe_key TEXT NOT NULL,
sent_at TIMESTAMPTZ,
created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
UNIQUE (user_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS ec_drafts_queue_idx ON ec_drafts(user_id, status, due_date);
CREATE INDEX IF NOT EXISTS ec_drafts_mobile_idx ON ec_drafts(user_id, mobile);

CREATE TABLE IF NOT EXISTS ec_message_log (
id SERIAL PRIMARY KEY,
user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
draft_id INTEGER REFERENCES ec_drafts(id) ON DELETE SET NULL,
mobile TEXT NOT NULL,
services TEXT[] NOT NULL DEFAULT '{}',
message_type TEXT NOT NULL CHECK (message_type IN ('feedback', 'recall', 'checkin', 'offer')),
visit_date DATE,
style_variant TEXT,
via TEXT,                                  -- 'Cloud API' | 'WhatsApp Web'
used_template BOOLEAN NOT NULL DEFAULT false,
sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
-- Learning loop. replied_at: the customer wrote back. outcome: did their next visit land within 2 x the cycle?
cycle_days INTEGER,
replied_at TIMESTAMPTZ,
outcome TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'success', 'no_response')),
outcome_at TIMESTAMPTZ,
next_visit_date DATE
);
CREATE INDEX IF NOT EXISTS ec_message_log_mobile_idx ON ec_message_log(user_id, mobile, sent_at DESC);
CREATE INDEX IF NOT EXISTS ec_message_log_outcome_idx ON ec_message_log(user_id, outcome);
