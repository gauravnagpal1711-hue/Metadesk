import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../../api.js';
import { subscribeLive, throttled } from '../../lib/liveEvents.js';
import { shortDateTime } from '../../lib/dateBuckets.js';
import { RichText, MessageMedia, AdCard } from '../LeadDrawer.jsx';
import StageBadge from './StageBadge.jsx';
import { writeClipboard } from './clipboard.js';

const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function dayLabel(iso) {
  const d = new Date(iso);
  const a = new Date(); a.setHours(0, 0, 0, 0);
  const b = new Date(d); b.setHours(0, 0, 0, 0);
  const diff = Math.round((a - b) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(a.getFullYear() !== d.getFullYear() ? { year: 'numeric' } : {}) });
}

/**
 * The lead's whole WhatsApp conversation, read-only, with the draft underneath so
 * it can be checked against what was said before it is copied and sent by hand.
 * Opening it changes nothing — it does not mark the chat as read.
 *
 * `draft` is the draft-queue row; `onPatch(changes)` saves changes to it and
 * resolves true on success.
 */
export default function ConversationDialog({ draft, onPatch, onRewrite, onSend, onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [text, setText] = useState(draft.draft_message);
  const [saved, setSaved] = useState(draft.draft_message); // the text as stored
  const [status, setStatus] = useState(draft.status);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [rewriting, setRewriting] = useState(false);
  const [confirmRewrite, setConfirmRewrite] = useState(false); // edits would be lost: ask once
  const [confirmSend, setConfirmSend] = useState(false);       // it reaches a real customer: ask once
  const [sending, setSending] = useState(false);
  const bodyRef = useRef(null);
  const stick = useRef(true); // follow the newest message unless the reader scrolled up
  const latest = useRef(0);
  const copyTimer = useRef(null);

  const load = useCallback(async () => {
    const n = ++latest.current;
    const fresh = await api.get(`/leads/${draft.lead_id}`);
    if (n === latest.current) setData(fresh);
  }, [draft.lead_id]);

  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);

  // New messages appear as they arrive; the slow poll is a safety net.
  useEffect(() => {
    const quiet = () => load().catch(() => {});
    const refresh = throttled(quiet, 150);
    const off = subscribeLive((ev) => {
      if (ev.leadId == null || Number(ev.leadId) === Number(draft.lead_id)) refresh();
    });
    const poll = setInterval(() => { if (!document.hidden) quiet(); }, 20000);
    return () => { off(); refresh.cancel(); clearInterval(poll); };
  }, [draft.lead_id, load]);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); clearTimeout(copyTimer.current); };
  }, [onClose]);

  const messages = data?.messages;
  const lastId = messages?.[messages.length - 1]?.id;
  const toBottom = () => {
    const el = bodyRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  };
  useLayoutEffect(toBottom, [lastId, !!data]);

  const dirty = text !== saved;
  const name = draft.lead_name || 'Unnamed lead';

  async function persist(changes) {
    setBusy(true);
    const ok = await onPatch(changes);
    setBusy(false);
    return ok;
  }

  async function saveText() {
    const changes = { draft_message: text };
    if (status === 'pending') changes.status = 'reviewed';
    if (await persist(changes)) {
      setSaved(text);
      if (changes.status) setStatus('reviewed');
    }
  }

  async function finish(next) {
    const changes = { status: next };
    if (dirty && text.trim()) changes.draft_message = text; // what is sent is what is recorded
    if (await persist(changes)) onClose();
  }

  async function rewrite() {
    if (dirty && !confirmRewrite) { setConfirmRewrite(true); return; }
    setConfirmRewrite(false);
    setRewriting(true);
    setError('');
    const r = await onRewrite();
    setRewriting(false);
    if (r) {
      setText(r.draft_message);
      setSaved(r.draft_message);
      setStatus(r.status);
    }
  }

  /** First click asks who it is going to; the second click sends the text as it is in the box now. */
  async function send() {
    if (!confirmSend) { setConfirmSend(true); return; }
    setConfirmSend(false);
    setSending(true);
    setError('');
    try {
      await onSend(text);
      onClose();
    } catch (e) {
      setError(e.message);
    } finally {
      setSending(false);
    }
  }

  async function copy() {
    try {
      await writeClipboard(text);
      setCopied(true);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      setError(e.message);
    }
  }

  let notice = null;
  if (data) {
    const lastIn = [...data.messages].reverse().find((m) => m.direction === 'in');
    if (lastIn && new Date(lastIn.created_at) > new Date(draft.created_at)) {
      notice = 'This lead sent a message after this draft was written. Read it before you send.';
    }
  }

  return (
    <>
      <div className="scrim" onClick={onClose} />
      <div className="modal-wrap" style={{ position: 'fixed', inset: 0, zIndex: 42, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
        <div className="card fu-convo" role="dialog" aria-modal="true" aria-label={`Conversation with ${name}`}>
          <div className="fu-convo-head">
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <h2>{name}</h2>
                <div className="fu-convo-meta">
                  <span className="num">{draft.lead_phone || 'No phone'}</span>
                  <StageBadge name={draft.stage_name} color={draft.color_code} />
                  {draft.moved_to && <span className="fu-moved">Now in {draft.moved_to}</span>}
                  {draft.campaign_name && <span className="fu-sub">{draft.campaign_name}</span>}
                </div>
                {data && (
                  <div className="fu-convo-dates">
                    <span>Last contacted: {data.lead.last_contacted_at ? shortDateTime(data.lead.last_contacted_at) : 'never'}</span>
                    {data.lead.appointment_date && <span>📅 {shortDateTime(data.lead.appointment_date)}</span>}
                    {data.lead.followup_date && <span>⏰ {shortDateTime(data.lead.followup_date)}</span>}
                  </div>
                )}
              </div>
              <button className="btn ghost sm" onClick={onClose} aria-label="Close conversation">×</button>
            </div>
            {notice && <div className="notice fu-convo-warn" role="alert">⚠ {notice}</div>}
          </div>

          <div
            ref={bodyRef}
            className="drawer-body wa-chat"
            aria-label="Conversation"
            onScroll={(e) => {
              const el = e.currentTarget;
              stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
            }}
            onLoadCapture={toBottom}
            onLoadedMetadataCapture={toBottom}
          >
            {error && !data && <div className="notice bad">{error}</div>}
            {!data && !error && <div className="empty">Loading conversation…</div>}
            {data?.lead.ad_referral && <AdCard ad={data.lead.ad_referral} />}
            {data && data.messages.length === 0 && (
              <div className="empty"><h3>No messages yet</h3>Nothing has been exchanged with this lead on WhatsApp.</div>
            )}
            {data?.messages.map((m, i) => {
              const prev = data.messages[i - 1];
              const newDay = !prev || new Date(prev.created_at).toDateString() !== new Date(m.created_at).toDateString();
              return (
                <div key={m.id} className="fu-msg">
                  {newDay && <div className="wa-day"><span>{dayLabel(m.created_at)}</span></div>}
                  <div className={`wa-bubble ${m.direction === 'out' ? 'out' : 'in'}`}>
                    {m.meta?.reply_to && <div className="wa-quote">{m.meta.reply_to.body || '(message)'}</div>}
                    {m.meta?.ad_reply && <AdCard ad={m.meta.ad_reply} />}
                    <MessageMedia mime={m.media_mime} src={m.has_media ? `/api/leads/${m.lead_id}/messages/${m.id}/media` : null} />
                    {m.body && <RichText text={m.body} />}
                    {m.meta?.buttons?.length > 0 && (
                      <div className="wa-btns">
                        {m.meta.buttons.map((b, bi) => (
                          b.url
                            ? <a key={bi} href={b.url} target="_blank" rel="noreferrer" className="wa-btn">{b.text || 'Open'}</a>
                            : <span key={bi} className="wa-btn">{b.text}</span>
                        ))}
                      </div>
                    )}
                    <span className="wa-meta">
                      {m.direction === 'out' && <span title="Sent by you">You · </span>}
                      {clock(m.created_at)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="fu-convo-foot">
            <label className="mono-label" htmlFor="convo-draft">Draft — not sent yet. Read the chat, edit if you like, then send it here or copy it.</label>
            <textarea id="convo-draft" className="textarea" value={text} onChange={(e) => setText(e.target.value)} />
            {error && data && <div className="notice bad" style={{ margin: '8px 0 0' }}>{error}</div>}
            <div className="fu-chips" style={{ marginTop: 8 }}>
              <button className="btn sm" onClick={copy} disabled={!text.trim()}>{copied ? '✅ Copied' : '📋 Copy draft'}</button>
              {dirty && <button className="btn sm" onClick={saveText} disabled={busy || rewriting || !text.trim()}>Save changes</button>}
              {(status === 'pending' || status === 'reviewed') && (
                <button
                  className={`btn sm ${confirmRewrite ? 'danger' : 'ghost'}`}
                  onClick={rewrite}
                  onBlur={() => setConfirmRewrite(false)}
                  disabled={busy || rewriting}
                  title="Write this draft again from the conversation as it is now"
                >
                  {rewriting ? 'Rewriting…' : confirmRewrite ? 'Discard your edits and rewrite?' : '↻ Rewrite'}
                </button>
              )}
              <span style={{ marginLeft: 'auto' }} />
              {(status === 'pending' || status === 'reviewed') && (
                <button
                  className="btn primary sm"
                  onClick={send}
                  onBlur={() => setConfirmSend(false)}
                  disabled={busy || rewriting || sending || !text.trim() || !draft.lead_phone}
                  title={draft.lead_phone ? 'Send this message to the lead on WhatsApp now' : 'This lead has no phone number'}
                >
                  {sending ? 'Sending…' : confirmSend ? `Click again to send to ${draft.lead_phone}` : '📤 Send on WhatsApp'}
                </button>
              )}
              <button className="btn sm" onClick={() => finish('sent')} disabled={busy || sending || !text.trim() || status === 'sent'} title="Use this if you already sent it yourself from WhatsApp">✅ Mark as sent</button>
              <button className="btn ghost sm" onClick={() => finish('skipped')} disabled={busy || status === 'skipped'}>⏭️ Skip</button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
