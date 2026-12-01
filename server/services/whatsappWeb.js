/**
 * WhatsApp Web pairing via Baileys — per tenant. Each user pairs their own phone
 * (scan a QR) and gets their own socket. Session files live at
 * <WA_SESSION_DIR>/<userId>/.
 *
 * Baileys is an optional dependency, imported lazily, so the server still boots
 * if it isn't installed.
 *
 * Railway note: the container filesystem resets on redeploy — attach a volume and
 * point WA_SESSION_DIR at it, or every tenant re-scans after each deploy.
 */
import fs from 'node:fs';
import path from 'node:path';
import { prepareOutgoingMedia } from './media.js';

const SESSION_ROOT = process.env.WA_SESSION_DIR || '/data/wa-session';
const MAX_MEDIA_BYTES = 15 * 1024 * 1024;

/** userId -> { status, qr, me, error, sock, starting } */
const sessions = new Map();

function blankSession() {
  return { status: 'disconnected', qr: null, pairingCode: null, me: null, error: null, sock: null, starting: false };
}
function sessionFor(userId) {
  let s = sessions.get(userId);
  if (!s) { s = blankSession(); sessions.set(userId, s); }
  return s;
}
function sessionDir(userId) {
  return path.join(SESSION_ROOT, String(userId));
}

// Set once Baileys is imported — extractMessage() needs it.
let downloadMediaMessageFn = null;

// handler(userId, extracted)
let onIncoming = async () => {};
export function onWebMessage(handler) { onIncoming = handler; }

// handler(userId, batch)
let onHistory = async () => {};
export function onHistorySync(handler) { onHistory = handler; }

// handler(userId, { id, shortcut, message, keywords, deleted })
let onQuickReply = async () => {};
export function onQuickReplySync(handler) { onQuickReply = handler; }

// handler(userId, { wa_message_id, status: 'sent'|'delivered'|'read' })
let onStatusUpdate = async () => {};
export function onMessageStatus(handler) { onStatusUpdate = handler; }

// Baileys' proto.WebMessageInfo.Status enum: ERROR=0, PENDING=1, SERVER_ACK=2,
// DELIVERY_ACK=3, READ=4, PLAYED=5 (a voice note being played counts as read).
function ackToStatus(n) {
  if (n >= 4) return 'read';
  if (n === 3) return 'delivered';
  if (n === 2) return 'sent';
  return null; // PENDING/ERROR: not worth overwriting what we already show
}

export function webStatus(userId) {
  const s = sessions.get(userId) || blankSession();
  return {
    available: true,
    status: s.status,
    qr: s.qr,
    pairingCode: s.pairingCode,
    me: s.me,
    error: s.error,
    sessionDir: sessionDir(userId)
  };
}

/* ---------- message shape helpers (pure) ---------- */

function unwrapMessage(msg) {
  let current = msg;
  for (let i = 0; i < 5 && current; i++) {
    if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message;
    else if (current.viewOnceMessage?.message) current = current.viewOnceMessage.message;
    else if (current.viewOnceMessageV2?.message) current = current.viewOnceMessageV2.message;
    else if (current.viewOnceMessageV2Extension?.message) current = current.viewOnceMessageV2Extension.message;
    else if (current.documentWithCaptionMessage?.message) current = current.documentWithCaptionMessage.message;
    else break;
  }
  return current || {};
}

