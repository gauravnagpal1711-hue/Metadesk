import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildProfiles, serviceTimeline, nextDue, evaluateCaps, planForCustomer, median, addDays, daysBetween, istDate
} from '../../services/ec/engine.js';
import { DEFAULT_CYCLES } from '../../config/existingCustomers.js';
import { resolveOutcome, rankVariants, pickVariant, successCycle } from '../../services/ec/learning.js';

const cycles = { ...DEFAULT_CYCLES };
const visit = (date, categories, mobile = '9876543210') => ({ mobile, name: 'Asha Rao', date, categories, serviceText: categories.join(', '), card: false, amount: null });
const profileOf = (visits) => buildProfiles(visits).values().next().value;
const timeline = (visits, today) => serviceTimeline(profileOf(visits), cycles, today);
const one = (visits, today, cat) => timeline(visits, today).find((t) => t.category === cat);

/* ---------- days & medians ---------- */

test('day arithmetic and the India date', () => {
  assert.equal(addDays('2026-12-30', 3), '2027-01-02');
  assert.equal(daysBetween('2026-12-01', '2026-12-18'), 17);
  assert.equal(istDate(new Date('2026-12-17T20:00:00Z')), '2026-12-18'); // 01:30 IST next day
  assert.equal(median([10, 30, 20]), 20);
  assert.equal(median([10, 20]), 15);
  assert.equal(median([]), null);
});

/* ---------- due dates ---------- */

test('one visit of a service: due = last visit + the service cycle', () => {
  const t = one([visit('2026-10-01', ['threading'])], '2026-12-18', 'threading');
  assert.equal(t.due, '2026-10-31');
  assert.equal(t.basis, 'cycle');
  assert.equal(t.medianGap, null);
});

test('two or more visits: due = last visit + the customer\'s own median gap', () => {
  // gaps 40, 50, 60 -> median 50 (above the 30-day cycle)
  const v = ['2026-01-01', '2026-02-10', '2026-04-01', '2026-05-31'].map((d) => visit(d, ['threading']));
  const t = one(v, '2026-12-18', 'threading');
  assert.equal(t.medianGap, 50);
  assert.equal(t.due, addDays('2026-05-31', 50));
  assert.equal(t.basis, 'median');
});

test('the cycle is a floor: a customer who comes more often is still only recalled once the cycle is up', () => {
  // she comes every 20 days, but threading's cycle is 30
  const v = ['2026-09-01', '2026-09-21', '2026-10-11'].map((d) => visit(d, ['threading']));
  const t = one(v, '2026-12-18', 'threading');
  assert.equal(t.medianGap, 20);
  assert.equal(t.gap, 30);
  assert.equal(t.due, '2026-11-10');
  assert.equal(t.basis, 'cycle-floor');
});

test('exactly two visits are enough for the median', () => {
  const v = ['2026-06-01', '2026-08-15'].map((d) => visit(d, ['facial'])); // 75-day gap, cycle 45
  const t = one(v, '2026-12-18', 'facial');
  assert.equal(t.medianGap, 75);
  assert.equal(t.due, addDays('2026-08-15', 75));
});

test('a service with no cycle has no due date (feedback and offers only)', () => {
  const t = one([visit('2026-10-01', ['haircut'])], '2026-12-18', 'haircut');
  assert.equal(t.due, null);
  assert.equal(t.cycle, null);
});

test('a cycle edited in settings is used', () => {
  const p = profileOf([visit('2026-10-01', ['threading'])]);
  const t = serviceTimeline(p, { ...cycles, threading: 21 }, '2026-12-18')[0];
  assert.equal(t.due, '2026-10-22');
});

test('visits on the same day are one visit with the services merged', () => {
  const p = profileOf([visit('2026-10-01', ['threading']), visit('2026-10-01', ['wax'])]);
  assert.equal(p.visits.length, 1);
  assert.deepEqual(p.visits[0].categories, ['threading', 'wax']);
});

test('nextDue picks the soonest', () => {
  const tl = timeline([visit('2026-10-01', ['threading', 'facial'])], '2026-12-18');
  assert.equal(nextDue(tl).category, 'threading'); // 30 days beats 45
});

test('lapsed: taken once and not repeated for more than 2 x the cycle', () => {
  // hair spa, cycle 30 -> lapsed after 60 days
  assert.equal(one([visit('2026-10-19', ['hair spa'])], '2026-12-18', 'hair spa').lapsed, false); // exactly 60 days
  assert.equal(one([visit('2026-10-18', ['hair spa'])], '2026-12-18', 'hair spa').lapsed, true); // 61 days
  // taken twice is not "once"
  const twice = ['2026-01-01', '2026-02-01'].map((d) => visit(d, ['hair spa']));
  assert.equal(one(twice, '2026-12-18', 'hair spa').lapsed, false);
});

/* ---------- caps ---------- */

