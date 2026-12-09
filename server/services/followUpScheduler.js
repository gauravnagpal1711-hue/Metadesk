/**
 * Daily follow-up draft generator, per tenant. Creates rows in follow_up_drafts
 * for the operator to review and send by hand — it never sends anything.
 *
 * "Today" and every day offset are calendar days in the tenant's timezone (the
 * one set on the Appointment messages tab, default Asia/Kolkata).
 */
import cron from 'node-cron';
import { q, getSetting, setSetting } from '../db.js';
import {
  generateDraftMessage, cachedAnalysis, businessDescription, loadLeadContext, loadStyleSamples
} from './followUpAIService.js';
import { loadAppointmentSettings } from './appointmentMessages.js';

// Ceiling on billable AI drafts per account per run (a bulk import can put
// thousands of leads on the same day). Template drafts don't count.
const MAX_AI_DRAFTS = Number(process.env.FOLLOWUP_MAX_AI_DRAFTS || 100);
// After this many AI failures in a row, stop calling it for the rest of the run.
const MAX_AI_FAILURES = 3;

/* ---------- the Start / Stop switch ---------- */

const ENABLED_KEY = 'followups_enabled';

/** Each account's master switch. Off until Start is pressed; no drafts are created while off. */
export async function followUpsEnabled(userId) {
  return (await getSetting(userId, ENABLED_KEY, false)) === true;
}

export async function setFollowUpsEnabled(userId, enabled) {
  await setSetting(userId, ENABLED_KEY, enabled);
}

/* ---------- settings defaults ---------- */

function defaultDays(stageName) {
  const n = String(stageName || '').toLowerCase();
  if (/new/.test(n)) return 1;
  if (/stay|connect|nurture/.test(n)) return 5;
  return 2;
}

/**
 * Gives every open stage an "all campaigns" setting row if it has none. Won
 * stages get none (off until switched on); lost stages never follow up.
 */
export async function ensureDefaultSettings(userId) {
  const { rows: stages } = await q(
    `SELECT s.* FROM stages s
     WHERE s.user_id = $1 AND NOT s.is_lost AND NOT s.is_won
       AND NOT EXISTS (SELECT 1 FROM stage_followup_settings f WHERE f.stage_id = s.id AND f.campaign_name = '')`,
    [userId]
  );
  for (const s of stages) {
    await q(
      `INSERT INTO stage_followup_settings (user_id, stage_id, campaign_name, follow_up_after_days)
       VALUES ($1,$2,'',$3) ON CONFLICT (stage_id, campaign_name) DO NOTHING`,
      [userId, s.id, s.requires_appointment_date ? 1 : defaultDays(s.name)]
    );
  }
}

/* ---------- generation ---------- */

async function todayFor(timeZone) {
  const { rows } = await q(`SELECT to_char(now() AT TIME ZONE $1, 'YYYY-MM-DD') AS today`, [timeZone]);
  return rows[0].today;
}

async function operatorNameFor(userId, appointmentSettings) {
  if (appointmentSettings.studio_name?.trim()) return appointmentSettings.studio_name.trim();
  const { rows } = await q(
    `SELECT u.business_name, m.fb_name FROM users u
     LEFT JOIN meta_connections m ON m.user_id = u.id WHERE u.id = $1`,
    [userId]
  );
  const business = rows[0]?.business_name?.trim();
  // "Ads Desk" is the placeholder the first account was seeded with, not a business.
  return (business && business !== 'Ads Desk' ? business : rows[0]?.fb_name?.trim()) || '';
}

/** The draft kinds a setting produces, each with the date column and day offset that make a lead due. */
function dueRules(setting) {
  if (setting.requires_appointment_date) {
    return [
      { kind: 'appointment_reminder', column: 'appointment_date', offset: setting.appointment_reminder_days_before },
      { kind: 'appointment_noshow', column: 'appointment_date', offset: -setting.appointment_noshow_days_after }
    ];
  }
  // Due on or after the date set on the lead. Leads with no date are never due this way.
  if (setting.use_followup_date && setting.requires_followup_date) {
    return [{ kind: 'followup', column: 'followup_date', offset: 0, mode: 'date' }];
  }
  return [{ kind: 'followup', column: 'stage_changed_at', offset: -setting.follow_up_after_days, mode: 'interval' }];
}