/** Best-effort readable text for any message type WhatsApp shows in a chat. */
function describeMessage(rawMessage) {
  const msg = unwrapMessage(rawMessage);
  const out = { body: null, subtype: 'text', buttons: [] };

  const tmpl = msg.templateMessage?.hydratedTemplate || msg.templateMessage?.hydratedFourRowTemplate;
  const inter = msg.interactiveMessage;

  if (msg.conversation) out.body = msg.conversation;
  else if (msg.extendedTextMessage?.text) out.body = msg.extendedTextMessage.text;
  else if (msg.imageMessage) { out.body = msg.imageMessage.caption || null; out.subtype = 'image'; }
  else if (msg.videoMessage) { out.body = msg.videoMessage.caption || null; out.subtype = 'video'; }
  else if (msg.documentMessage || msg.documentWithCaptionMessage) {
    out.body = msg.documentMessage?.caption || msg.documentMessage?.fileName || null; out.subtype = 'document';
  }
  else if (msg.audioMessage) { out.subtype = msg.audioMessage.ptt ? 'voice' : 'audio'; }
  else if (msg.stickerMessage) { out.subtype = 'sticker'; out.body = '(sticker)'; }
  else if (msg.locationMessage) {
    const l = msg.locationMessage;
    out.subtype = 'location';
    out.body = l.name || l.address || `📍 ${l.degreesLatitude}, ${l.degreesLongitude}`;
  }
  else if (msg.contactMessage) { out.subtype = 'contact'; out.body = `👤 ${msg.contactMessage.displayName || 'Contact'}`; }
  else if (msg.contactsArrayMessage) { out.subtype = 'contact'; out.body = `👤 ${msg.contactsArrayMessage.contacts?.length || 0} contacts`; }
  else if (tmpl) {
    out.subtype = 'template';
    out.body = tmpl.hydratedContentText || tmpl.hydratedTitleText || null;
    out.buttons = (tmpl.hydratedButtons || []).map((b) => ({
      text: b.urlButton?.displayText || b.callButton?.displayText || b.quickReplyButton?.displayText || null,
      url: b.urlButton?.url || null
    })).filter((b) => b.text);
  }
  else if (inter) {
    out.subtype = 'interactive';
    out.body = inter.body?.text || inter.header?.title || null;
    const btns = inter.nativeFlowMessage?.buttons || [];
    for (const b of btns) {
      try {
        const p = JSON.parse(b.buttonParamsJson || '{}');
        if (p.display_text || p.url) out.buttons.push({ text: p.display_text || 'Open', url: p.url || null });
      } catch { /* ignore */ }
    }
  }
  else if (msg.buttonsMessage) {
    out.subtype = 'interactive';
    out.body = msg.buttonsMessage.contentText || msg.buttonsMessage.headerText || null;
    out.buttons = (msg.buttonsMessage.buttons || []).map((b) => ({ text: b.buttonText?.displayText || null, url: null })).filter((b) => b.text);
  }
  else if (msg.listMessage) {
    out.subtype = 'interactive';
    out.body = msg.listMessage.description || msg.listMessage.title || null;
  }
  else if (msg.buttonsResponseMessage?.selectedDisplayText) out.body = msg.buttonsResponseMessage.selectedDisplayText;
  else if (msg.templateButtonReplyMessage?.selectedDisplayText) out.body = msg.templateButtonReplyMessage.selectedDisplayText;
  else if (msg.listResponseMessage?.title) out.body = msg.listResponseMessage.title;
  else if (msg.pollCreationMessage || msg.pollCreationMessageV2 || msg.pollCreationMessageV3) {
    const p = msg.pollCreationMessage || msg.pollCreationMessageV2 || msg.pollCreationMessageV3;
    out.subtype = 'poll';
    out.body = `📊 ${p.name || 'Poll'}: ${(p.options || []).map((o) => o.optionName).join(' · ')}`;
  }
  else if (msg.reactionMessage?.text) { out.subtype = 'reaction'; out.body = msg.reactionMessage.text; }
  else if (msg.protocolMessage || msg.senderKeyDistributionMessage) { out.subtype = 'system'; }

  return out;
}

/** Pull the quoted-reply preview and any click-to-WhatsApp ad card off a message. */
function readContext(rawMessage) {
  const msg = unwrapMessage(rawMessage);
  const ctx =
    msg.extendedTextMessage?.contextInfo ||
    msg.imageMessage?.contextInfo ||
    msg.videoMessage?.contextInfo ||
    msg.documentMessage?.contextInfo ||
    msg.buttonsMessage?.contextInfo ||
    msg.templateMessage?.contextInfo ||
    msg.listMessage?.contextInfo ||
    msg.conversation?.contextInfo ||
    msg.contextInfo ||
    null;
  if (!ctx) return {};

  const out = {};
  if (ctx.quotedMessage) {
    const q = describeMessage(ctx.quotedMessage);
    out.reply_to = { body: q.body || `(${q.subtype})` };
  }
  const ad = ctx.externalAdReply;
  if (ad) {
    out.ad_reply = {
      title: ad.title || null,
      body: ad.body || null,
      source_url: ad.sourceUrl || null,
      source_id: ad.sourceId || ad.ctwaClid || null,
      thumbnail_url: ad.thumbnailUrl || null,
      media_type: ad.mediaType || null
    };
  }
  return out;
}

