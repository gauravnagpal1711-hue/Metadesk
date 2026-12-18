/**
 * Existing Customers — the part that talks to the database. The rules themselves are in engine.js.
 * Nothing here sends a message except sendDraft(), which only runs from an explicit "Approve & send".
 */
import { q, getSetting, setSetting } from '../../db.js';
import { loadSheet } from './sheet.js';
import {
  buildProfiles, evaluateCaps, planForCustomer, byPriority, serviceTimeline, nextDue,
  istDate, addDays, daysBetween, isNamedService
} from './engine.js';
import { resolveOutcome, successCycle, pickVariant } from './learning.js';
import { composeDraft, loadCustomerMessages } from './drafting.js';
import { activeOffers, getOffer, getOfferImage } from './offers.js';
import { insideServiceWindow, sendToCustomer, mirrorIntoLeadChat } from './whatsapp.js';
import { loadStyleSamples, businessDescription } from '../followUpAIService.js';
import { DEFAULT_CYCLES, CATEGORIES, WINDOWS, TEMPLATES } from '../../config/existingCustomers.js';

const fail = (status, message) => Object.assign(new Error(message), { status });
const SETTINGS_KEY = 'ec_settings';
const MOBILE_SQL = `right(regexp_replace(coalesce(l.phone, ''), '\\D', '', 'g'), 10)`;

/* ---------- settings (cycles) ---------- */

export async function getEcSettings(userId) {
  const saved = (await getSetting(userId, SETTINGS_KEY, {})) || {};
  return { cycles: { ...DEFAULT_CYCLES, ...(saved.cycles || {}) } };
}

/** cycles: { service: days | null }. null / 0 = no recall for that service. */
export async function saveEcSettings(userId, patch) {
  const current = await getEcSettings(userId);
  const cycles = { ...current.cycles };
  for (const [service, value] of Object.entries(patch?.cycles || {})) {
    if (!CATEGORIES.includes(service) || !isNamedService(service)) throw fail(400, `"${service}" is not a service category.`);
    if (value === null || value === '' || Number(value) === 0) { cycles[service] = null; continue; }
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 730) throw fail(400, `The ${service} cycle must be a whole number of days from 1 to 730.`);
    cycles[service] = n;
  }
  await setSetting(userId, SETTINGS_KEY, { cycles });
  return { cycles };
}

/* ---------- the store: what the database knows about customers ---------- */

/** An empty store: the dry-run uses it when there is no database to read. */
export const emptyStore = () => ({
  optOut: new Set(), log: new Map(), lastInbound: new Map(), offers: [], drafts: new Map(), offersSent: new Map()
});

/** @param {string} [mobile] load only this customer's rows */
export async function loadStore(userId, mobile = null) {
  const only = (col) => (mobile ? `AND ${col} = $2` : '');
  const args = mobile ? [userId, mobile] : [userId];
  const [opt, log, inbound, drafts, offers] = await Promise.all([
    q(`SELECT mobile FROM ec_opt_out WHERE user_id = $1 ${only('mobile')}`, args),
    q(`SELECT g.mobile, g.message_type, g.sent_at, g.services, to_char(g.visit_date, 'YYYY-MM-DD') AS visit_date, d.offer_id
       FROM ec_message_log g LEFT JOIN ec_drafts d ON d.id = g.draft_id
       WHERE g.user_id = $1 ${only('g.mobile')} ORDER BY g.sent_at DESC`, args),
    q(`SELECT ${MOBILE_SQL} AS mobile, max(m.created_at) AS last_in
       FROM messages m JOIN leads l ON l.id = m.lead_id AND l.user_id = m.user_id
       WHERE m.user_id = $1 AND m.direction = 'in' AND m.deleted_at IS NULL ${mobile ? `AND ${MOBILE_SQL} = $2` : ''}
       GROUP BY 1`, args),
    q(`SELECT mobile, kind, to_char(visit_date, 'YYYY-MM-DD') AS visit_date, status, offer_id FROM ec_drafts
       WHERE user_id = $1 ${only('mobile')}`, args),
    mobile ? Promise.resolve({ rows: [] }) : activeOffers(userId).then((rows) => ({ rows }))
  ]);

  const store = emptyStore();
  opt.rows.forEach((r) => store.optOut.add(r.mobile));
  for (const r of log.rows) (store.log.get(r.mobile) || store.log.set(r.mobile, []).get(r.mobile)).push(r);
  inbound.rows.forEach((r) => r.mobile && store.lastInbound.set(r.mobile, new Date(r.last_in)));
  for (const d of drafts.rows) {
    const e = store.drafts.get(d.mobile) || store.drafts.set(d.mobile, { done: new Set(), pending: false }).get(d.mobile);
    if (d.kind !== 'offer') e.done.add(`${d.kind}:${d.visit_date}`);
    if (d.status === 'pending') e.pending = true;
    if (d.offer_id) (store.offersSent.get(d.mobile) || store.offersSent.set(d.mobile, new Set()).get(d.mobile)).add(d.offer_id);
  }
  store.offers = offers.rows;
  return store;
}