/**
 * SQL (using the shared params) for "this lead is due today". Appointment drafts
 * must land on their exact day. Follow-ups catch up instead: a lead that was
 * missed (follow-ups not started yet, app down, long idle) is still due.
 *  - interval: N days since the last touch, where a touch is entering the stage
 *    or a draft for it being sent or skipped (a skipped draft = "touched", so the
 *    next one comes N days later).
 *  - date: the lead's follow-up date has arrived and no draft covers it yet.
 * A lead with a pending/reviewed draft never gets a second one.
 */
function dueCondition(rule) {
  if (rule.mode === 'interval') {
    return `
      (GREATEST(
         l.stage_changed_at,
         COALESCE((SELECT max(d.updated_at) FROM follow_up_drafts d
                   WHERE d.lead_id = l.id AND d.stage_id = $2 AND d.kind = $4
                     AND d.status IN ('sent','skipped')), l.stage_changed_at)
       ) AT TIME ZONE $5)::date <= $3::date + $6::int
      AND NOT EXISTS (SELECT 1 FROM follow_up_drafts d
            WHERE d.lead_id = l.id AND d.stage_id = $2 AND d.kind = $4 AND d.status IN ('pending','reviewed'))`;
  }
  if (rule.mode === 'date') {
    return `
      (l.${rule.column} AT TIME ZONE $5)::date <= $3::date + $6::int
      AND NOT EXISTS (SELECT 1 FROM follow_up_drafts d
            WHERE d.lead_id = l.id AND d.stage_id = $2 AND d.kind = $4
              AND (d.status IN ('pending','reviewed') OR d.scheduled_for >= (l.${rule.column} AT TIME ZONE $5)::date))`;
  }
  return `
      (l.${rule.column} AT TIME ZONE $5)::date = $3::date + $6::int
      AND NOT EXISTS (SELECT 1 FROM follow_up_drafts d
            WHERE d.lead_id = l.id AND d.stage_id = $2 AND d.kind = $4 AND d.scheduled_for = $3::date)`;
}

/** Leads that are due today for one rule and don't have that draft yet. */
async function dueLeads(userId, setting, rule, { today, timeZone, onlyCampaign }) {
  const params = [userId, setting.stage_id, today, rule.kind, timeZone, rule.offset];
  let scope;
  const campaign = onlyCampaign || setting.campaign_name;
  if (campaign) {
    params.push(campaign);
    scope = `l.campaign_name = $${params.length}`;
  } else {
    // The all-campaigns setting skips campaigns that override it, on or off.
    scope = `NOT EXISTS (SELECT 1 FROM stage_followup_settings o
               WHERE o.stage_id = $2 AND o.campaign_name <> '' AND o.campaign_name = l.campaign_name)`;
  }
  // rule.column is one of the two literals in dueRules(), never user input.
  const { rows } = await q(
    `SELECT l.* FROM leads l
     WHERE l.user_id = $1 AND l.stage_id = $2 AND l.is_meta_verified = true
       AND ${dueCondition(rule)}
       AND ${scope}
       AND NOT EXISTS (SELECT 1 FROM follow_up_drafts d
             WHERE d.lead_id = l.id AND d.stage_id = $2 AND d.kind = $4 AND d.scheduled_for = $3::date)
     ORDER BY l.id`,
    params
  );
  return rows;
}

async function bestTemplate(userId, stageId, kind, campaignName) {
  const { rows } = await q(
    `SELECT * FROM message_templates
     WHERE user_id = $1 AND stage_id = $2 AND purpose = $3 AND is_active AND deleted_at IS NULL
       AND campaign_name IN ($4, '')
     ORDER BY (campaign_name = '') ASC, updated_at DESC, id DESC LIMIT 1`,
    [userId, stageId, kind, campaignName || '']
  );
  return rows[0] || null;
}