const MEDIA_KEYS = ['imageMessage', 'videoMessage', 'documentMessage', 'audioMessage', 'stickerMessage'];

async function extractMedia(rawMessage, fullMessage) {
  const msg = unwrapMessage(rawMessage);
  const key = MEDIA_KEYS.find((k) => msg[k]);
  if (!key || !downloadMediaMessageFn) return null;
  const mimetype = msg[key].mimetype || 'application/octet-stream';
  try {
    const buffer = await downloadMediaMessageFn(fullMessage, 'buffer', {});
    if (!buffer || buffer.length > MAX_MEDIA_BYTES) return null;
    return { media_data: `data:${mimetype};base64,${buffer.toString('base64')}`, media_mime: mimetype };
  } catch (e) {
    console.warn('WhatsApp media download failed:', e.message);
    return null;
  }
}

function resolveCounterpartyPhone(m) {
  const jid = m.key.remoteJid || '';
  if (jid.endsWith('@g.us') || jid.endsWith('@newsletter') || jid === 'status@broadcast' || jid.endsWith('@broadcast')) {
    return null;
  }
  const jidNumber = jid.endsWith('@lid') ? null : jid.split('@')[0];
  const candidates = m.key.fromMe
    ? [m.key.remoteJidAlt, jidNumber, m.key.participantAlt]
    : [m.key.senderPn, m.key.participantPn, m.key.remoteJidAlt, m.key.participantAlt, jidNumber];
  const raw = candidates.find(Boolean);
  const digits = raw ? String(raw).replace(/\D/g, '') : '';
  return digits || null;
}

async function extractMessage(m) {
  const from = resolveCounterpartyPhone(m);
  if (!from) return null;
  if (Object.keys(m.message || {}).length === 0) return null; // undecryptable / no content

  // "Delete for everyone" (from either side) arrives as a protocol message
  // pointing at the original message id — mirror the deletion instead of
  // storing anything. proto.Message.ProtocolMessage.Type.REVOKE === 0.
  const proto = unwrapMessage(m.message || {}).protocolMessage;
  if (proto?.key?.id && (proto.type === 0 || proto.type === 'REVOKE')) {
    return { from, revoke_id: proto.key.id, fromMe: !!m.key.fromMe, ts: new Date(Number(m.messageTimestamp) * 1000) };
  }

  // A tap-to-react (or removing one — empty text) on an earlier message. It
  // targets that message by id, not a new bubble of its own.
  const reaction = unwrapMessage(m.message || {}).reactionMessage;
  if (reaction?.key?.id) {
    return {
      from,
      reaction: { targetId: reaction.key.id, targetFromMe: !!reaction.key.fromMe, emoji: reaction.text || '' },
      fromMe: !!m.key.fromMe,
      ts: new Date(Number(m.messageTimestamp) * 1000)
    };
  }

  const desc = describeMessage(m.message || {});
  if (desc.subtype === 'system') return null; // protocol/system chatter, never shown
  const media = await extractMedia(m.message || {}, m);
  const ctx = readContext(m.message || {});

  const meta = {};
  if (ctx.reply_to) meta.reply_to = ctx.reply_to;
  if (ctx.ad_reply) meta.ad_reply = ctx.ad_reply;
  if (desc.subtype && desc.subtype !== 'text') meta.subtype = desc.subtype;
  if (desc.buttons?.length) meta.buttons = desc.buttons;

  let body = desc.body;
  if (!body && !media) {
    body = { image: '📷 Photo', video: '🎬 Video', document: '📄 Document', audio: '🎵 Audio', voice: '🎤 Voice message', sticker: '(sticker)' }[desc.subtype] || null;
  }

  return {
    from,
    name: m.pushName || null,
    body,
    wa_message_id: m.key.id,
    ts: new Date(Number(m.messageTimestamp) * 1000),
    fromMe: !!m.key.fromMe,
    media_data: media?.media_data || null,
    media_mime: media?.media_mime || null,
    meta: Object.keys(meta).length ? meta : null
  };
}

/* ---------- per-user socket lifecycle ---------- */