/** The frequency caps for one customer, from their log, their replies and their visits. */
export function capsFor(profile, store, today) {
  const lastIn = store.lastInbound.get(profile.mobile);
  const sent = (store.log.get(profile.mobile) || []).map((e) => {
    const sentAt = new Date(e.sent_at);
    return {
      sentAt,
      kind: e.message_type,
      // answered: they wrote back, or came in, after this message
      answered: (!!lastIn && lastIn > sentAt) || profile.visits.some((v) => v.date > istDate(sentAt))
    };
  });
  return evaluateCaps({ today, lastVisit: profile.lastVisit, optedOut: store.optOut.has(profile.mobile), sent });
}

/**
 * Who should hear from us, and why. Pure: given the sheet's profiles and the store, returns candidates,
 * most urgent first, and a count of why everyone else was left out.
 */
export function planAll({ profiles, cycles, today, store }) {
  const candidates = [];
  const skipped = {};
  for (const profile of profiles.values()) {
    const entry = store.drafts.get(profile.mobile);
    if (entry?.pending) { skipped['already has a draft waiting'] = (skipped['already has a draft waiting'] || 0) + 1; continue; }
    const caps = capsFor(profile, store, today);
    const { candidate, skipped: why } = planForCustomer({
      profile, cycles, today, caps,
      done: entry?.done || new Set(),
      offers: store.offers,
      offersSent: store.offersSent.get(profile.mobile) || new Set()
    });
    if (candidate) candidates.push({ ...candidate, mobile: profile.mobile, name: profile.name, profile });
    else {
      const key = String(why || 'nothing due').replace(/\d{4}-\d{2}-\d{2}/g, '…').replace(/\d+ day\(s\)/, 'N days').replace(/\(\d+ unanswered in a row\)/, '');
      skipped[key] = (skipped[key] || 0) + 1;
    }
  }
  candidates.sort(byPriority);
  return { candidates, skipped };
}

/* ---------- the sheet, as profiles ---------- */

export async function loadProfiles({ force = false } = {}) {
  const sheet = await loadSheet({ force });
  return { sheet, profiles: buildProfiles(sheet.visits) };
}

/* ---------- learning loop ---------- */

/** Fills in replied_at, and turns "pending" into success / no_response once the 2 x cycle window is known. */
export async function refreshOutcomes(userId, profiles, cycles, today = istDate()) {
  await q(
    `UPDATE ec_message_log g SET replied_at = x.first_in
     FROM (
       SELECT g2.id, min(m.created_at) AS first_in
       FROM ec_message_log g2
       JOIN leads l ON l.user_id = g2.user_id AND ${MOBILE_SQL} = g2.mobile
       JOIN messages m ON m.lead_id = l.id AND m.user_id = g2.user_id AND m.direction = 'in'
         AND m.deleted_at IS NULL AND m.created_at > g2.sent_at
       WHERE g2.user_id = $1 AND g2.replied_at IS NULL
       GROUP BY g2.id
     ) x WHERE g.id = x.id`,
    [userId]
  );
  const { rows } = await q(
    `SELECT id, mobile, services, sent_at, cycle_days FROM ec_message_log WHERE user_id = $1 AND outcome = 'pending'`,
    [userId]
  );
  let resolved = 0;
  for (const r of rows) {
    const profile = profiles.get(r.mobile);
    if (!profile) continue;
    const outcome = resolveOutcome({
      sentDate: istDate(new Date(r.sent_at)),
      cycle: r.cycle_days || successCycle(r.services, cycles),
      visitDates: profile.visits.map((v) => v.date),
      today
    });
    if (!outcome) continue;
    await q(
      `UPDATE ec_message_log SET outcome = $2, outcome_at = now(), next_visit_date = $3 WHERE id = $1`,
      [r.id, outcome.outcome, outcome.visitDate]
    );
    resolved++;
  }
  return resolved;
}

