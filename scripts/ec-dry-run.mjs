/**
 * Existing Customers dry run: reads the LIVE sheet and prints the drafts it WOULD create.
 * It never sends anything and never writes anything (no drafts, no log, no customer state).
 *
 *   node scripts/ec-dry-run.mjs                 # sheet only, built-in cycles, no caps history
 *   node scripts/ec-dry-run.mjs --limit 60      # show more drafts (default 25)
 *   node scripts/ec-dry-run.mjs --today 2026-12-18
 *   node scripts/ec-dry-run.mjs --mobile 9876543210
 *   node scripts/ec-dry-run.mjs --ai            # write the drafts with Claude (billed; needs ANTHROPIC_API_KEY)
 *   node scripts/ec-dry-run.mjs --json          # machine-readable
 *
 * With DATABASE_URL set it also READS opt-outs, the message log, offers, cycle settings and chat history,
 * so the caps apply as they would in the app (use --user <id>, default: the first user).
 * Credentials: GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON (or GOOGLE_SERVICE_ACCOUNT_JSON), raw JSON or base64.
 */
import 'dotenv/config';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};

const { loadSheet, sheetConfigured } = await import('../server/services/ec/sheet.js');
const { buildProfiles, istDate } = await import('../server/services/ec/engine.js');
const { planAll, emptyStore, loadStore, getEcSettings } = await import('../server/services/ec/service.js');
const { composeDraft, loadCustomerMessages } = await import('../server/services/ec/drafting.js');
const { DEFAULT_CYCLES, STYLE_VARIANTS, WINDOWS } = await import('../server/config/existingCustomers.js');

if (!sheetConfigured()) {
  console.error('No Google credentials. Set GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON (the metadesk-clients service account, raw JSON or base64).');
  process.exit(2);
}

const today = opt('today', istDate());
const limit = Number(opt('limit', WINDOWS.maxDraftsPerRun));
const useAI = flag('ai');
const only = opt('mobile', null);
const hasDb = !!process.env.DATABASE_URL && !flag('no-db');

console.error(`Reading the sheet (live)… today is ${today} (India).`);
const sheet = await loadSheet({ force: true });
const profiles = buildProfiles(sheet.visits);

let userId = null;
let cycles = { ...DEFAULT_CYCLES };
let store = emptyStore();
if (hasDb) {
  const { q } = await import('../server/db.js');
  userId = Number(opt('user', 0)) || (await q('SELECT id FROM users ORDER BY id LIMIT 1')).rows[0]?.id;
  if (userId) {
    cycles = (await getEcSettings(userId)).cycles;
    store = await loadStore(userId);
    console.error(`Database read: user ${userId}, ${store.optOut.size} opt-out(s), ${store.offers.length} active offer(s), ${[...store.log.values()].flat().length} logged message(s).`);
  }
} else {
  console.error('No DATABASE_URL: running without opt-outs, offers or message history (so no caps apply and no offers appear).');
}

let { candidates, skipped } = planAll({ profiles, cycles, today, store });
if (only) candidates = candidates.filter((c) => c.mobile === only);

const byKind = {};
for (const c of candidates) byKind[c.kind] = (byKind[c.kind] || 0) + 1;

const shown = candidates.slice(0, limit);
const out = [];
for (const c of shown) {
  const offer = c.offerId ? store.offers.find((o) => o.id === c.offerId) : null;
  const messages = useAI && userId ? await loadCustomerMessages(userId, c.mobile) : [];
  let text;
  try {
    ({ text } = await composeDraft({
      candidate: c, profile: c.profile, messages, offer, variant: Object.keys(STYLE_VARIANTS)[0], samples: [], today, useAI
    }));
  } catch (e) {
    text = `(draft failed: ${e.message})`;
  }
  out.push({
    name: c.name, mobile: c.mobile, kind: c.kind, services: c.services, due: c.dueDate, visit: c.visitDate,
    offer: offer?.title || null, text
  });
}

if (flag('json')) {
  console.log(JSON.stringify({ sheet: sheet.stats, unmapped: [...sheet.unmapped], would_create: candidates.length, by_kind: byKind, skipped, drafts: out }, null, 2));
  process.exit(0);
}

const line = '─'.repeat(72);
console.log(`\nSHEET   ${sheet.stats.rows} rows · ${sheet.stats.withMobile} with a mobile · ${sheet.stats.noMobile} without · ${sheet.stats.badDate} bad dates`);
console.log(`        ${profiles.size} customers · ${sheet.stats.visits} visits · read ${sheet.fetchedAt}`);
if (sheet.unmapped.size) {
  const top = [...sheet.unmapped].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([t, n]) => `${t} ×${n}`).join(' | ');
  console.log(`OTHER   ${sheet.unmapped.size} service text(s) matched no category (kept as "other"): ${top}`);
}
console.log(`\nWOULD CREATE ${candidates.length} draft(s): ${Object.entries(byKind).map(([k, n]) => `${n} ${k}`).join(', ') || 'none'}`);
console.log(`(a run creates at most ${WINDOWS.maxDraftsPerRun}, most urgent first; showing ${out.length})`);
console.log('\nNOT drafted, and why:');
for (const [why, n] of Object.entries(skipped).sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(`  ${String(n).padStart(5)}  ${why}`);

for (const d of out) {
  console.log(`\n${line}\n${d.kind.toUpperCase().padEnd(9)} ${d.name || '(no name)'}  ·  ${d.mobile}\n  services: ${d.services.join(', ') || '—'}   due: ${d.due}   last visit: ${d.visit}${d.offer ? `\n  offer: ${d.offer}` : ''}\n  ${useAI ? 'AI draft' : 'plain draft (use --ai for the Claude version)'}:\n  ${d.text.replace(/\n/g, '\n  ')}`);
}
console.log(`\n${line}\nDry run only: nothing was sent and nothing was saved.`);
process.exit(0);