export async function startWeb(userId, { phoneNumber } = {}) {
  const s = sessionFor(userId);
  if (s.starting || s.status === 'connected') return webStatus(userId);
  s.starting = true;
  s.error = null;
  s.pairingCode = null;
  s.pairingRequested = false;

  let baileys;
  let QRCode;
  try {
    baileys = await import('@whiskeysockets/baileys');
    QRCode = (await import('qrcode')).default;
  } catch {
    s.starting = false;
    s.status = 'error';
    s.error = 'Baileys is not installed. Run: npm install @whiskeysockets/baileys qrcode';
    return webStatus(userId);
  }

  const makeWASocket = baileys.default || baileys.makeWASocket;
  const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, downloadMediaMessage, makeCacheableSignalKeyStore } = baileys;
  downloadMediaMessageFn = downloadMediaMessage;

  let sock;
  try {
    fs.mkdirSync(sessionDir(userId), { recursive: true });
    const { state: authState, saveCreds } = await useMultiFileAuthState(sessionDir(userId));
    const { version } = await fetchLatestBaileysVersion();
    // Encryption keys are read on every send and receive; cache them in memory
    // instead of going to the session files on the volume each time.
    const auth = { creds: authState.creds, keys: makeCacheableSignalKeyStore(authState.keys) };
    sock = makeWASocket({ version, auth, printQRInTerminal: false, syncFullHistory: true });
    s.sock = sock;
    s.status = 'pairing';
    sock.ev.on('creds.update', saveCreds);

  } catch (err) {
    s.starting = false;
    s.status = 'error';
    s.error = `Could not start pairing: ${err.message}`;
    return webStatus(userId);
  }

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    // A socket that was already replaced must not touch shared state — its late
    // 'close' would mark the healthy new socket as "not connected".
    if (s.sock && s.sock !== sock) return;
    if (qr) {
      // Alternative to scanning a QR — WhatsApp's own "Link with phone number" flow.
      // The code can only be requested once the socket is actually open, which is
      // exactly when the first QR event fires. (Requesting it straight after
      // makeWASocket(), before the websocket is up, fails with "Connection Closed".)
      if (phoneNumber && !sock.authState.creds.registered) {
        if (!s.pairingCode && !s.pairingRequested) {
          s.pairingRequested = true;
          try {
            s.pairingCode = await sock.requestPairingCode(phoneNumber);
            s.qr = null;
            s.error = null;
          } catch (err) {
            s.pairingRequested = false;
            s.error = `Could not get a pairing code: ${err.message}`;
          }
        }
        s.status = 'pairing';
      } else {
        s.qr = await QRCode.toDataURL(qr);
        s.status = 'pairing';
      }
    }
    if (connection === 'open') {
      s.status = 'connected';
      s.error = null;
      s.qr = null;
      s.pairingCode = null;
      s.me = sock.user?.id?.split(':')[0] || null;
      s.starting = false;
      console.log(`WhatsApp Web connected for user ${userId} as ${s.me}`);
    }
    if (connection === 'close') {
      s.starting = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      s.status = loggedOut ? 'disconnected' : 'error';
      const reason = lastDisconnect?.error?.message || 'unknown';
      console.error(`WhatsApp Web closed for user ${userId}: code=${code} reason=${reason}`);
      const qrExpired = /QR refs attempts ended/i.test(reason);
      s.error = loggedOut ? null
        : qrExpired ? 'The QR code expired before it was scanned. Click "Show QR code" for a fresh one.'
        : `Connection dropped (code ${code ?? '?'}: ${reason}). Reconnect to continue.`;
      if (qrExpired) s.qr = null;
      s.sock = null;
      // 440 = another session took over this link. Auto-reconnecting would just
      // kick that session back out, so the two would fight forever.
      const replaced = code === DisconnectReason.connectionReplaced;
      if (replaced) s.error = 'This WhatsApp link is open somewhere else (another server or a local copy of the app). Close it, then click Reconnect.';
      if (!loggedOut && !replaced) setTimeout(() => startWeb(userId).catch(() => {}), 5000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;
    for (const m of messages) {
      const extracted = await extractMessage(m);
      if (!extracted) {
        console.warn(`[WhatsApp u${userId}] Skipping message (type=${type}): no lead phone / empty payload. key:`, JSON.stringify(m.key));
        continue;
      }
      await onIncoming(userId, extracted).catch((e) => console.error('Incoming handler failed:', e.message));
    }
  });

  // Custom event added by patches/@whiskeysockets+baileys+*.patch — Baileys
  // decodes the phone's "quick reply" app-state entries but otherwise discards
  // them, since it has no built-in event for WhatsApp Business quick replies.
  sock.ev.on('quick-reply.edit', (item) => {
    onQuickReply(userId, item).catch((e) => console.error('Quick reply sync handler failed:', e.message));
  });

  sock.ev.on('messages.update', (updates) => {
    for (const { key, update } of updates) {
      if (!key.fromMe || update.status == null) continue;
      const status = ackToStatus(update.status);
      if (!status) continue;
      onStatusUpdate(userId, { wa_message_id: key.id, status }).catch((e) => console.error('Message status update failed:', e.message));
    }
  });

  sock.ev.on('messaging-history.set', async ({ messages, isLatest, syncType }) => {
    const onDemand = syncType === 3 || syncType === 'ON_DEMAND';
    const batch = (await Promise.all((messages || []).map(extractMessage))).filter(Boolean);
    if (onDemand || batch.length) {
      console.log(`[WhatsApp u${userId}] History ${onDemand ? '(on-demand) ' : ''}raw=${(messages || []).length} usable=${batch.length}${isLatest ? ' (final)' : ''}`);
    }
    if (batch.length === 0) return;
    await onHistory(userId, batch).catch((e) => console.error('History sync handler failed:', e.message));
  });

  s.starting = false;
  return webStatus(userId);
}

