/**
 * Existing Customers — the rules. Everything here is pure (no DB, no network, no clock except what is
 * passed in), so the due-date logic and the frequency caps can be tested exactly.
 *
 * Dates are 'YYYY-MM-DD' strings in India time; arithmetic is on whole days.
 */
import { CAPS, WINDOWS, CONTACT_KINDS, OTHER, PACKAGE } from '../../config/existingCustomers.js';

/* ---------- days ---------- */

const DAY = 86400000;
export const dayNum = (ymd) => {
  const [y, m, d] = String(ymd).split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / DAY);
};
export const fromDayNum = (n) => new Date(n * DAY).toISOString().slice(0, 10);
export const addDays = (ymd, n) => fromDayNum(dayNum(ymd) + n);
/** Whole days from a to b (positive when b is later). */
export const daysBetween = (a, b) => dayNum(b) - dayNum(a);

/** The India calendar date of an instant. */
export function istDate(now = new Date()) {
  return new Date(new Date(now).getTime() + 330 * 60000).toISOString().slice(0, 10);
}

export function median(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

/* ---------- profiles ---------- */

/** Services worth naming to a customer (not "other", not a bare package). */
export const isNamedService = (c) => c !== OTHER && c !== PACKAGE;

/**
 * Groups the sheet's rows by mobile. Rows on the same day are one visit (services merged).
 * @returns {Map<string, Profile>}
 */
export function buildProfiles(visits) {
  const byMobile = new Map();
  for (const v of visits) {
    let p = byMobile.get(v.mobile);
    if (!p) byMobile.set(v.mobile, (p = { mobile: v.mobile, name: '', card: false, rows: new Map() }));
    if (v.name && (!p.nameDate || v.date >= p.nameDate)) { p.name = v.name; p.nameDate = v.date; }
    if (v.card) p.card = true;
    const day = p.rows.get(v.date) || { date: v.date, categories: [], serviceTexts: [], amount: 0 };
    for (const c of v.categories) if (!day.categories.includes(c)) day.categories.push(c);
    if (v.serviceText) day.serviceTexts.push(v.serviceText);
    if (v.amount) day.amount += v.amount;
    p.rows.set(v.date, day);
  }

  const profiles = new Map();
  for (const [mobile, p] of byMobile) {
    const history = [...p.rows.values()].sort((a, b) => a.date.localeCompare(b.date));
    const services = new Map();
    for (const visit of history) {
      for (const c of visit.categories) {
        const s = services.get(c) || { category: c, dates: [] };
        s.dates.push(visit.date);
        services.set(c, s);
      }
    }
    profiles.set(mobile, {
      mobile,
      name: p.name,
      card: p.card,
      visits: history,
      lastVisit: history[history.length - 1]?.date || null,
      services
    });
  }
  return profiles;
}

/* ---------- due dates ---------- */

/**
 * Per service: when is the customer next due?
 * due = last visit + (their own median gap, if they have at least 2 visits of it, else the service cycle).
 * The cycle is a floor: a customer who comes sooner than the cycle is still only recalled once the cycle is up.
 * A service with no cycle has no due date (it gets feedback and offers only).
 */
export function serviceTimeline(profile, cycles, today) {
  const out = [];
  for (const s of profile.services.values()) {
    if (!isNamedService(s.category)) continue;
    const cycle = Number(cycles[s.category]) || null;
    const last = s.dates[s.dates.length - 1];
    const gaps = s.dates.slice(1).map((d, i) => daysBetween(s.dates[i], d));
    const own = s.dates.length >= WINDOWS.minVisitsForMedian ? median(gaps) : null;
    let gap = null;
    let basis = null;
    if (cycle) {
      gap = own != null ? Math.max(own, cycle) : cycle;
      basis = own != null ? (own >= cycle ? 'median' : 'cycle-floor') : 'cycle';
    }
    const sinceLast = today ? daysBetween(last, today) : null;
    out.push({
      category: s.category,
      dates: s.dates,
      count: s.dates.length,
      last,
      cycle,
      medianGap: own,
      gap,
      basis,
      due: gap != null ? addDays(last, gap) : null,
      daysSince: sinceLast,
      // taken once and not repeated for more than 2 x its cycle
      lapsed: !!cycle && s.dates.length === 1 && sinceLast != null && sinceLast > CAPS.lapsedMultiplier * cycle
    });
  }
  return out;
}

/** The soonest due service (for the Customers screen). */
export function nextDue(timeline) {
  const dated = timeline.filter((t) => t.due);
  return dated.length ? dated.reduce((a, b) => (b.due < a.due ? b : a)) : null;
}

/* ---------- caps ---------- */

/**
 * The hard rules, as one decision.
 * @param {object} i
 * @param {string}  i.today
 * @param {string|null} i.lastVisit
 * @param {boolean} i.optedOut
 * @param {Array<{sentAt: string|number|Date, kind: string, answered: boolean}>} i.sent  every message sent, any order
 * @returns {{ allowed: {feedback:boolean,recall:boolean,checkin:boolean,offer:boolean}, reasons: object,
 *             unanswered: number, pausedUntil: string|null, lastContactDate: string|null, lastOfferDate: string|null }}
 */
export function evaluateCaps({ today, lastVisit, optedOut, sent = [] }) {
  const entries = sent
    .map((s) => ({ ...s, day: istDate(new Date(s.sentAt)) }))
    .sort((a, b) => b.day.localeCompare(a.day) || new Date(b.sentAt) - new Date(a.sentAt));

  const lastContact = entries.find((e) => CONTACT_KINDS.includes(e.kind));
  const lastOffer = entries.find((e) => e.kind === 'offer');

  // Unanswered in a row, newest first. A message older than the pause window no longer counts,
  // so the pause ends instead of renewing itself.
  let unanswered = 0;
  let newestUnanswered = null;
  for (const e of entries) {
    if (e.answered) break;
    if (daysBetween(e.day, today) > CAPS.pauseDays) break;
    unanswered++;
    newestUnanswered ||= e.day;
  }
  const pausedUntil = unanswered >= CAPS.unansweredLimit ? addDays(newestUnanswered, CAPS.pauseDays) : null;

  const reasons = {};
  const blockAll =
    optedOut ? 'opted out'
    : pausedUntil && today < pausedUntil ? `paused until ${pausedUntil} (${unanswered} unanswered in a row)`
    : lastVisit && daysBetween(lastVisit, today) < CAPS.skipIfVisitedWithinDays ? `visited ${daysBetween(lastVisit, today)} day(s) ago`
    : null;
  const contactGap = lastContact && daysBetween(lastContact.day, today) < CAPS.contactGapDays
    ? `last ${lastContact.kind} sent ${lastContact.day} (14-day limit)` : null;
  const offerGap = lastOffer && daysBetween(lastOffer.day, today) < CAPS.offerGapDays
    ? `last offer sent ${lastOffer.day} (15-day limit)` : null;

  const allowed = {};
  for (const kind of ['feedback', 'recall', 'checkin', 'offer']) {
    const why = blockAll || (kind === 'offer' ? offerGap : contactGap);
    allowed[kind] = !why;
    if (why) reasons[kind] = why;
  }
  return {
    allowed,
    reasons,
    unanswered,
    pausedUntil: pausedUntil && today < pausedUntil ? pausedUntil : null,
    lastContactDate: lastContact?.day || null,
    lastOfferDate: lastOffer?.day || null
  };
}

/* ---------- what to say to one customer ---------- */

/**
 * @param {object} i
 * @param {Profile} i.profile
 * @param {Record<string, number>} i.cycles
 * @param {string} i.today
 * @param {ReturnType<evaluateCaps>} i.caps
 * @param {Set<string>} i.done        'kind:visitDate' already drafted or sent, so each is made once
 * @param {Array<{id:number, suitable_services:string[]}>} i.offers  ACTIVE offers only
 * @param {Set<number>} i.offersSent  offer ids this customer already had
 * @returns {{ candidate: object|null, skipped: string|null }}
 */
export function planForCustomer({ profile, cycles, today, caps, done = new Set(), offers = [], offersSent = new Set() }) {
  if (!profile.lastVisit) return { candidate: null, skipped: 'no visits' };
  if (!Object.values(caps.allowed).some(Boolean)) {
    return { candidate: null, skipped: caps.reasons.feedback || caps.reasons.offer || 'blocked' };
  }

  const timeline = serviceTimeline(profile, cycles, today);
  const named = timeline.map((t) => t.category);
  const lastVisit = profile.visits[profile.visits.length - 1];

  /* 1. feedback: about 7 days after the latest visit, once per visit */
  if (caps.allowed.feedback && !done.has(`feedback:${lastVisit.date}`)) {
    const due = addDays(lastVisit.date, CAPS.feedbackAfterDays);
    const late = daysBetween(due, today);
    const services = lastVisit.categories.filter(isNamedService);
    if (late >= 0 && late <= WINDOWS.feedbackLateDays && services.length) {
      return { candidate: { kind: 'feedback', services, visitDate: lastVisit.date, dueDate: due }, skipped: null };
    }
  }

  /* 2. recall: one combined message per visit, timed to whichever of its services is due first */
  if (caps.allowed.recall) {
    const groups = new Map(); // last-visit date -> the cyclic services whose latest visit it is
    for (const t of timeline) {
      if (!t.due || t.lapsed) continue;
      if (daysBetween(t.last, today) > WINDOWS.lapsedMaxDays) continue;
      (groups.get(t.last) || groups.set(t.last, []).get(t.last)).push(t);
    }
    const ready = [...groups.entries()]
      .map(([visitDate, items]) => ({ visitDate, items, due: items.reduce((m, t) => (t.due < m ? t.due : m), items[0].due) }))
      .filter((g) => g.due <= today && !done.has(`recall:${g.visitDate}`))
      .sort((a, b) => a.due.localeCompare(b.due));
    if (ready.length) {
      const g = ready[0];
      return {
        candidate: { kind: 'recall', services: g.items.map((t) => t.category), visitDate: g.visitDate, dueDate: g.due, detail: g.items },
        skipped: null
      };
    }
  }

  /* 3. lapsed-service check-in: taken once, not repeated for more than 2 x its cycle */
  if (caps.allowed.checkin) {
    const lapsed = timeline
      .filter((t) => t.lapsed && daysBetween(t.last, today) <= WINDOWS.lapsedMaxDays)
      .sort((a, b) => b.last.localeCompare(a.last));
    const newest = lapsed[0];
    if (newest && !done.has(`checkin:${newest.last}`)) {
      const picked = lapsed.slice(0, 2);
      return {
        candidate: {
          kind: 'checkin',
          services: picked.map((t) => t.category),
          visitDate: newest.last,
          dueDate: addDays(newest.last, CAPS.lapsedMultiplier * newest.cycle),
          detail: picked
        },
        skipped: null
      };
    }
  }

  /* 4. offer: suited to what they have had, or to someone lapsed on everything */
  if (caps.allowed.offer && offers.length) {
    const cyclic = timeline.filter((t) => t.cycle);
    const lapsedOnEverything = cyclic.length > 0 && cyclic.every((t) => t.daysSince > CAPS.lapsedMultiplier * t.cycle);
    const scored = offers
      .filter((o) => !offersSent.has(o.id))
      .map((o) => ({ offer: o, overlap: (o.suitable_services || []).filter((s) => named.includes(s)) }))
      .filter((x) => x.overlap.length > 0 || lapsedOnEverything)
      .sort((a, b) => b.overlap.length - a.overlap.length || a.offer.id - b.offer.id);
    if (scored.length) {
      const { offer, overlap } = scored[0];
      return {
        candidate: {
          kind: 'offer',
          services: overlap.length ? overlap : named.slice(-2),
          visitDate: profile.lastVisit,
          dueDate: today,
          offerId: offer.id,
          lapsedOnEverything
        },
        skipped: null
      };
    }
  }

  return { candidate: null, skipped: 'nothing due' };
}

/** Feedback first (customers are waiting on it), then recalls and check-ins oldest-due first, offers last. */
const PRIORITY = { feedback: 0, recall: 1, checkin: 2, offer: 3 };
export const byPriority = (a, b) =>
  PRIORITY[a.kind] - PRIORITY[b.kind] || String(a.dueDate).localeCompare(String(b.dueDate)) || a.mobile.localeCompare(b.mobile);
