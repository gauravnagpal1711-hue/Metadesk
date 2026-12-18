/**
 * Sending for Existing Customers. Uses the app's existing WhatsApp connection (Cloud API first, then the
 * paired WhatsApp Web), exactly as the lead chat does. Only ever called from an explicit "Approve & send".
 *
 * WhatsApp's rule: outside the 24 hours after the customer last wrote, the Cloud API only allows an
 * approved TEMPLATE message. So a draft is flagged `needs_template` when they have not written in 24 hours,
 * and the Cloud path then sends the approved template named in config instead of free text.
 * (WhatsApp Web is a normal linked account and has no such rule.)
 */
import { q } from '../../db.js';
import { cloudConfigured, sendText, sendMedia } from '../whatsappCloud.js';
import { sendWebText, sendWebMedia, webStatus } from '../whatsappWeb.js';
import { loadWaConnection } from '../waConnection.js';
import { publish } from '../events.js';
import { parseDataUrl } from '../media.js';
import { TEMPLATES } from '../../config/existingCustomers.js';

const VERSION = process.env.META_API_VERSION || 'v21.0';
const WINDOW_MS = 24 * 3600 * 1000;

export const toWaNumber = (mobile) => `${(process.env.DEFAULT_COUNTRY_CODE || '91').replace(/\D/g, '')}${mobile}`;

/** True when the customer wrote to us in the last 24 hours (so free text is allowed on the Cloud API). */
export async function insideServiceWindow(userId, mobile, now = new Date()) {
  const { rows } = await q(
    `SELECT max(m.created_at) AS last_in
     FROM messages m JOIN leads l ON l.id = m.lead_id AND l.user_id = m.user_id
     WHERE m.user_id = $1 AND m.direction = 'in' AND m.deleted_at IS NULL
       AND right(regexp_replace(coalesce(l.phone, ''), '\\D', '', 'g'), 10) = $2`,
    [userId, mobile]
  );
  const last = rows[0]?.last_in;
  return !!last && now - new Date(last) < WINDOW_MS;
}

/** Customer's first name, for the template's {{1}}. */
const first = (name) => String(name || '').trim().split(/\s+/)[0] || 'there';

/**
 * Cloud API template message. The text of an approved template is fixed on Meta's side, so the draft
 * text is NOT what is sent: only {{1}} (first name) and {{2}} (the service names) are filled in.
 * An offer template is expected to have an IMAGE header; the offer picture is uploaded and attached.
 */
export async function sendCloudTemplate(cfg, to, { name, language = TEMPLATES.language, firstName, services, image }) {
  if (!cloudConfigured(cfg)) throw new Error('WhatsApp Cloud API is not connected.');
  const headers = { Authorization: `Bearer ${cfg.token}` };
  const components = [];

  if (image) {
    const { mime, buffer } = parseDataUrl(image);
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mime);
    form.append('file', new Blob([buffer], { type: mime }), `offer.${mime.split('/')[1] || 'jpg'}`);
    const up = await fetch(`https://graph.facebook.com/${VERSION}/${cfg.phoneNumberId}/media`, { method: 'POST', headers, body: form });
    const upJson = await up.json();
    if (!up.ok) throw new Error(upJson?.error?.message || 'WhatsApp media upload failed.');
    components.push({ type: 'header', parameters: [{ type: 'image', image: { id: upJson.id } }] });
  }
  components.push({
    type: 'body',
    parameters: [{ type: 'text', text: first(firstName) }, { type: 'text', text: services || 'your last visit' }]
  });

  const res = await fetch(`https://graph.facebook.com/${VERSION}/${cfg.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'template', template: { name, language: { code: language }, components } })
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json?.error?.message || 'WhatsApp template send failed.');
  return { id: json.messages?.[0]?.id };
}

/**
 * Sends one approved draft.
 * @returns {{ via: string, id: string, usedTemplate: boolean }}
 */
export async function sendToCustomer(userId, { mobile, name, kind, text, services = [], image = null, needsTemplate }) {
  const wa = await loadWaConnection(userId);
  const to = toWaNumber(mobile);
  const transports = [];
  const cloud = cloudConfigured(wa.cloud);
  const web = webStatus(userId).status === 'connected';

  if (cloud && needsTemplate) {
    const templateName = TEMPLATES.names[kind];
    if (templateName) {
      transports.push(['Cloud API (template)', true, () => sendCloudTemplate(wa.cloud, to, { name: templateName, firstName: name, services: services.join(', '), image })]);
    }
  } else if (cloud) {
    transports.push(['Cloud API', false, () => (image
      ? sendMedia(wa.cloud, to, { mediaData: image, caption: text })
      : sendText(wa.cloud, to, text))]);
  }
  if (web) {
    transports.push(['WhatsApp Web', false, () => (image
      ? sendWebMedia(userId, to, { mediaData: image, caption: text })
      : sendWebText(userId, to, text))]);
  }

  if (!transports.length) {
    if (cloud && needsTemplate) {
      throw new Error(`This customer has not written in 24 hours, so WhatsApp needs an approved template. Set EC_TEMPLATE_${kind.toUpperCase()} to its name.`);
    }
    throw new Error('WhatsApp is not connected');
  }

  const failures = [];
  for (const [label, usedTemplate, run] of transports) {
    try {
      const sent = await run();
      if (sent?.id) return { via: label, id: sent.id, usedTemplate };
      failures.push(`${label}: no message id returned`);
    } catch (e) {
      failures.push(`${label}: ${e.message}`);
    }
  }
  throw new Error(failures.join(' | '));
}

/** If this customer is also a lead, put the message in their chat so the history stays whole. Never throws. */
export async function mirrorIntoLeadChat(userId, mobile, { body, waId, hasImage }) {
  try {
    const { rows } = await q(
      `SELECT id FROM leads WHERE user_id = $1 AND right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10) = $2 ORDER BY id LIMIT 1`,
      [userId, mobile]
    );
    if (!rows[0]) return;
    await q(
      `INSERT INTO messages (lead_id, direction, channel, body, wa_message_id, user_id)
       SELECT $1::int, 'out', 'whatsapp', $2::text, $3::text, $4::int
       WHERE NOT EXISTS (SELECT 1 FROM messages WHERE wa_message_id = $3::text AND user_id = $4::int)`,
      [rows[0].id, hasImage ? `${body}\n[offer picture sent]` : body, waId, userId]
    );
    publish(userId, 'message', rows[0].id);
  } catch (e) {
    console.error('Could not mirror the message into the lead chat:', e.message);
  }
}