/** Start a socket for every user id that already has paired session files. */
export async function startAllWebSessions(userIds) {
  for (const uid of userIds) {
    try {
      if (fs.existsSync(path.join(sessionDir(uid), 'creds.json'))) {
        await startWeb(uid);
      }
    } catch (e) {
      console.error(`WhatsApp autostart failed for user ${uid}:`, e.message);
    }
  }
}

/**
 * Ask the phone for messages in one chat that come BEFORE `anchor`. Results
 * arrive asynchronously on 'messaging-history.set' and flow through onHistory().
 * `anchor` = a message we already have: { id, fromMe, tsMs (unix milliseconds) }.
 * Anchor on the NEWEST message to backfill gaps up to now; anchor on the oldest
 * to page further back.
 */
export async function fetchChatHistory(userId, phone, anchor, count = 50) {
  const s = sessions.get(userId);
  if (!s || s.status !== 'connected' || !s.sock) throw new Error('WhatsApp Web is not connected.');
  if (!s.sock.fetchMessageHistory) throw new Error('This WhatsApp version cannot fetch older messages.');
  const jid = `${String(phone).replace(/\D/g, '')}@s.whatsapp.net`;
  const key = { remoteJid: jid, id: anchor?.id || undefined, fromMe: !!anchor?.fromMe };
  const tsMs = anchor?.tsMs ? Number(anchor.tsMs) : Date.now();
  console.log(`[WhatsApp u${userId}] fetchMessageHistory count=${count} chat=${jid} beforeId=${key.id} beforeTs=${tsMs}`);
  const res = await s.sock.fetchMessageHistory(Math.min(count, 50), key, tsMs);
  return { requested: true, ref: res || null };
}

/**
 * Ask the phone for its full current set of WhatsApp Business "quick replies"
 * (Business app > Settings > Business tools > Quick replies). These live in
 * the 'regular' app-state collection Baileys already keeps in sync going
 * forward (edits made on the phone after this call arrive live), but Baileys
 * only fetches *changes since last sync* — so a phone already linked before
 * this feature existed needs one forced from-scratch resync to see quick
 * replies that were created earlier. Results arrive asynchronously via the
 * 'quick-reply.edit' event, same as fetchChatHistory's older-messages flow.
 */
export async function syncPhoneQuickReplies(userId) {
  const s = sessions.get(userId);
  if (!s || s.status !== 'connected' || !s.sock) throw new Error('WhatsApp Web is not connected.');
  await s.sock.authState.keys.set({ 'app-state-sync-version': { regular: null } });
  await s.sock.resyncAppState(['regular'], false);
  return { requested: true };
}

