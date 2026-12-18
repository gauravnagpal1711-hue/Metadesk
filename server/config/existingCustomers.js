/**
 * Existing Customers — every tunable in one place.
 *
 *  SERVICE_MAP   free-text service names -> category. Edit the keyword lists to teach it new spellings.
 *  DEFAULT_CYCLES  days between visits per service (the owner can change them in the app; saved in settings).
 *  CAPS / WINDOWS  the hard rules. These are deliberately NOT editable from the app or by the learning loop.
 *  TEMPLATES       approved WhatsApp template names for customers outside the 24-hour window.
 */

/* ---------- the sheet ---------- */

export const SHEET = {
  spreadsheetId: process.env.EC_SHEET_ID || '1qccu-cvS5THFtTMfKNl_SZvzMpmO9BOdoVe9S6yIr9Q',
  tab: process.env.EC_SHEET_TAB || 'Form Responses 1',
  // A..G only; H..O are helper columns we ignore.
  range: 'A:G',
  cacheMs: 5 * 60 * 1000
};

/* ---------- service normalisation ---------- */

/**
 * Order does not matter: every category whose keyword appears (at the START of a word) in a part of the
 * visit is matched. Keywords are lower-case. "wx" only matches a word that begins "wx", so it cannot
 * fire inside another word; "cut" matches "cut" and "cutting" but not "haircut" (which has its own keyword).
 */
export const SERVICE_MAP = {
  threading: ['thread', 'threadwork', 'threading', 'treding', 'tredding', 'trading', 'upper lips', 'upperlips', 'uperlips', 'uprlips', 'upr lip'],
  wax: ['wax', 'waxing', 'wex', 'wx', 'face wax', 'facewax', 'arms wax', 'chin wax', 'full arms wx'],
  facial: ['facial'],
  bleach: ['bleach'],
  pedicure: ['pedicure', 'pedi'],
  'hair spa': ['hair spa', 'hairspa'],
  colour: ['colour', 'color'],
  cleanup: ['cleanup', 'clean up'],
  haircut: ['haircut', 'hair cut', 'cut', 'cutting'],
  'hair wash': ['hair wash', 'hairwash', 'head wash', 'headwash', 'wash'],
  makeup: ['makeup', 'pre bridal']
};

/** A bundle. Split on the other keywords where possible; a bare "pkg" stays a package. */
export const PACKAGE_KEYWORDS = ['pkg', 'pkge', 'package'];

/** Separators between services inside one visit. */
export const SPLIT_PATTERN = /[,&/+]|\band\b/i;

export const OTHER = 'other';
export const PACKAGE = 'package';

export const CATEGORIES = [...Object.keys(SERVICE_MAP), PACKAGE, OTHER];

/* ---------- cycles (days) ---------- */

export const DEFAULT_CYCLES = {
  threading: 30,
  wax: 30,
  facial: 45,
  bleach: 60,
  pedicure: 60,
  'hair spa': 30
};

/* ---------- hard rules ---------- */

export const CAPS = Object.freeze({
  feedbackAfterDays: 7,        // feedback goes out about a week after a visit
  contactGapDays: 14,          // one feedback / recall / check-in per customer per 14 days
  offerGapDays: 15,            // one offer per customer per 15 days (counted separately)
  unansweredLimit: 2,          // this many unanswered messages in a row...
  pauseDays: 60,               // ...pauses the customer for this long
  skipIfVisitedWithinDays: 7,  // never message someone who was just in
  lapsedMultiplier: 2,         // "lapsed" = a once-taken service not repeated after 2 x its cycle
  successMultiplier: 2         // a message succeeded if the next visit lands within 2 x the cycle
});

/** Scope limits for a run (not rules about customers; they keep the queue and the AI bill sane). */
export const WINDOWS = Object.freeze({
  feedbackLateDays: 10,   // a feedback request older than this after its due date is no longer sent
  lapsedMaxDays: 540,     // do not chase a once-taken service older than this
  minVisitsForMedian: 2,  // the customer's own rhythm needs at least this many visits of the service
  defaultSuccessCycle: 60,// success window base for messages with no cyclic service (offers)
  maxDraftsPerRun: 25
});

/* ---------- messages ---------- */

export const KINDS = ['feedback', 'recall', 'checkin', 'offer'];

/** Message types that share the 14-day limit. Offers have their own 15-day limit. */
export const CONTACT_KINDS = ['feedback', 'recall', 'checkin'];

/**
 * Style variants the learning loop ranks. Only the *wording* varies: the caps, cycles and opt-outs never do.
 */
export const STYLE_VARIANTS = {
  warm_short: 'Very short and warm, two sentences at most, like a quick note from a friend.',
  question_first: 'Open with one easy question about them or their last visit, then one soft line.',
  benefit_led: 'Mention in one line what the service does for them (its benefit), then a gentle question.',
  casual_chatty: 'Relaxed and chatty, as if continuing an old conversation. One small emoji at most.'
};

/** Short plain-language benefits; the model may add general knowledge but should not make medical claims. */
export const SERVICE_BENEFITS = {
  threading: 'shapes the eyebrows and upper lip cleanly and precisely, with no chemicals on the skin',
  wax: 'removes hair from the root so skin stays smooth for weeks',
  facial: 'deep-cleans and nourishes the skin; a hydra facial hydrates and gives a fresh glow',
  bleach: 'lightens fine facial hair and evens out the look of the skin',
  pedicure: 'softens and cares for feet and nails, and relaxes tired feet',
  'hair spa': 'deeply conditions hair, adds shine and softness, and calms dryness and frizz',
  colour: 'refreshes the look with colour, with proper care to keep hair healthy',
  cleanup: 'a quick, light cleansing that removes dirt and dullness',
  haircut: 'a fresh shape that is easy to manage',
  'hair wash': 'a relaxing wash and blow-dry for clean, fresh hair',
  makeup: 'a polished look for a special occasion',
  package: 'a combined set of services, planned together'
};

/**
 * Approved WhatsApp template names, by message kind, for customers who have not written in the last 24 hours.
 * Create and approve these in Meta Business Manager, then set the env vars (or edit the defaults here).
 * Body variables, in order: {{1}} first name, {{2}} service(s). Offer templates should carry an IMAGE header.
 */
export const TEMPLATES = {
  language: process.env.EC_TEMPLATE_LANGUAGE || 'en',
  names: {
    feedback: process.env.EC_TEMPLATE_FEEDBACK || '',
    recall: process.env.EC_TEMPLATE_RECALL || '',
    checkin: process.env.EC_TEMPLATE_CHECKIN || '',
    offer: process.env.EC_TEMPLATE_OFFER || ''
  }
};

export const OFFERS = Object.freeze({
  minActive: 4,
  maxActive: 5,
  maxImageBytes: 5 * 1024 * 1024, // WhatsApp's image limit
  imageTypes: ['image/jpeg', 'image/png', 'image/webp']
});