const sent = (date, kind, answered = false) => ({ sentAt: new Date(`${date}T06:00:00Z`), kind, answered });
const caps = (over = {}) => evaluateCaps({ today: '2026-12-18', lastVisit: '2026-10-01', optedOut: false, sent: [], ...over });

test('no history: everything is allowed', () => {
  assert.deepEqual(caps().allowed, { feedback: true, recall: true, checkin: true, offer: true });
});

test('14-day limit on feedback, recall and check-in', () => {
  assert.equal(caps({ sent: [sent('2026-12-05', 'recall', true)] }).allowed.recall, false); // 13 days ago
  assert.equal(caps({ sent: [sent('2026-12-04', 'recall', true)] }).allowed.recall, true); // 14 days ago
  const c = caps({ sent: [sent('2026-12-10', 'feedback', true)] });
  assert.equal(c.allowed.feedback, false);
  assert.equal(c.allowed.checkin, false); // the limit is shared across the three kinds
  assert.equal(c.allowed.offer, true); // offers are counted separately
});

test('15-day limit on offers, counted separately from the 14-day limit', () => {
  assert.equal(caps({ sent: [sent('2026-12-04', 'offer', true)] }).allowed.offer, false); // 14 days ago
  assert.equal(caps({ sent: [sent('2026-12-03', 'offer', true)] }).allowed.offer, true); // 15 days ago
  const c = caps({ sent: [sent('2026-12-10', 'offer', true)] });
  assert.equal(c.allowed.recall, true); // an offer does not use up the 14-day limit
});

test('two unanswered messages in a row pause the customer for 60 days', () => {
  const c = caps({ sent: [sent('2026-11-01', 'recall'), sent('2026-11-20', 'offer')] });
  assert.equal(c.unanswered, 2);
  assert.equal(c.pausedUntil, '2027-01-19'); // 60 days after the second
  assert.ok(Object.values(c.allowed).every((a) => !a));
});

test('one unanswered message does not pause', () => {
  const c = caps({ sent: [sent('2026-11-01', 'recall')] });
  assert.equal(c.unanswered, 1);
  assert.equal(c.pausedUntil, null);
});

test('a reply breaks the run, so the count starts again', () => {
  const c = caps({ sent: [sent('2026-10-20', 'recall'), sent('2026-11-01', 'checkin', true), sent('2026-11-20', 'offer')] });
  assert.equal(c.unanswered, 1);
  assert.equal(c.pausedUntil, null);
});

test('the pause ends after 60 days instead of renewing itself', () => {
  const c = evaluateCaps({
    today: '2027-01-20', lastVisit: '2026-10-01', optedOut: false,
    sent: [sent('2026-11-01', 'recall'), sent('2026-11-20', 'offer')]
  });
  assert.equal(c.pausedUntil, null);
  assert.equal(c.allowed.recall, true);
});

test('visited in the last 7 days: skipped (a visit exactly 7 days ago is fine)', () => {
  assert.equal(caps({ lastVisit: '2026-12-12' }).allowed.recall, false); // 6 days
  assert.match(caps({ lastVisit: '2026-12-12' }).reasons.recall, /visited 6 day/);
  assert.equal(caps({ lastVisit: '2026-12-11' }).allowed.feedback, true); // 7 days
});

test('opted-out customers never get anything', () => {
  const c = caps({ optedOut: true });
  assert.ok(Object.values(c.allowed).every((a) => !a));
  assert.equal(c.reasons.offer, 'opted out');
});

/* ---------- planning ---------- */

const plan = (visits, extra = {}) => {
  const profile = profileOf(visits);
  const today = extra.today || '2026-12-18';
  return planForCustomer({
    profile, cycles, today, caps: caps({ lastVisit: profile.lastVisit, today, ...(extra.capsOver || {}) }),
    done: extra.done, offers: extra.offers, offersSent: extra.offersSent
  });
};

test('feedback goes out about 7 days after the visit, once per visit', () => {
  const v = [visit('2026-12-11', ['facial'])];
  const r = plan(v);
  assert.equal(r.candidate.kind, 'feedback');
  assert.equal(r.candidate.dueDate, '2026-12-18');
  assert.equal(plan(v, { done: new Set(['feedback:2026-12-11']) }).candidate, null);
  assert.equal(plan([visit('2026-12-13', ['facial'])]).candidate, null); // only 5 days: not yet
  assert.equal(plan([visit('2026-11-25', ['facial'])]).candidate, null); // 23 days: the feedback window has passed, recall (45 days) is not due
});

test('a visit with several services gets ONE combined recall, timed to the first due', () => {
  // threading (30) is due 2026-11-01; facial (45) is due 2026-11-15; today is past both
  const r = plan([visit('2026-10-02', ['threading', 'facial', 'haircut'])], { today: '2026-11-20' });
  assert.equal(r.candidate.kind, 'recall');
  assert.deepEqual(r.candidate.services, ['threading', 'facial']); // haircut has no cycle
  assert.equal(r.candidate.dueDate, '2026-11-01');
});