/** Reply and rebooking rates per service and per style variant. */
export async function learningStats(userId) {
  const { rows } = await q(
    `SELECT svc AS service, COALESCE(style_variant, '(none)') AS variant,
            count(*)::int AS sent,
            (count(*) FILTER (WHERE replied_at IS NOT NULL))::int AS replied,
            (count(*) FILTER (WHERE outcome <> 'pending'))::int AS decided,
            (count(*) FILTER (WHERE outcome = 'success'))::int AS rebooked
     FROM ec_message_log, unnest(CASE WHEN cardinality(services) = 0 THEN ARRAY['(none)'] ELSE services END) AS svc
     WHERE user_id = $1 GROUP BY 1, 2 ORDER BY 1, 2`,
    [userId]
  );
  return rows.map((r) => ({
    ...r,
    reply_rate: r.sent ? r.replied / r.sent : null,
    rebook_rate: r.decided ? r.rebooked / r.decided : null
  }));
}

/** This service's rows, or every service's when it has too little history to trust. */
export function statsForService(rows, service) {
  const own = rows.filter((r) => r.service === service);
  const use = own.reduce((n, r) => n + r.sent, 0) >= 10 ? own : rows;
  const by = new Map();
  for (const r of use) {
    const a = by.get(r.variant) || { variant: r.variant, sent: 0, replied: 0, decided: 0, rebooked: 0 };
    a.sent += r.sent; a.replied += r.replied; a.decided += r.decided; a.rebooked += r.rebooked;
    by.set(r.variant, a);
  }
  return [...by.values()];
}

/** Keeps ec_customer_state in step with the sheet and the log. One bulk upsert. */
export async function syncCustomerState(userId, profiles, store, cycles, today = istDate()) {
  const cols = { mobile: [], name: [], last_visit: [], gaps: [], last_sent: [], last_offer: [], unanswered: [], paused: [] };
  for (const p of profiles.values()) {
    const caps = capsFor(p, store, today);
    const gaps = {};
    for (const t of serviceTimeline(p, cycles, today)) if (t.medianGap != null) gaps[t.category] = t.medianGap;
    cols.mobile.push(p.mobile);
    cols.name.push(p.name || null);
    cols.last_visit.push(p.lastVisit);
    cols.gaps.push(JSON.stringify(gaps));
    cols.last_sent.push(caps.lastContactDate);
    cols.last_offer.push(caps.lastOfferDate);
    cols.unanswered.push(caps.unanswered);
    cols.paused.push(caps.pausedUntil);
  }
  if (!cols.mobile.length) return;
  await q(
    `INSERT INTO ec_customer_state (user_id, mobile, name, last_visit, median_gaps, last_sent_at, last_offer_at, unanswered_count, paused_until, updated_at)
     SELECT $1, t.mobile, t.name, t.last_visit, t.gaps::jsonb, t.last_sent, t.last_offer, t.unanswered, t.paused, now()
     FROM unnest($2::text[], $3::text[], $4::date[], $5::text[], $6::date[], $7::date[], $8::int[], $9::date[])
       AS t(mobile, name, last_visit, gaps, last_sent, last_offer, unanswered, paused)
     ON CONFLICT (user_id, mobile) DO UPDATE SET
       name = EXCLUDED.name, last_visit = EXCLUDED.last_visit, median_gaps = EXCLUDED.median_gaps,
       last_sent_at = EXCLUDED.last_sent_at, last_offer_at = EXCLUDED.last_offer_at,
       unanswered_count = EXCLUDED.unanswered_count, paused_until = EXCLUDED.paused_until, updated_at = now()`,
    [userId, cols.mobile, cols.name, cols.last_visit, cols.gaps, cols.last_sent, cols.last_offer, cols.unanswered, cols.paused]
  );
}

