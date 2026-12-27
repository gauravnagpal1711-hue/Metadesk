/**
 * "Messages & Follow-ups": stage templates, follow-up timing and the draft queue.
 * Mounted at /api/messages. Every query is scoped to req.user.id. Nothing here
 * sends a WhatsApp message — the operator copies drafts and sends them.
 */
import express from 'express';
import { q, pool } from '../db.js';
import { analyzeCampaignChats, aiConfigured, APPOINTMENT_KINDS } from '../services/followUpAIService.js';
import { sendLeadText } from '../services/appointmentMessages.js';
import {
  ensureDefaultSettings, runForUser, followUpsEnabled, setFollowUpsEnabled, regenerateDraft
} from '../services/followUpScheduler.js';

export const messagesRouter = express.Router();

const LANGUAGES = ['hindi', 'english', 'hinglish'];
const STATUSES = ['pending', 'reviewed', 'sent', 'skipped'];

const bad = (message, status = 400) => Object.assign(new Error(message), { status });

/** Wraps a handler: errors that carry a status become that response, the rest go to the app's handler. */
const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    next(e);
  }
};

/** A positive 32-bit id, or null. */
const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : null;
};

const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v)) && !Number.isNaN(Date.parse(v)) &&
  new Date(v).toISOString().startsWith(v);

const text = (v, max) => String(v ?? '').trim().slice(0, max);

async function ownedStage(userId, stageId) {
  const id = toId(stageId);
  const { rows } = id
    ? await q('SELECT * FROM stages WHERE id = $1 AND user_id = $2', [id, userId])
    : { rows: [] };
  if (!rows.length) throw bad('Choose a stage.');
  return rows[0];
}

/** An appointment stage has two kinds of template; every other stage has one. */
function purposeFor(stage, requested) {
  if (!stage.requires_appointment_date) return 'followup';
  return APPOINTMENT_KINDS.includes(requested) ? requested : 'appointment_reminder';
}

async function campaignNames(userId) {
  const { rows } = await q(
    `SELECT name FROM (
       SELECT campaign_name AS name FROM leads WHERE user_id = $1
       UNION SELECT name FROM campaigns WHERE user_id = $1
     ) t WHERE name IS NOT NULL AND btrim(name) <> '' ORDER BY name`,
    [userId]
  );
  return rows.map((r) => r.name);
}

async function settingsRows(userId) {
  const { rows } = await q(
    `SELECT f.id, f.stage_id, f.campaign_name, f.follow_up_after_days, f.appointment_reminder_days_before,
            f.appointment_noshow_days_after, f.use_followup_date, f.is_active, f.updated_at, s.name AS stage_name,
            s.color AS color_code, s.requires_appointment_date, s.requires_followup_date
     FROM stage_followup_settings f JOIN stages s ON s.id = f.stage_id
     WHERE f.user_id = $1 AND NOT s.is_lost ORDER BY s.position, f.campaign_name`,
    [userId]
  );
  return rows;
}

/* ---------- page bootstrap ---------- */

messagesRouter.get('/', handle(async (req, res) => {
  const uid = req.user.id;
  await ensureDefaultSettings(uid);
  const [campaigns, stages, settings, templates, pending] = await Promise.all([
    campaignNames(uid),
    q('SELECT * FROM stages WHERE user_id = $1 ORDER BY position', [uid]),
    settingsRows(uid),
    q('SELECT count(*)::int AS n FROM message_templates WHERE user_id = $1 AND is_active AND deleted_at IS NULL', [uid]),
    q(`SELECT count(*)::int AS n FROM follow_up_drafts WHERE user_id = $1 AND status = 'pending'`, [uid])
  ]);
  res.json({
    enabled: await followUpsEnabled(uid),
    campaigns,
    stages: stages.rows,
    settings,
    templateCount: templates.rows[0].n,
    pendingCount: pending.rows[0].n,
    aiConfigured: aiConfigured()
  });
}));

/* ---------- start / stop ---------- */

messagesRouter.post('/status', handle(async (req, res) => {
  const { enabled } = req.body || {};
  if (typeof enabled !== 'boolean') throw bad('Send enabled: true or false.');
  await setFollowUpsEnabled(req.user.id, enabled);
  res.json({ success: true, enabled });
}));

