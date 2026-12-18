import fs from 'node:fs';
import { q } from '../db.js';

/** Creates the Existing Customers tables. Idempotent; runs after initDb() on every boot. */
export async function applyExistingCustomersMigration() {
  await q(fs.readFileSync(new URL('./add_existing_customers.sql', import.meta.url), 'utf8'));
}