test('a recall is not sent before the first service is due', () => {
  const done = new Set(['feedback:2026-12-01']); // its feedback has gone already
  const r = plan([visit('2026-12-01', ['threading'])], { today: '2026-12-18', done }); // recall due 12-31
  assert.equal(r.candidate, null);
});

test('recall is made once per visit', () => {
  const v = [visit('2026-10-02', ['threading'])];
  assert.equal(plan(v, { today: '2026-11-20' }).candidate.kind, 'recall');
  assert.equal(plan(v, { today: '2026-11-20', done: new Set(['recall:2026-10-02']) }).candidate, null);
});

test('a service repeated many times is still recalled when overdue (only a once-taken one is "lapsed")', () => {
  const v = ['2026-05-01', '2026-06-01', '2026-07-02'].map((d) => visit(d, ['threading']));
  assert.equal(plan(v).candidate.kind, 'recall');
});

test('a lapsed once-taken service gets a check-in, not a recall', () => {
  const r = plan([visit('2026-08-01', ['hair spa'])]); // 139 days, cycle 30
  assert.equal(r.candidate.kind, 'checkin');
  assert.deepEqual(r.candidate.services, ['hair spa']);
});

test('priority: feedback, then recall, then check-in', () => {
  const r = plan([visit('2026-08-01', ['hair spa']), visit('2026-12-11', ['threading'])]);
  assert.equal(r.candidate.kind, 'feedback');
});

test('offers: matched to services they have had, never the same offer twice', () => {
  const offers = [{ id: 1, suitable_services: ['facial'] }, { id: 2, suitable_services: ['bleach'] }];
  const v = [visit('2026-11-30', ['haircut', 'facial'])]; // feedback window has passed, nothing due yet
  const r = plan(v, { offers });
  assert.equal(r.candidate.kind, 'offer');
  assert.equal(r.candidate.offerId, 1);
  assert.equal(plan(v, { offers, offersSent: new Set([1]) }).candidate, null);
});

test('an offer goes to someone lapsed on every service, whatever it is suited to', () => {
  const offers = [{ id: 7, suitable_services: ['makeup'] }];
  // threading and facial were each taken twice, so no check-in applies; their recalls have already been drafted
  const v = [visit('2026-05-01', ['threading']), visit('2026-05-31', ['threading']), visit('2026-05-02', ['facial']), visit('2026-06-20', ['facial'])];
  const done = new Set(['recall:2026-05-31', 'recall:2026-06-20']);
  const r = plan(v, { offers, done });
  assert.equal(r.candidate.kind, 'offer');
  assert.equal(r.candidate.lapsedOnEverything, true);
});

test('a blocked customer yields no candidate and a reason', () => {
  const r = plan([visit('2026-12-11', ['facial'])], { capsOver: { optedOut: true } });
  assert.equal(r.candidate, null);
  assert.equal(r.skipped, 'opted out');
});

/* ---------- learning loop ---------- */

test('success: the next visit lands within 2 x the cycle; otherwise no response', () => {
  const base = { sentDate: '2026-10-01', cycle: 30, today: '2026-12-18' };
  assert.deepEqual(resolveOutcome({ ...base, visitDates: ['2026-11-30'] }), { outcome: 'success', visitDate: '2026-11-30' }); // day 60
  assert.deepEqual(resolveOutcome({ ...base, visitDates: ['2026-12-01'] }), { outcome: 'no_response', visitDate: null }); // day 61
  assert.deepEqual(resolveOutcome({ ...base, visitDates: [] }), { outcome: 'no_response', visitDate: null });
  assert.equal(resolveOutcome({ ...base, today: '2026-11-15', visitDates: [] }), null); // still inside the window
  assert.equal(resolveOutcome({ ...base, visitDates: ['2026-09-20'] })?.outcome, 'no_response'); // a visit BEFORE the message does not count
});

test('the success window uses the shortest cycle among the services, else 60', () => {
  assert.equal(successCycle(['facial', 'threading'], cycles), 30);
  assert.equal(successCycle(['haircut'], cycles), 60);
});

test('variants are ranked by reply and rebooking rates', () => {
  const stats = [
    { variant: 'warm_short', sent: 20, replied: 2, decided: 20, rebooked: 2 },
    { variant: 'question_first', sent: 20, replied: 12, decided: 20, rebooked: 9 },
    { variant: 'benefit_led', sent: 20, replied: 6, decided: 20, rebooked: 4 }
  ];
  assert.equal(rankVariants(stats)[0], 'question_first');
  assert.equal(rankVariants(stats).at(-1), 'warm_short');
  assert.equal(pickVariant(stats, { rng: () => 0.9 }), 'question_first'); // exploit
  assert.equal(pickVariant(stats, { rng: () => 0.0 }), 'casual_chatty'); // explore the least-tried
});