/* ---------- templates ---------- */

messagesRouter.get('/templates', handle(async (req, res) => {
  const params = [req.user.id];
  const clauses = ['t.user_id = $1', 't.deleted_at IS NULL'];
  if (req.query.campaign_name) {
    params.push(String(req.query.campaign_name));
    clauses.push(`t.campaign_name = $${params.length}`);
  }
  if (req.query.stage_id) {
    params.push(toId(req.query.stage_id) || 0);
    clauses.push(`t.stage_id = $${params.length}`);
  }
  const { rows } = await q(
    `SELECT t.*, s.name AS stage_name, s.color AS color_code
     FROM message_templates t JOIN stages s ON s.id = t.stage_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY s.position, t.campaign_name, t.id`,
    params
  );
  res.json(rows);
}));

function templateFields(body, current = {}) {
  const pick = (k) => (body[k] === undefined ? current[k] : body[k]);
  const fields = {
    template_name: text(pick('template_name'), 200),
    campaign_name: text(pick('campaign_name'), 500),
    message_body: text(pick('message_body'), 4000),
    language: pick('language') || 'hinglish',
    is_active: pick('is_active') === undefined ? true : !!pick('is_active')
  };
  if (!fields.template_name) throw bad('Name the template.');
  if (!fields.message_body) throw bad('Type the message.');
  if (!LANGUAGES.includes(fields.language)) throw bad('Language must be Hindi, English or Hinglish.');
  return fields;
}

messagesRouter.post('/templates', handle(async (req, res) => {
  const body = req.body || {};
  const stage = await ownedStage(req.user.id, body.stage_id);
  const f = templateFields(body);
  const { rows } = await q(
    `INSERT INTO message_templates (user_id, template_name, campaign_name, stage_id, purpose, message_body, language, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [req.user.id, f.template_name, f.campaign_name, stage.id, purposeFor(stage, body.purpose), f.message_body, f.language, f.is_active]
  );
  res.json({ success: true, id: rows[0].id });
}));

messagesRouter.put('/templates/:id', handle(async (req, res) => {
  const body = req.body || {};
  const { rows } = await q(
    'SELECT * FROM message_templates WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL',
    [toId(req.params.id), req.user.id]
  );
  const current = rows[0];
  if (!current) throw bad('Template not found.', 404);
  const f = templateFields(body, current);
  let { stage_id: stageId, purpose } = current;
  if (body.stage_id !== undefined || body.purpose !== undefined) {
    const stage = await ownedStage(req.user.id, body.stage_id ?? current.stage_id);
    stageId = stage.id;
    purpose = purposeFor(stage, body.purpose ?? current.purpose);
  }
  await q(
    `UPDATE message_templates SET template_name=$3, campaign_name=$4, stage_id=$5, purpose=$6,
       message_body=$7, language=$8, is_active=$9, updated_at=now()
     WHERE id=$1 AND user_id=$2`,
    [current.id, req.user.id, f.template_name, f.campaign_name, stageId, purpose, f.message_body, f.language, f.is_active]
  );
  res.json({ success: true });
}));

messagesRouter.delete('/templates/:id', handle(async (req, res) => {
  const { rowCount } = await q(
    `UPDATE message_templates SET is_active = false, deleted_at = now(), updated_at = now()
     WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
    [toId(req.params.id), req.user.id]
  );
  if (!rowCount) throw bad('Template not found.', 404);
  res.json({ success: true });
}));

/* ---------- follow-up settings ---------- */

messagesRouter.get('/followup-settings', handle(async (req, res) => {
  await ensureDefaultSettings(req.user.id);
  res.json(await settingsRows(req.user.id));
}));

const DAY_FIELDS = [
  ['follow_up_after_days', 1, 'Follow-up days'],
  ['appointment_reminder_days_before', 0, 'Reminder days'],
  ['appointment_noshow_days_after', 1, 'No-show days']
];

