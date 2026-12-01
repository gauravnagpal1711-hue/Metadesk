/**
 * Daily follow-up draft generator, per tenant. Creates rows in follow_up_drafts
 * for the operator to review and send by hand — it never sends anything.
 *
 * "Today" and every day offset are calendar days in the tenant's timezone (the
 * one set on the Appointment messages tab, default Asia/Kolkata).
 */
import cron from 'node-cron';
import { q, getSetting, setSetting } from '../db.js';
import { generateDraftMessage, cachedAnalysis, businessDescription } from './followUpAIService.js';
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
  return [{ kind: 'followup', column: 'stage_changed_at', offset: -setting.follow_up_after_days }];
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
       AND (l.${rule.column} AT TIME ZONE $5)::date = $3::date + $6::int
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

async function generateForUser(userId, { stageId, campaignName } = {}) {
  const result = { created: 0, failed: 0, skipped: 0, errors: [] };
  if (!(await followUpsEnabled(userId))) return result;
  await ensureDefaultSettings(userId);
  const appointmentSettings = await loadAppointmentSettings(userId);
  const timeZone = appointmentSettings.timezone || 'Asia/Kolkata';
  const today = await todayFor(timeZone);

  const { rows: all } = await q(
    `SELECT f.*, s.name AS stage_name, s.requires_appointment_date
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

  const business = await businessDescription(userId);
  const operatorName = await operatorNameFor(userId, appointmentSettings);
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
          const analysis = template ? null : await cachedAnalysis(userId, lead.campaign_name);
          const message = await generateDraftMessage(lead, setting.stage_name, analysis, template, {
            kind: rule.kind, operatorName, business, timeZone
          });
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
