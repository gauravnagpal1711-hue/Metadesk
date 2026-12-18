/** Offers: add, edit, deactivate, with one picture each. Every query is scoped to the user. */
import { q } from '../../db.js';
import { CATEGORIES, OFFERS, OTHER, PACKAGE } from '../../config/existingCustomers.js';
import { parseDataUrl } from '../media.js';

const fail = (status, message) => Object.assign(new Error(message), { status });

/** Services an offer can be suited to. */
export const OFFER_SERVICES = CATEGORIES.filter((c) => c !== OTHER && c !== PACKAGE);

const COLUMNS = `o.id, o.title, o.description, o.price::float8 AS price, o.suitable_services, o.is_active, o.created_at, o.updated_at,
  (SELECT i.id FROM ec_offer_images i WHERE i.offer_id = o.id ORDER BY i.id DESC LIMIT 1) AS image_id`;

const shape = (r) => ({
  ...r,
  has_image: r.image_id != null,
  image_url: r.image_id != null ? `/api/existing-customers/offers/${r.id}/image?v=${r.image_id}` : null
});

export async function listOffers(userId) {
  const { rows } = await q(`SELECT ${COLUMNS} FROM ec_offers o WHERE o.user_id = $1 ORDER BY o.is_active DESC, o.id DESC`, [userId]);
  const offers = rows.map(shape);
  const active = offers.filter((o) => o.is_active).length;
  return {
    offers,
    active,
    min: OFFERS.minActive,
    max: OFFERS.maxActive,
    notice: active < OFFERS.minActive ? `Keep ${OFFERS.minActive}–${OFFERS.maxActive} offers active; ${active} ${active === 1 ? 'is' : 'are'} active now.` : null
  };
}

/** The offers the draft generator may use. */
export async function activeOffers(userId) {
  const { rows } = await q(`SELECT ${COLUMNS} FROM ec_offers o WHERE o.user_id = $1 AND o.is_active ORDER BY o.id`, [userId]);
  return rows.map(shape);
}

export async function getOffer(userId, id) {
  const { rows } = await q(`SELECT ${COLUMNS} FROM ec_offers o WHERE o.id = $1 AND o.user_id = $2`, [id, userId]);
  return rows[0] ? shape(rows[0]) : null;
}

function clean(body, current = {}) {
  const pick = (k) => (body[k] === undefined ? current[k] : body[k]);
  const title = String(pick('title') ?? '').trim().slice(0, 120);
  if (!title) throw fail(400, 'Give the offer a title.');
  const rawPrice = pick('price');
  let price = null;
  if (rawPrice !== null && rawPrice !== '' && rawPrice !== undefined) {
    price = Number(rawPrice);
    if (!Number.isFinite(price) || price < 0 || price > 10_000_000) throw fail(400, 'Price must be a number, 0 or more.');
  }
  const services = [...new Set(pick('suitable_services') || [])];
  const bad = services.find((s) => !OFFER_SERVICES.includes(s));
  if (bad) throw fail(400, `"${bad}" is not a service category.`);
  return {
    title,
    description: String(pick('description') ?? '').trim().slice(0, 600) || null,
    price,
    suitable_services: services,
    is_active: pick('is_active') === undefined ? true : !!pick('is_active')
  };
}

async function assertRoomToActivate(userId, excludeId) {
  const { rows } = await q('SELECT count(*)::int AS n FROM ec_offers WHERE user_id = $1 AND is_active AND id <> $2', [userId, excludeId || 0]);
  if (rows[0].n >= OFFERS.maxActive) throw fail(409, `Only ${OFFERS.maxActive} offers can be active at a time. Deactivate one first.`);
}

export async function createOffer(userId, body) {
  const f = clean(body || {});
  if (f.is_active) await assertRoomToActivate(userId);
  const { rows } = await q(
    `INSERT INTO ec_offers (user_id, title, description, price, suitable_services, is_active) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [userId, f.title, f.description, f.price, f.suitable_services, f.is_active]
  );
  return getOffer(userId, rows[0].id);
}

export async function updateOffer(userId, id, body) {
  const current = await getOffer(userId, id);
  if (!current) throw fail(404, 'Offer not found.');
  const f = clean(body || {}, current);
  if (f.is_active && !current.is_active) await assertRoomToActivate(userId, id);
  await q(
    `UPDATE ec_offers SET title=$3, description=$4, price=$5, suitable_services=$6, is_active=$7, updated_at=now() WHERE id=$1 AND user_id=$2`,
    [id, userId, f.title, f.description, f.price, f.suitable_services, f.is_active]
  );
  return getOffer(userId, id);
}

/** Replaces the offer's picture. imageData is a base64 data URL (JPEG, PNG or WebP, up to 5 MB). */
export async function setOfferImage(userId, id, imageData) {
  if (!(await getOffer(userId, id))) throw fail(404, 'Offer not found.');
  let parsed;
  try {
    parsed = parseDataUrl(imageData);
  } catch {
    throw fail(400, 'Send the picture as a base64 data URL.');
  }
  if (!OFFERS.imageTypes.includes(parsed.mime)) throw fail(400, 'The picture must be a JPEG, PNG or WebP image.');
  if (parsed.buffer.length > OFFERS.maxImageBytes) throw fail(400, 'The picture must be 5 MB or smaller (WhatsApp\'s limit).');
  await q('DELETE FROM ec_offer_images WHERE offer_id = $1 AND user_id = $2', [id, userId]);
  await q(
    'INSERT INTO ec_offer_images (offer_id, user_id, mime, data, size_bytes) VALUES ($1,$2,$3,$4,$5)',
    [id, userId, parsed.mime, imageData, parsed.buffer.length]
  );
  await q('UPDATE ec_offers SET updated_at = now() WHERE id = $1 AND user_id = $2', [id, userId]);
  return getOffer(userId, id);
}

/** { mime, data (data URL) } or null. */
export async function getOfferImage(userId, id) {
  const { rows } = await q(
    'SELECT mime, data FROM ec_offer_images WHERE offer_id = $1 AND user_id = $2 ORDER BY id DESC LIMIT 1',
    [id, userId]
  );
  return rows[0] || null;
}
