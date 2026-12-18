/**
 * Free-text "Service Taken" -> categories. Pure; the keyword map lives in config/existingCustomers.js.
 *
 * "Threading, upr lip & wex" -> ['threading', 'wax']. A part nothing matches becomes "other" and is
 * returned in `unknown` so it can be logged for review; it is never guessed.
 */
import { SERVICE_MAP, PACKAGE_KEYWORDS, SPLIT_PATTERN, OTHER, PACKAGE } from '../../config/existingCustomers.js';

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A keyword matches where a word starts; its spaces match any run of whitespace. */
const toRegex = (kw) => new RegExp(`(?:^|[^a-z0-9])${escapeRe(kw).replace(/\s+/g, '\\s+')}`, 'i');

let compiled = null;
function rules() {
  compiled ||= {
    categories: Object.entries(SERVICE_MAP).map(([category, kws]) => [category, kws.map(toRegex)]),
    packages: PACKAGE_KEYWORDS.map(toRegex)
  };
  return compiled;
}

/** Splits one visit's text into its parts on , & / + and "and". */
export function splitVisit(text) {
  return String(text ?? '')
    .split(new RegExp(SPLIT_PATTERN.source, 'gi'))
    .map((p) => p.trim())
    .filter(Boolean);
}

/** Categories found in ONE part (a part such as "pkg wax facial" can hold several). */
export function matchPart(part) {
  const { categories, packages } = rules();
  const found = categories.filter(([, res]) => res.some((re) => re.test(part))).map(([c]) => c);
  const isPackage = packages.some((re) => re.test(part));
  return { found, isPackage };
}

/**
 * @returns {{ categories: string[], unknown: string[], hasPackage: boolean }}
 *   categories is de-duplicated, in order of appearance. "package" appears only when a package
 *   could not be split into its services.
 */
export function normaliseServices(text) {
  const categories = [];
  const unknown = [];
  let hasPackage = false;
  const add = (c) => { if (!categories.includes(c)) categories.push(c); };

  for (const part of splitVisit(text)) {
    if (!/[\p{L}]/u.test(part)) continue; // "500", "-" and the like carry no service
    const { found, isPackage } = matchPart(part);
    if (isPackage) hasPackage = true;
    if (found.length) found.forEach(add);
    else if (isPackage) add(PACKAGE);
    else { add(OTHER); unknown.push(part); }
  }
  return { categories, unknown, hasPackage };
}