/** One call that brings everything up to date: sheet, outcomes, customer state. */
export async function refreshAll(userId, { force = true } = {}) {
  const { sheet, profiles } = await loadProfiles({ force });
  const { cycles } = await getEcSettings(userId);
  const resolved = await refreshOutcomes(userId, profiles, cycles);
  const store = await loadStore(userId);
  await syncCustomerState(userId, profiles, store, cycles);
  return { sheet, profiles, cycles, store, resolved };
}

/* ---------- generating drafts ---------- */

async function variantRows(userId) {
  return learningStats(userId);
}

/**
 * Creates drafts (never sends). Writes at most `limit` per run, most urgent first; run it again for more.
 * @returns {{ created, failed, errors, considered, skipped }}
 */
export async function generateDrafts(userId, { limit = WINDOWS.maxDraftsPerRun, useAI = true, now = new Date() } = {}) {
  const today = istDate(now);
  const { profiles, cycles, store } = await refreshAll(userId, { force: false });
  const plan = planAll({ profiles, cycles, today, store });
  const batch = plan.candidates.slice(0, Math.max(1, Math.min(limit, 100)));

  const [samples, business, stats] = await Promise.all([
    loadStyleSamples(userId).then((s) => s.samples).catch(() => []),
    businessDescription(userId).catch(() => 'a salon'),
    variantRows(userId)
  ]);

  const out = { created: 0, failed: 0, errors: [], considered: profiles.size, skipped: plan.skipped, waiting: plan.candidates.length };
  for (const c of batch) {
    try {
      const offer = c.offerId ? store.offers.find((o) => o.id === c.offerId) : null;
      const messages = await loadCustomerMessages(userId, c.mobile);
      const variant = pickVariant(statsForService(stats, c.services[0]));
      const { text } = await composeDraft({ candidate: c, profile: c.profile, messages, offer, variant, samples, business, today, useAI });
      // Flagged only when an approved template is configured for this kind AND would replace the typed text.
      // With no template set up, every draft is a plain typed message (sent via WhatsApp Web).
      const needsTemplate = !(await insideServiceWindow(userId, c.mobile, now)) && !!TEMPLATES.names[c.kind];
      const key = c.kind === 'offer' ? `offer:${c.mobile}:${c.offerId}` : `${c.kind}:${c.mobile}:${c.visitDate}`;
      const { rowCount } = await q(
        `INSERT INTO ec_drafts (user_id, mobile, customer_name, kind, services, visit_date, due_date, draft_message, offer_id,
                                style_variant, needs_template, dedupe_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (user_id, dedupe_key) DO NOTHING`,
        [userId, c.mobile, c.name || null, c.kind, c.services, c.visitDate, c.dueDate, text, c.offerId || null, variant, needsTemplate, key]
      );
      out.created += rowCount;
    } catch (e) {
      out.failed++;
      out.errors.push(`${c.mobile}: ${e.message}`);
      if (e.status === 429 || e.status === 400 && /ANTHROPIC/.test(e.message)) break; // no point continuing
    }
  }
  return out;
}

/* ---------- the queue ---------- */

const DRAFT_COLUMNS = `d.id, d.mobile, d.customer_name, d.kind, d.services, to_char(d.visit_date, 'YYYY-MM-DD') AS visit_date,
  to_char(d.due_date, 'YYYY-MM-DD') AS due_date, d.draft_message, d.offer_id, d.style_variant, d.needs_template, d.status,
  to_char(d.snoozed_until, 'YYYY-MM-DD') AS snoozed_until, d.sent_at, d.created_at, o.title AS offer_title, o.price::float8 AS offer_price,
  (SELECT i.id FROM ec_offer_images i WHERE i.offer_id = d.offer_id ORDER BY i.id DESC LIMIT 1) AS image_id`;