/** Build the minimal WAMessage Baileys needs to render a quoted-reply preview.
 *  We only keep a message's text locally, not its original proto, so a quote
 *  of a media message loses the thumbnail but still shows the right context. */
function quotedStub(jid, quoted) {
  if (!quoted?.id) return undefined;
  return {
    key: { remoteJid: jid, id: quoted.id, fromMe: !!quoted.fromMe },
    message: { conversation: quoted.body || '' }
  };
}

export async function sendWebText(userId, phone, body, { quoted } = {}) {
  const s = sessions.get(userId);
  if (!s || s.status !== 'connected' || !s.sock) throw new Error('WhatsApp Web is not connected.');
  const jid = `${String(phone).replace(/\D/g, '')}@s.whatsapp.net`;
  const sent = await s.sock.sendMessage(jid, { text: body }, { quoted: quotedStub(jid, quoted) });
  return { id: sent?.key?.id };
}

export async function sendWebMedia(userId, phone, { mediaData, mimeType, caption, fileName, voice, quoted }) {
  const s = sessions.get(userId);
  if (!s || s.status !== 'connected' || !s.sock) throw new Error('WhatsApp Web is not connected.');
  const jid = `${String(phone).replace(/\D/g, '')}@s.whatsapp.net`;
  const { buffer, mimetype } = prepareOutgoingMedia(mediaData, mimeType);

  let payload;
  if (mimetype.startsWith('image/')) payload = { image: buffer, caption, mimetype };
  else if (mimetype.startsWith('video/')) payload = { video: buffer, caption, mimetype };
  else if (mimetype.startsWith('audio/')) payload = { audio: buffer, mimetype, ptt: !!voice };
  else payload = { document: buffer, mimetype, fileName: fileName || 'file', caption };

  const sent = await s.sock.sendMessage(jid, payload, { quoted: quotedStub(jid, quoted) });
  return { id: sent?.key?.id };
}

/** Tap-to-react (or, with emoji: '', remove our reaction) on an earlier message. */
export async function sendWebReaction(userId, phone, { targetId, targetFromMe, emoji }) {
  const s = sessions.get(userId);
  if (!s || s.status !== 'connected' || !s.sock) throw new Error('WhatsApp Web is not connected.');
  if (!targetId) throw new Error('No WhatsApp message id to react to.');
  const jid = `${String(phone).replace(/\D/g, '')}@s.whatsapp.net`;
  await s.sock.sendMessage(jid, { react: { text: emoji || '', key: { remoteJid: jid, id: targetId, fromMe: !!targetFromMe } } });
  return { ok: true };
}

/**
 * "Delete for everyone" — ask WhatsApp to revoke a message we already sent.
 * WhatsApp only honours this for our own messages and only inside its own time
 * window (a couple of days); outside it the phone silently keeps the message,
 * so the caller should treat success here as best-effort.
 */
export async function revokeWebMessage(userId, phone, { id, fromMe = true }) {
  const s = sessions.get(userId);
  if (!s || s.status !== 'connected' || !s.sock) throw new Error('WhatsApp Web is not connected.');
  if (!id) throw new Error('No WhatsApp message id to delete.');
  const jid = `${String(phone).replace(/\D/g, '')}@s.whatsapp.net`;
  await s.sock.sendMessage(jid, { delete: { remoteJid: jid, id, fromMe: !!fromMe } });
  return { ok: true };
}

/** Clear one user's credential files without removing the dir (Railway volume). */
function clearSessionFiles(userId) {
  let entries = [];
  try { entries = fs.readdirSync(sessionDir(userId)); } catch { return; }
  for (const entry of entries) {
    fs.rmSync(path.join(sessionDir(userId), entry), { recursive: true, force: true });
  }
}

export async function logoutWeb(userId) {
  const s = sessionFor(userId);
  try { await s.sock?.logout(); } catch { /* already gone */ }
  s.sock = null;
  s.status = 'disconnected';
  s.qr = null;
  s.pairingCode = null;
  s.me = null;
  s.error = null;
  clearSessionFiles(userId);
  fs.mkdirSync(sessionDir(userId), { recursive: true });
  return webStatus(userId);
}

export function sessionPath(userId) {
  return path.resolve(sessionDir(userId));
}
