/**
 * Reads the customer visit sheet live through the Google Sheets API with a service account.
 * No new dependencies: the JWT is signed with jsonwebtoken (already installed) and the API is plain fetch.
 *
 * Credentials: GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON, else GOOGLE_SERVICE_ACCOUNT_JSON — raw JSON or base64.
 * (The second name is also what the Vertex AI creative generator uses, for a different service account;
 * use the first name if both features are on the same server.)
 */
import jwt from 'jsonwebtoken';
import { SHEET } from '../../config/existingCustomers.js';
import { normaliseServices } from './serviceNormaliser.js';

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';
const fail = (status, message) => Object.assign(new Error(message), { status });

/* ---------- credentials ---------- */

export function parseCredentials(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  let json;
  try {
    json = JSON.parse(text.startsWith('{') ? text : Buffer.from(text, 'base64').toString('utf8'));
  } catch {
    throw fail(500, 'The Google service account env var is not valid JSON (raw or base64).');
  }
  if (!json.client_email || !json.private_key) throw fail(500, 'The Google service account JSON has no client_email / private_key.');
  return { clientEmail: json.client_email, privateKey: json.private_key, tokenUri: json.token_uri || 'https://oauth2.googleapis.com/token' };
}

const credentialsRaw = () => process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '';
export const sheetConfigured = () => !!credentialsRaw().trim();

let token = null; // { value, expiresAt }

async function accessToken() {
  if (token && token.expiresAt - Date.now() > 60_000) return token.value;
  const creds = parseCredentials(credentialsRaw());
  if (!creds) throw fail(400, 'Add GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON to read the customer sheet.');
  const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign(
    { iss: creds.clientEmail, scope: SCOPE, aud: creds.tokenUri, iat: now, exp: now + 3600 },
    creds.privateKey,
    { algorithm: 'RS256' }
  );
  const res = await fetch(creds.tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion })
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) throw fail(502, `Google rejected the service account: ${json.error_description || json.error || res.status}`);
  token = { value: json.access_token, expiresAt: Date.now() + (json.expires_in || 3600) * 1000 };
  return token.value;
}

/* ---------- parsing (pure) ---------- */

/** M/D/YYYY H:MM:SS -> { date: 'YYYY-MM-DD', ts: ISO-ish string } or null. */
export function parseTimestamp(text) {
  const m = String(text ?? '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  const [month, day, year] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  const p = (n) => String(n).padStart(2, '0');
  const time = `${p(m[4] || 0)}:${m[5] || '00'}:${m[6] || '00'}`;
  return { date: `${year}-${p(month)}-${p(day)}`, time };
}

/** Last 10 digits of an Indian mobile ("98765 43210", "+91 98765 43210", "919876543210"); null if it is not one. */
export function normaliseMobile(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.length < 10) return null;
  const last10 = digits.slice(-10);
  return /^[6-9]/.test(last10) ? last10 : null;
}

const norm = (s) => String(s ?? '').trim().toLowerCase();

function columnIndexes(header = []) {
  const find = (re, fallback) => {
    const i = header.findIndex((h) => re.test(norm(h)));
    return i >= 0 ? i : fallback;
  };
  return {
    timestamp: find(/^timestamp/, 0),
    name: find(/^name/, 1),
    mobile: find(/^mobile/, 2),
    type: find(/^customer type/, 3),
    card: find(/^card/, 4),
    service: find(/^service/, 5),
    amount: find(/^billing/, 6)
  };
}

/**
 * @param {string[][]} values  the sheet's rows, header first
 * @returns {{ visits: object[], stats: object, unmapped: Map<string, number> }}
 */
export function parseRows(values) {
  const [header = [], ...rows] = values || [];
  const col = columnIndexes(header);
  const visits = [];
  const unmapped = new Map();
  const stats = { rows: rows.length, withMobile: 0, noMobile: 0, badDate: 0, visits: 0 };

  for (const row of rows) {
    if (!row || row.every((c) => !String(c ?? '').trim())) { stats.rows--; continue; }
    const mobile = normaliseMobile(row[col.mobile]);
    if (!mobile) { stats.noMobile++; continue; }
    stats.withMobile++;
    const when = parseTimestamp(row[col.timestamp]);
    if (!when) { stats.badDate++; continue; }
    const serviceText = String(row[col.service] ?? '').trim();
    const { categories, unknown, hasPackage } = normaliseServices(serviceText);
    for (const u of unknown) unmapped.set(u.toLowerCase(), (unmapped.get(u.toLowerCase()) || 0) + 1);
    const amount = Number(String(row[col.amount] ?? '').replace(/[^\d.]/g, ''));
    visits.push({
      mobile,
      name: String(row[col.name] ?? '').trim(),
      date: when.date,
      time: when.time,
      customerType: String(row[col.type] ?? '').trim(),
      card: /^y/i.test(String(row[col.card] ?? '').trim()),
      serviceText,
      categories,
      hasPackage,
      amount: Number.isFinite(amount) && amount > 0 ? amount : null
    });
  }
  stats.visits = visits.length;
  return { visits, stats, unmapped };
}

/* ---------- live read, cached ---------- */

let cache = null;     // { at, data }
let inflight = null;

async function fetchValues() {
  const bearer = await accessToken();
  const range = encodeURIComponent(`'${SHEET.tab}'!${SHEET.range}`);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${SHEET.spreadsheetId}/values/${range}?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${bearer}` } });
  const json = await res.json().catch(() => ({}));
  if (res.status === 403 || res.status === 404) {
    throw fail(502, `The service account cannot open the sheet (${json?.error?.message || res.status}). Share it with the service account as Viewer.`);
  }
  if (!res.ok) throw fail(502, `Google Sheets error: ${json?.error?.message || res.status}`);
  return json.values || [];
}

/** Visits from the sheet, re-read at most every 5 minutes. force: true skips the cache. */
export async function loadSheet({ force = false } = {}) {
  if (!force && cache && Date.now() - cache.at < SHEET.cacheMs) return cache.data;
  inflight ||= (async () => {
    try {
      const parsed = parseRows(await fetchValues());
      const data = { ...parsed, fetchedAt: new Date().toISOString(), stale: false };
      cache = { at: Date.now(), data };
      if (parsed.unmapped.size) {
        const top = [...parsed.unmapped].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([t, n]) => `"${t}"×${n}`).join(', ');
        console.warn(`[existing-customers] ${parsed.unmapped.size} unmapped service text(s) kept as "other": ${top}`);
      }
      return data;
    } catch (e) {
      if (cache) return { ...cache.data, stale: true, staleReason: e.message }; // serve the last good read
      throw e;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** Tests inject a parsed sheet instead of calling Google. */
export function _setCacheForTests(data) { cache = data ? { at: Date.now(), data } : null; }