/** What drafting needs about an account, loaded once per run. */
async function draftEnv(userId, appointmentSettings) {
  return {
    timeZone: appointmentSettings.timezone || 'Asia/Kolkata',
    business: await businessDescription(userId),
    operatorName: await operatorNameFor(userId, appointmentSettings),
    styles: new Map() // campaign -> samples of how the operator writes, loaded when first needed
  };
}

/**
 * The text of one draft. With a template it is the template filled in. Without
 * one, Claude is shown this lead's own chat and notes plus messages the operator
 * really wrote, so the draft continues the conversation in their voice.
 */
async function writeDraft(userId, lead, { stageName, kind }, env, template) {
  const base = { kind, operatorName: env.operatorName, business: env.business, timeZone: env.timeZone };
  if (template) return generateDraftMessage(lead, stageName, null, template, base);
  const campaign = lead.campaign_name || '';
  if (!env.styles.has(campaign)) env.styles.set(campaign, await loadStyleSamples(userId, campaign));
  const [chat, analysis] = await Promise.all([loadLeadContext(userId, lead.id), cachedAnalysis(userId, campaign)]);
  return generateDraftMessage(lead, stageName, analysis, null, { ...base, ...chat, ...env.styles.get(campaign) });
}

async function generateForUser(userId, { stageId, campaignName } = {}) {
  const result = { created: 0, failed: 0, skipped: 0, errors: [] };
  if (!(await followUpsEnabled(userId))) return result;
  await ensureDefaultSettings(userId);
  const appointmentSettings = await loadAppointmentSettings(userId);
  const timeZone = appointmentSettings.timezone || 'Asia/Kolkata';
  const today = await todayFor(timeZone);

  const { rows: all } = await q(
    `SELECT f.*, s.name AS stage_name, s.requires_appointment_date, s.requires_followup_date
     FROM stage_followup_settings f JOIN stages s ON s.id = f.stage_id
     WHERE f.user_id = $1 AND NOT s.is_lost ORDER BY s.position, f.campaign_name`,
    [userId]
  );
  let settings = stageId ? all.filter((s) => s.stage_id === stageId) : all;
  if (campaignName) {
    // One campaign asked for: its own setting wins over the all-campaigns one.
    const byStage = new Map();
    for (const s of settings) {
      if (s.campaign_name === campaignName) byStage.set(s.stage_id, s);
      else if (s.campaign_name === '' && !byStage.has(s.stage_id)) byStage.set(s.stage_id, s);
    }
    settings = [...byStage.values()];
  }

  const env = await draftEnv(userId, appointmentSettings);
  let aiCalls = 0;
  let aiFailuresInARow = 0;

  for (const setting of settings.filter((s) => s.is_active)) {
    for (const rule of dueRules(setting)) {
      const leads = await dueLeads(userId, setting, rule, { today, timeZone, onlyCampaign: campaignName });
      for (const lead of leads) {
        // Stop pressed while this run was going: create nothing more.
        if (!(await followUpsEnabled(userId))) return result;
        let usedAI = false;
        try {
          const template = await bestTemplate(userId, setting.stage_id, rule.kind, lead.campaign_name);
          if (!template) {
            if (aiCalls >= MAX_AI_DRAFTS || aiFailuresInARow >= MAX_AI_FAILURES) {
              result.skipped++;
              continue;
            }
            aiCalls++;
            usedAI = true;
          }
          const message = await writeDraft(userId, lead, { stageName: setting.stage_name, kind: rule.kind }, env, template);
          if (usedAI) aiFailuresInARow = 0;
          const { rowCount } = await q(
            `INSERT INTO follow_up_drafts
               (user_id, lead_id, campaign_name, stage_id, template_id, kind, draft_message, sequence_number, scheduled_for)
             SELECT $1::int, $2::int, $3::text, $4::int, $5::int, $6::text, $7::text,
               (SELECT count(*) + 1 FROM follow_up_drafts WHERE lead_id = $2::int AND stage_id = $4::int), $8::date
             ON CONFLICT (lead_id, stage_id, kind, scheduled_for) DO NOTHING`,
            [userId, lead.id, lead.campaign_name || '', setting.stage_id, template?.id || null, rule.kind, message, today]
          );
          result.created += rowCount;
        } catch (e) {
          if (usedAI) aiFailuresInARow++;
          result.failed++;
          if (!result.errors.includes(e.message)) result.errors.push(e.message);
          console.error(`Follow-up draft failed for lead ${lead.id}:`, e.message);
        }
      }
    }
  }
  if (result.skipped) {
    console.warn(`Follow-ups for user ${userId}: ${result.skipped} lead(s) skipped (AI limit of ${MAX_AI_DRAFTS} per run, or repeated AI failures).`);
  }
  return result;
}