export async function listDrafts(userId, { status = 'pending', includeSnoozed = false } = {}) {
  const today = istDate();
  const params = [userId];
  let where = 'd.user_id = $1';
  if (status !== 'all') { params.push(status); where += ` AND d.status = $${params.length}`; }
  if (status === 'pending' && !includeSnoozed) { params.push(today); where += ` AND (d.snoozed_until IS NULL OR d.snoozed_until <= $${params.length}::date)`; }
  const { rows } = await q(
    `SELECT ${DRAFT_COLUMNS} FROM ec_drafts d LEFT JOIN ec_offers o ON o.id = d.offer_id
     WHERE ${where} ORDER BY CASE d.kind WHEN 'feedback' THEN 0 WHEN 'recall' THEN 1 WHEN 'checkin' THEN 2 ELSE 3 END, d.due_date, d.id
     LIMIT 300`,
    params
  );
  const snoozed = status === 'pending'
    ? (await q(`SELECT count(*)::int AS n FROM ec_drafts WHERE user_id = $1 AND status = 'pending' AND snoozed_until > $2::date`, [userId, today])).rows[0].n
    : 0;
  return {
    drafts: rows.map((r) => ({
      ...r,
      needs_template: r.needs_template && !!TEMPLATES.names[r.kind], // older drafts were flagged before this rule
      image_url: r.image_id != null ? `/api/existing-customers/offers/${r.offer_id}/image?v=${r.image_id}` : null
    })),
    snoozed
  };
}

async function ownedDraft(userId, id) {
  const { rows } = await q(
    `SELECT *, to_char(visit_date, 'YYYY-MM-DD') AS visit_ymd FROM ec_drafts WHERE id = $1 AND user_id = $2`,
    [id, userId]
  );
  if (!rows[0]) throw fail(404, 'Draft not found.');
  return rows[0];
}

export async function editDraft(userId, id, message) {
  const text = String(message ?? '').trim().slice(0, 4000);
  if (!text) throw fail(400, 'The message cannot be empty.');
  const d = await ownedDraft(userId, id);
  if (d.status !== 'pending') throw fail(409, `This draft is already ${d.status}.`);
  await q('UPDATE ec_drafts SET draft_message = $3, updated_at = now() WHERE id = $1 AND user_id = $2', [id, userId, text]);
  return { draft_message: text };
}

export async function skipDraft(userId, id) {
  const d = await ownedDraft(userId, id);
  if (d.status !== 'pending') throw fail(409, `This draft is already ${d.status}.`);
  await q(`UPDATE ec_drafts SET status = 'skipped', updated_at = now() WHERE id = $1 AND user_id = $2`, [id, userId]);
}

export async function snoozeDraft(userId, id, days) {
  const n = Number(days);
  if (!Number.isInteger(n) || n < 1 || n > 90) throw fail(400, 'Snooze for 1 to 90 days.');
  const d = await ownedDraft(userId, id);
  if (d.status !== 'pending') throw fail(409, `This draft is already ${d.status}.`);
  const until = addDays(istDate(), n);
  await q('UPDATE ec_drafts SET snoozed_until = $3, updated_at = now() WHERE id = $1 AND user_id = $2', [id, userId, until]);
  return { snoozed_until: until };
}

/* ---------- sending ---------- */

const sending = new Set(); // draft ids in flight, so a double click cannot send twice

/**
 * Approve & send. The hard rules are checked AGAIN here, against the current state, because a draft
 * can be days old: an opt-out, a visit or another message since then can make it wrong to send.
 */
