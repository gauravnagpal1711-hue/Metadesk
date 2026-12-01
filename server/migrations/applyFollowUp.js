import fs from 'node:fs';
import { q } from '../db.js';

/** Creates the follow-up tables. Idempotent; runs after initDb() on every boot. */
export async function applyFollowUpMigration() {
  await q(fs.readFileSync(new URL('./add_followup_feature.sql', import.meta.url), 'utf8'));
}