// One run per account at a time, so a manual run and the daily run can't both
// pay for the same draft.
const queue = new Map(); // userId -> promise of the latest run

export function runForUser(userId, options) {
  const run = (queue.get(userId) || Promise.resolve()).then(() => generateForUser(userId, options));
  queue.set(userId, run.catch(() => {}));
  return run;
}

const fail = (status, message) => Object.assign(new Error(message), { status });

/**
 * Writes a pending or reviewed draft again from the lead's chat as it is now (or
 * from a template added since). The operator's own edits to it are replaced.
 */
export async function regenerateDraft(userId, draftId) {
  const { rows } = await q(
    `SELECT d.id, d.lead_id, d.stage_id, d.kind, d.status, s.name AS stage_name
     FROM follow_up_drafts d JOIN stages s ON s.id = d.stage_id
     WHERE d.id = $1 AND d.user_id = $2`,
    [draftId, userId]
  );
  const draft = rows[0];
  if (!draft) throw fail(404, 'Draft not found.');
  if (!['pending', 'reviewed'].includes(draft.status)) throw fail(409, `This draft is already marked ${draft.status}.`);
  const { rows: leads } = await q('SELECT * FROM leads WHERE id = $1 AND user_id = $2', [draft.lead_id, userId]);
  const lead = leads[0];
  if (!lead) throw fail(404, 'Lead not found.');

  const env = await draftEnv(userId, await loadAppointmentSettings(userId));
  const template = await bestTemplate(userId, draft.stage_id, draft.kind, lead.campaign_name);
  const message = await writeDraft(userId, lead, { stageName: draft.stage_name, kind: draft.kind }, env, template);
  const { rowCount } = await q(
    `UPDATE follow_up_drafts SET draft_message = $3, template_id = $4, status = 'pending', updated_at = now()
     WHERE id = $1 AND user_id = $2 AND status IN ('pending', 'reviewed')`,
    [draft.id, userId, message, template?.id || null]
  );
  if (!rowCount) throw fail(409, 'This draft was just marked as sent or skipped.');
  return { draft_message: message, template_id: template?.id || null, status: 'pending' };
}

/** The daily job: every account that has follow-ups started. */
export async function runDailyFollowUps() {
  let created = 0;
  try {
    const { rows } = await q(
      `SELECT user_id FROM settings WHERE key = $1 AND value = 'true'::jsonb ORDER BY user_id`,
      [ENABLED_KEY]
    );
    for (const { user_id: userId } of rows) {
      try {
        created += (await runForUser(userId)).created;
      } catch (e) {
        console.error(`Follow-up scheduler failed for user ${userId}:`, e.message);
      }
    }
  } catch (e) {
    console.error('Follow-up scheduler failed:', e.message);
  }
  console.log(`Follow-up scheduler ran. Drafts created: ${created}`);
  return created;
}

export function startScheduler() {
  // 03:30 UTC = 09:00 IST
  const task = cron.schedule('30 3 * * *', runDailyFollowUps, { timezone: 'Etc/UTC', noOverlap: true });
  console.log('Follow-up scheduler started');
  return task;
}