export async function sendDraft(userId, id, { message } = {}) {
  const draft = await ownedDraft(userId, id);
  if (draft.status !== 'pending') throw fail(409, `This draft is already ${draft.status}.`);
  if (sending.has(id)) throw fail(409, 'This draft is already being sent.');

  const text = message === undefined ? draft.draft_message : String(message).trim().slice(0, 4000);
  if (!text) throw fail(400, 'The message cannot be empty.');

  sending.add(id);
  try {
    const { profiles } = await loadProfiles().catch((e) => { throw fail(502, `Could not read the customer sheet to check the rules: ${e.message}`); });
    const profile = profiles.get(draft.mobile);
    if (!profile) throw fail(409, 'This customer is no longer in the sheet.');
    const { cycles } = await getEcSettings(userId);
    const store = await loadStore(userId, draft.mobile);
    const today = istDate();
    const caps = capsFor(profile, store, today);
    if (!caps.allowed[draft.kind]) throw fail(409, `Not sent: ${caps.reasons[draft.kind]}.`);

    const needsTemplate = !(await insideServiceWindow(userId, draft.mobile));
    let image = null;
    if (draft.kind === 'offer' && draft.offer_id) image = (await getOfferImage(userId, draft.offer_id))?.data || null;

    let sent;
    try {
      sent = await sendToCustomer(userId, {
        mobile: draft.mobile, name: draft.customer_name, kind: draft.kind, text, services: draft.services, image, needsTemplate
      });
    } catch (e) {
      throw fail(502, `Could not send on WhatsApp. ${e.message}`);
    }

    let warning;
    try {
      await q(`UPDATE ec_drafts SET status = 'sent', sent_at = now(), draft_message = $3, needs_template = $4, updated_at = now() WHERE id = $1 AND user_id = $2`,
        [id, userId, text, sent.usedTemplate]);
      await q(
        `INSERT INTO ec_message_log (user_id, draft_id, mobile, services, message_type, visit_date, style_variant, via, used_template, cycle_days)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [userId, id, draft.mobile, draft.services, draft.kind, draft.visit_ymd, draft.style_variant,
          sent.via, sent.usedTemplate, successCycle(draft.services, cycles)]
      );
      const fresh = await loadStore(userId, draft.mobile);
      await syncCustomerState(userId, new Map([[draft.mobile, profile]]), fresh, cycles, today);
      await mirrorIntoLeadChat(userId, draft.mobile, { body: text, waId: sent.id, hasImage: !!image });
    } catch (e) {
      console.error(`Customer draft ${id} was sent but its records could not be saved:`, e.message);
      warning = 'It was sent, but it could not be fully recorded.';
    }
    return { sent_via: sent.via, used_template: sent.usedTemplate, needs_template: sent.usedTemplate, ...(warning ? { warning } : {}) };
  } finally {
    sending.delete(id);
  }
}

/**
 * The whole conversation with one customer, oldest first: their WhatsApp chat (matched by mobile) plus
 * messages sent from this module to someone who is not a lead, which have no chat row of their own.
 */
export async function customerConversation(userId, mobile) {
  if (!/^[6-9]\d{9}$/.test(mobile)) throw fail(400, 'That is not a 10-digit mobile number.');
  const chat = await loadCustomerMessages(userId, mobile);
  const { rows } = await q(
    `SELECT draft_message, kind, sent_at FROM ec_drafts WHERE user_id = $1 AND mobile = $2 AND status = 'sent' AND sent_at IS NOT NULL`,
    [userId, mobile]
  );
  const known = new Set(chat.filter((m) => m.from === 'You').map((m) => m.text.replace(/\s+/g, ' ').trim()));
  const extra = rows
    .filter((r) => !known.has(String(r.draft_message).replace(/\s+/g, ' ').trim()))
    .map((r) => ({ from: 'You', text: r.draft_message, at: r.sent_at, note: `sent from Existing Customers (${r.kind})` }));
  const messages = [...chat, ...extra].sort((a, b) => new Date(a.at) - new Date(b.at));
  return { messages, count: messages.length };
}

/* ---------- opt-outs ---------- */

export async function setOptOut(userId, mobile, optedOut) {
  if (!/^[6-9]\d{9}$/.test(mobile)) throw fail(400, 'That is not a 10-digit mobile number.');
  if (optedOut) {
    await q('INSERT INTO ec_opt_out (user_id, mobile) VALUES ($1,$2) ON CONFLICT DO NOTHING', [userId, mobile]);
    // Whatever was waiting for them is withdrawn.
    await q(`UPDATE ec_drafts SET status = 'skipped', updated_at = now() WHERE user_id = $1 AND mobile = $2 AND status = 'pending'`, [userId, mobile]);
  } else {
    await q('DELETE FROM ec_opt_out WHERE user_id = $1 AND mobile = $2', [userId, mobile]);
  }
}

/* ---------- the Customers screen ---------- */

function customerRow(profile, cycles, store, today) {
  const timeline = serviceTimeline(profile, cycles, today);
  const next = nextDue(timeline);
  const caps = capsFor(profile, store, today);
  return {
    mobile: profile.mobile,
    name: profile.name,
    card: profile.card,
    visit_count: profile.visits.length,
    last_visit: profile.lastVisit,
    days_since_visit: daysBetween(profile.lastVisit, today),
    services: timeline.map((t) => ({ service: t.category, count: t.count, last: t.last })),
    next_due: next && { service: next.category, due: next.due, basis: next.basis, overdue_days: Math.max(0, daysBetween(next.due, today)) },
    opted_out: store.optOut.has(profile.mobile),
    paused_until: caps.pausedUntil,
    unanswered: caps.unanswered
  };
}

export async function listCustomers(userId, { search = '', filter = '', sort = 'due', page = 1, pageSize = 50 } = {}) {
  const { sheet, profiles } = await loadProfiles();
  const { cycles } = await getEcSettings(userId);
  const store = await loadStore(userId);
  const today = istDate();
  const needle = String(search).trim().toLowerCase();

  let rows = [...profiles.values()]
    .filter((p) => !needle || p.name.toLowerCase().includes(needle) || p.mobile.includes(needle.replace(/\D/g, '') || '\u0000'))
    .map((p) => customerRow(p, cycles, store, today));
  if (filter === 'due') rows = rows.filter((r) => r.next_due && r.next_due.due <= today);
  if (filter === 'opted_out') rows = rows.filter((r) => r.opted_out);
  if (filter === 'paused') rows = rows.filter((r) => r.paused_until);

  const cmp = {
    due: (a, b) => (a.next_due?.due || '9999').localeCompare(b.next_due?.due || '9999'),
    last_visit: (a, b) => b.last_visit.localeCompare(a.last_visit),
    name: (a, b) => a.name.localeCompare(b.name)
  }[sort] || (() => 0);
  rows.sort(cmp);

  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const p = Math.min(pages, Math.max(1, Number(page) || 1));
  return { customers: rows.slice((p - 1) * pageSize, p * pageSize), total, page: p, pages, fetched_at: sheet.fetchedAt, stale: sheet.stale, total_customers: profiles.size };
}

export async function customerDetail(userId, mobile) {
  const { profiles } = await loadProfiles();
  const profile = profiles.get(mobile);
  if (!profile) throw fail(404, 'No customer with that number in the sheet.');
  const { cycles } = await getEcSettings(userId);
  const store = await loadStore(userId, mobile);
  const today = istDate();
  const [log, drafts] = await Promise.all([
    q(`SELECT id, message_type, services, sent_at, style_variant, replied_at, outcome FROM ec_message_log WHERE user_id = $1 AND mobile = $2 ORDER BY sent_at DESC LIMIT 50`, [userId, mobile]),
    q(`SELECT id, kind, services, status, to_char(due_date, 'YYYY-MM-DD') AS due_date FROM ec_drafts WHERE user_id = $1 AND mobile = $2 ORDER BY id DESC LIMIT 20`, [userId, mobile])
  ]);
  return {
    ...customerRow(profile, cycles, store, today),
    visits: [...profile.visits].reverse().map((v) => ({ date: v.date, services: v.categories, text: v.serviceTexts.join(' · '), amount: v.amount || null })),
    timeline: serviceTimeline(profile, cycles, today).map(({ dates, ...t }) => t),
    messages_sent: log.rows,
    drafts: drafts.rows
  };
}
