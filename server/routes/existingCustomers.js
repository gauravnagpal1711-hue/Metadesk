/**
 * Existing Customers. Mounted at /api/existing-customers behind the app login; every query is scoped to
 * req.user.id. A separate module from the lead follow-ups. Nothing here sends a message except
 * POST /drafts/:id/send, which is one explicit click.
 */
import express from 'express';
import { aiConfigured } from '../services/followUpAIService.js';
import { sheetConfigured, loadSheet } from '../services/ec/sheet.js';
import { OFFER_SERVICES, listOffers, createOffer, updateOffer, setOfferImage, getOfferImage } from '../services/ec/offers.js';
import {
  getEcSettings, saveEcSettings, refreshAll, generateDrafts, listDrafts, editDraft, skipDraft, snoozeDraft,
  sendDraft, setOptOut, listCustomers, customerDetail, customerConversation, learningStats
} from '../services/ec/service.js';
import { TEMPLATES, CAPS, OFFERS, STYLE_VARIANTS } from '../config/existingCustomers.js';
import { parseDataUrl } from '../services/media.js';
import { q } from '../db.js';

export const existingCustomersRouter = express.Router();

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    next(e);
  }
};
const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : null;
};
const idOr404 = (v, what) => toId(v) || (() => { throw bad(`${what} not found.`, 404); })();

/* ---------- status & settings ---------- */

existingCustomersRouter.get('/status', handle(async (req, res) => {
  const uid = req.user.id;
  const [{ rows: pending }, offers, settings] = await Promise.all([
    q(`SELECT count(*)::int AS n FROM ec_drafts WHERE user_id = $1 AND status = 'pending'`, [uid]),
    listOffers(uid),
    getEcSettings(uid)
  ]);
  res.json({
    sheet_configured: sheetConfigured(),
    ai_configured: aiConfigured(),
    pending_drafts: pending[0].n,
    active_offers: offers.active,
    offers_notice: offers.notice,
    cycles: settings.cycles,
    services: OFFER_SERVICES,
    templates: Object.fromEntries(Object.entries(TEMPLATES.names).map(([k, v]) => [k, !!v])),
    rules: { ...CAPS },
    offer_limits: { min: OFFERS.minActive, max: OFFERS.maxActive },
    style_variants: Object.keys(STYLE_VARIANTS)
  });
}));

existingCustomersRouter.get('/settings', handle(async (req, res) => res.json(await getEcSettings(req.user.id))));
existingCustomersRouter.put('/settings', handle(async (req, res) => res.json(await saveEcSettings(req.user.id, req.body))));

/** Re-reads the sheet now (skipping the 5-minute cache), resolves outcomes, refreshes customer state. */
existingCustomersRouter.post('/refresh', handle(async (req, res) => {
  const r = await refreshAll(req.user.id, { force: true });
  res.json({ success: true, stats: r.sheet.stats, customers: r.profiles.size, outcomes_resolved: r.resolved, fetched_at: r.sheet.fetchedAt });
}));

/** Service texts the map could not place; they stay "other" until someone adds a keyword. */
existingCustomersRouter.get('/unmapped', handle(async (req, res) => {
  const sheet = await loadSheet();
  res.json({ unmapped: [...sheet.unmapped].sort((a, b) => b[1] - a[1]).map(([text, count]) => ({ text, count })) });
}));

/* ---------- customers ---------- */

existingCustomersRouter.get('/customers', handle(async (req, res) => {
  const { search, filter, sort, page } = req.query;
  res.json(await listCustomers(req.user.id, { search, filter, sort, page }));
}));

existingCustomersRouter.get('/customers/:mobile', handle(async (req, res) => res.json(await customerDetail(req.user.id, req.params.mobile))));

existingCustomersRouter.get('/customers/:mobile/conversation', handle(async (req, res) => res.json(await customerConversation(req.user.id, req.params.mobile))));

existingCustomersRouter.put('/customers/:mobile/opt-out', handle(async (req, res) => {
  if (typeof req.body?.opted_out !== 'boolean') throw bad('Send opted_out: true or false.');
  await setOptOut(req.user.id, req.params.mobile, req.body.opted_out);
  res.json({ success: true, opted_out: req.body.opted_out });
}));

/* ---------- drafts ---------- */

existingCustomersRouter.get('/drafts', handle(async (req, res) => {
  const status = ['pending', 'sent', 'skipped', 'all'].includes(req.query.status) ? req.query.status : 'pending';
  res.json(await listDrafts(req.user.id, { status, includeSnoozed: req.query.snoozed === '1' }));
}));

existingCustomersRouter.post('/drafts/generate', handle(async (req, res) => {
  const limit = Number(req.body?.limit) || undefined;
  res.json({ success: true, ...(await generateDrafts(req.user.id, { limit, useAI: req.body?.use_ai !== false })) });
}));

existingCustomersRouter.patch('/drafts/:id', handle(async (req, res) => {
  res.json({ success: true, ...(await editDraft(req.user.id, idOr404(req.params.id, 'Draft'), req.body?.draft_message)) });
}));
existingCustomersRouter.post('/drafts/:id/skip', handle(async (req, res) => {
  await skipDraft(req.user.id, idOr404(req.params.id, 'Draft'));
  res.json({ success: true });
}));
existingCustomersRouter.post('/drafts/:id/snooze', handle(async (req, res) => {
  res.json({ success: true, ...(await snoozeDraft(req.user.id, idOr404(req.params.id, 'Draft'), req.body?.days)) });
}));
existingCustomersRouter.post('/drafts/:id/send', handle(async (req, res) => {
  res.json({ success: true, ...(await sendDraft(req.user.id, idOr404(req.params.id, 'Draft'), { message: req.body?.message })) });
}));

/* ---------- offers ---------- */

existingCustomersRouter.get('/offers', handle(async (req, res) => res.json(await listOffers(req.user.id))));
existingCustomersRouter.post('/offers', handle(async (req, res) => res.json(await createOffer(req.user.id, req.body))));
existingCustomersRouter.put('/offers/:id', handle(async (req, res) => res.json(await updateOffer(req.user.id, idOr404(req.params.id, 'Offer'), req.body))));
existingCustomersRouter.post('/offers/:id/deactivate', handle(async (req, res) => {
  res.json(await updateOffer(req.user.id, idOr404(req.params.id, 'Offer'), { is_active: false }));
}));
existingCustomersRouter.post('/offers/:id/image', handle(async (req, res) => {
  res.json(await setOfferImage(req.user.id, idOr404(req.params.id, 'Offer'), req.body?.imageData));
}));
existingCustomersRouter.get('/offers/:id/image', handle(async (req, res) => {
  const img = await getOfferImage(req.user.id, idOr404(req.params.id, 'Offer'));
  if (!img) throw bad('This offer has no picture.', 404);
  const { buffer, mime } = parseDataUrl(img.data);
  res.set({ 'Content-Type': mime, 'Cache-Control': 'private, max-age=3600' }).send(buffer);
}));

/* ---------- learning ---------- */

existingCustomersRouter.get('/learning', handle(async (req, res) => res.json({ stats: await learningStats(req.user.id) })));
