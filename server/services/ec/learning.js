/**
 * The learning loop. It only ever decides WHICH WORDING to try next. The caps, cycles and opt-outs are
 * fixed rules and nothing in here can change them.
 */
import { CAPS, WINDOWS, STYLE_VARIANTS, DEFAULT_CYCLES } from '../../config/existingCustomers.js';
import { daysBetween } from './engine.js';

/** The cycle that sets a message's success window: the shortest cycle among its services, else a default. */
export function successCycle(services, cycles = DEFAULT_CYCLES) {
  const known = (services || []).map((s) => Number(cycles[s])).filter((n) => n > 0);
  return known.length ? Math.min(...known) : WINDOWS.defaultSuccessCycle;
}

/**
 * success   the customer's next visit appears within 2 x the cycle of the message
 * no_response  that window has passed without one
 * null      still waiting
 * @param {string} sentDate    'YYYY-MM-DD'
 * @param {string[]} visitDates the customer's visit dates
 */
export function resolveOutcome({ sentDate, cycle, visitDates, today }) {
  const window = CAPS.successMultiplier * cycle;
  const next = [...visitDates].sort().find((d) => d > sentDate);
  if (next && daysBetween(sentDate, next) <= window) return { outcome: 'success', visitDate: next };
  if (daysBetween(sentDate, today) > window) return { outcome: 'no_response', visitDate: null };
  return null;
}

/** Smoothed so one lucky reply does not crown a variant. */
export function variantScore({ sent = 0, replied = 0, decided = 0, rebooked = 0 }) {
  const reply = (replied + 0.25 * 4) / (sent + 4);
  const rebook = (rebooked + 0.2 * 4) / (decided + 4);
  return 0.4 * reply + 0.6 * rebook;
}

/**
 * @param {Array<{variant:string, sent:number, replied:number, decided:number, rebooked:number}>} stats
 * @returns {string[]} every known variant, best first
 */
export function rankVariants(stats = []) {
  const by = new Map(stats.map((s) => [s.variant, s]));
  return Object.keys(STYLE_VARIANTS)
    .map((variant) => ({ variant, score: variantScore(by.get(variant) || {}) }))
    .sort((a, b) => b.score - a.score || a.variant.localeCompare(b.variant))
    .map((x) => x.variant);
}

/**
 * The best-ranked variant most of the time; one in five drafts tries the least-used one so the loop can
 * keep learning instead of locking in an early winner.
 */
export function pickVariant(stats = [], { rng = Math.random, epsilon = 0.2 } = {}) {
  const ranked = rankVariants(stats);
  if (rng() >= epsilon) return ranked[0];
  const sent = new Map(stats.map((s) => [s.variant, s.sent || 0]));
  return [...ranked].sort((a, b) => (sent.get(a) || 0) - (sent.get(b) || 0))[0];
}