messagesRouter.post('/followup-settings', handle(async (req, res) => {
  const items = req.body;
  if (!Array.isArray(items) || items.length > 500) throw bad('Send a list of settings.');
  const uid = req.user.id;

  // Validate everything before writing anything.
  const clean = [];
  for (const item of items) {
    const stage = await ownedStage(uid, item?.stage_id);
    if (stage.is_lost) throw bad(`"${stage.name}" is a lost stage and has no follow-up.`);
    const row = {
      stage_id: stage.id,
      campaign_name: text(item.campaign_name, 500),
      is_active: item.is_active === undefined ? null : !!item.is_active,
      use_followup_date: item.use_followup_date === undefined ? null : !!item.use_followup_date
    };
    if (row.use_followup_date && !stage.requires_followup_date) {
      throw bad(`"${stage.name}" does not ask for a follow-up date, so it can only use days.`);
    }
    for (const [key, min, label] of DAY_FIELDS) {
      if (item[key] === undefined) { row[key] = null; continue; }
      const n = Number(item[key]);
      if (item[key] === '' || !Number.isInteger(n) || n < min || n > 365) {
        throw bad(`${label} for "${stage.name}" must be a whole number from ${min} to 365.`);
      }
      row[key] = n;
    }
    clean.push(row);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const r of clean) {
      // Fields left out keep their saved value (or the default on a new row).
      await client.query(
        `INSERT INTO stage_followup_settings AS f (user_id, stage_id, campaign_name, follow_up_after_days,
           appointment_reminder_days_before, appointment_noshow_days_after, is_active, use_followup_date)
         VALUES ($1,$2,$3,COALESCE($4::int,1),COALESCE($5::int,1),COALESCE($6::int,1),COALESCE($7::boolean,true),
           COALESCE($8::boolean,false))
         ON CONFLICT (stage_id, campaign_name) DO UPDATE SET
           follow_up_after_days = COALESCE($4::int, f.follow_up_after_days),
           appointment_reminder_days_before = COALESCE($5::int, f.appointment_reminder_days_before),
           appointment_noshow_days_after = COALESCE($6::int, f.appointment_noshow_days_after),
           is_active = COALESCE($7::boolean, f.is_active),
           use_followup_date = COALESCE($8::boolean, f.use_followup_date),
           updated_at = now()`,
        [uid, r.stage_id, r.campaign_name, r.follow_up_after_days, r.appointment_reminder_days_before,
          r.appointment_noshow_days_after, r.is_active, r.use_followup_date]
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  res.json({ success: true });
}));

/** Removes a campaign's own setting so it follows "All campaigns" again. */
messagesRouter.delete('/followup-settings/:id', handle(async (req, res) => {
  const { rowCount } = await q(
    `DELETE FROM stage_followup_settings WHERE id = $1 AND user_id = $2 AND campaign_name <> ''`,
    [toId(req.params.id), req.user.id]
  );
  if (!rowCount) throw bad('Campaign setting not found.', 404);
  res.json({ success: true });
}));

/* ---------- chat style analysis ---------- */

// Without a campaign, analyses all chats.
messagesRouter.get(['/analyze', '/analyze/:campaign'], handle(async (req, res) => {
  res.json({ success: true, analysis: await analyzeCampaignChats(req.user.id, req.params.campaign || '') });
}));

/* ---------- drafts ---------- */

messagesRouter.get('/drafts/counts', handle(async (req, res) => {
  const uid = req.user.id;
  const [byStage, sentToday] = await Promise.all([
    q(`SELECT s.id AS stage_id, s.name AS stage_name, s.color AS color_code,
         (count(d.id) FILTER (WHERE d.status = 'pending'))::int AS pending,
         (count(d.id) FILTER (WHERE d.status = 'reviewed'))::int AS reviewed,
         (count(d.id) FILTER (WHERE d.status = 'sent'))::int AS sent,
         (count(d.id) FILTER (WHERE d.status = 'skipped'))::int AS skipped
       FROM stages s LEFT JOIN follow_up_drafts d ON d.stage_id = s.id AND d.user_id = s.user_id
       WHERE s.user_id = $1 AND NOT s.is_lost
       GROUP BY s.id ORDER BY s.position`, [uid]),
    // "Today" is the India calendar day, matching the 09:00 IST run.
    q(`SELECT count(*)::int AS n FROM follow_up_drafts
       WHERE user_id = $1 AND status = 'sent'
         AND (sent_at AT TIME ZONE 'Asia/Kolkata')::date = (now() AT TIME ZONE 'Asia/Kolkata')::date`, [uid])
  ]);
  res.json({
    by_stage: byStage.rows,
    pending_total: byStage.rows.reduce((n, r) => n + r.pending, 0),
    sent_today: sentToday.rows[0].n
  });
}));

messagesRouter.get('/drafts', handle(async (req, res) => {
  const { stage_id, campaign_name, status, date_from, date_to, search } = req.query;
  const params = [req.user.id];
  const add = (v) => { params.push(v); return `$${params.length}`; };
  const clauses = ['d.user_id = $1'];
  if (stage_id) clauses.push(`d.stage_id = ${add(toId(stage_id) || 0)}`);
  if (campaign_name) clauses.push(`d.campaign_name = ${add(String(campaign_name))}`);
  if (status === 'all') {
    // Explicitly everything, sent included.
  } else if (status) {
    if (!STATUSES.includes(status)) throw bad('Unknown status.');
    clauses.push(`d.status = ${add(status)}`);
  } else {
    // The default queue is the work still to do: a sent draft leaves it (find it under Status → Sent).
    clauses.push(`d.status <> 'sent'`);
    // A skipped draft leaves it at the next 09:00 IST (find it under Status → Skipped). It is only
    // hidden, not deleted: the generator reads it to know the lead was already handled.
    clauses.push(`(d.status <> 'skipped' OR d.updated_at >=
      (date_trunc('day', (now() AT TIME ZONE 'Asia/Kolkata') - interval '9 hours') + interval '9 hours')
        AT TIME ZONE 'Asia/Kolkata')`);
  }
  for (const [value, op] of [[date_from, '>='], [date_to, '<=']]) {
    if (!value) continue;
    if (!isDate(value)) throw bad('Dates must look like 2026-01-31.');
    clauses.push(`d.scheduled_for ${op} ${add(value)}::date`);
  }
  if (search && String(search).trim()) {
    const like = add(`%${String(search).trim().replace(/[\\%_]/g, '\\$&')}%`);
    clauses.push(`(l.full_name ILIKE ${like} OR l.phone ILIKE ${like})`);
  }

  const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit)) || 20));
  const where = clauses.join(' AND ');
  const from = 'FROM follow_up_drafts d JOIN leads l ON l.id = d.lead_id AND l.user_id = d.user_id';
  const { rows: count } = await q(`SELECT count(*)::int AS total ${from} WHERE ${where}`, params);
  const total = count[0].total;
  const pages = Math.max(1, Math.ceil(total / limit));
  // Clamp, so skipping the last row of the last page doesn't strand the queue on an empty page.
  const page = Math.min(pages, Math.max(1, Math.floor(Number(req.query.page)) || 1));

  const { rows } = await q(
    `SELECT d.id, d.lead_id, d.campaign_name, d.stage_id, d.template_id, d.kind, d.draft_message, d.sequence_number,
       to_char(d.scheduled_for, 'YYYY-MM-DD') AS scheduled_for, d.status, d.operator_notes, d.created_at, d.updated_at,
       l.full_name AS lead_name, l.phone AS lead_phone,
       s.name AS stage_name, s.color AS color_code,
       CASE WHEN l.stage_id IS DISTINCT FROM d.stage_id THEN COALESCE(ls.name, 'no stage') END AS moved_to,
       (SELECT COALESCE(NULLIF(btrim(m.body), ''), '[attachment]') FROM messages m
          WHERE m.lead_id = d.lead_id AND m.user_id = d.user_id AND m.direction = 'in' AND m.deleted_at IS NULL
          ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_message
     ${from}
     JOIN stages s ON s.id = d.stage_id
     LEFT JOIN stages ls ON ls.id = l.stage_id
     WHERE ${where}
     ORDER BY d.scheduled_for DESC, s.position, d.id DESC
     LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
    params
  );
  res.json({ drafts: rows, total, page, pages });
}));

messagesRouter.post('/drafts/generate-now', handle(async (req, res) => {
  const stage = await ownedStage(req.user.id, req.body?.stage_id);
  if (stage.is_lost) throw bad(`"${stage.name}" is a lost stage and has no follow-up.`);
  if (!(await followUpsEnabled(req.user.id))) throw bad('Follow-ups are stopped. Press Start first.', 409);
  const result = await runForUser(req.user.id, {
    stageId: stage.id,
    campaignName: text(req.body?.campaign_name, 500)
  });
  res.json({
    success: true,
    drafts_created: result.created,
    failed: result.failed,
    skipped: result.skipped,
    errors: result.errors
  });
}));

// Works while follow-ups are stopped: it is one explicit click, not an automatic run.
messagesRouter.post('/drafts/:id/regenerate', handle(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw bad('Draft not found.', 404);
  res.json({ success: true, ...(await regenerateDraft(req.user.id, id)) });
}));

const sending = new Set(); // draft ids being sent right now, so a double click cannot send twice

/**
 * Sends a reviewed draft to the lead on WhatsApp (the connected Cloud API or
 * paired WhatsApp Web, exactly as the Leads chat does), then marks it sent. It
 * sends the text in the request body when given, so the operator's last edits go
 * out and are the ones recorded. Only one click sends; nothing here is automatic.
 */
messagesRouter.post('/drafts/:id/send', handle(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) throw bad('Draft not found.', 404);
  const uid = req.user.id;
  const { rows } = await q(
    `SELECT d.id, d.lead_id, d.status, d.draft_message, l.id AS lid, l.phone
     FROM follow_up_drafts d LEFT JOIN leads l ON l.id = d.lead_id AND l.user_id = d.user_id
     WHERE d.id = $1 AND d.user_id = $2`,
    [id, uid]
  );
  const draft = rows[0];
  if (!draft) throw bad('Draft not found.', 404);
  if (!['pending', 'reviewed'].includes(draft.status)) throw bad(`This draft is already marked ${draft.status}.`, 409);
  if (!draft.lid || !draft.phone) throw bad('This lead has no phone number to send to.');
  const message = req.body?.message === undefined ? draft.draft_message : text(req.body.message, 4000);
  if (!message) throw bad('The message cannot be empty.');
  if (sending.has(id)) throw bad('This draft is already being sent.', 409);

  sending.add(id);
  try {
    let via;
    try {
      via = await sendLeadText(uid, { id: draft.lid, phone: draft.phone }, message);
    } catch (e) {
      throw bad(`Could not send on WhatsApp. ${e.message}`, 502);
    }
    let warning;
    try {
      await q(
        `UPDATE follow_up_drafts SET status = 'sent', sent_at = now(), draft_message = $3, updated_at = now()
         WHERE id = $1 AND user_id = $2`,
        [id, uid, message]
      );
    } catch (e) {
      // The message is already out; never answer with an error that invites a second send.
      console.error(`Draft ${id} was sent but could not be marked sent:`, e.message);
      warning = 'It was sent, but the draft could not be marked as sent.';
    }
    res.json({ success: true, sent_via: via, status: 'sent', draft_message: message, ...(warning ? { warning } : {}) });
  } finally {
    sending.delete(id);
  }
}));

messagesRouter.patch('/drafts/:id', handle(async (req, res) => {
  const { draft_message, status, operator_notes } = req.body || {};
  const params = [toId(req.params.id), req.user.id];
  const sets = [];
  const add = (v) => { params.push(v); return `$${params.length}`; };

  if (draft_message !== undefined) {
    const message = text(draft_message, 4000);
    if (!message) throw bad('The draft message cannot be empty.');
    sets.push(`draft_message = ${add(message)}`);
  }
  if (status !== undefined) {
    if (!STATUSES.includes(status)) throw bad('Unknown status.');
    sets.push(`status = ${add(status)}`);
    sets.push(status === 'sent' ? 'sent_at = COALESCE(sent_at, now())' : 'sent_at = NULL');
  }
  if (operator_notes !== undefined) sets.push(`operator_notes = ${add(text(operator_notes, 4000) || null)}`);
  if (!sets.length) throw bad('Nothing to update.');

  const { rowCount } = await q(
    `UPDATE follow_up_drafts SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 AND user_id = $2`,
    params
  );
  if (!rowCount) throw bad('Draft not found.', 404);
  res.json({ success: true });
}));
