import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api.js';

const KIND = {
  feedback: { label: 'Feedback', tone: '' },
  recall: { label: 'Recall', tone: 'warn' },
  checkin: { label: 'Check-in', tone: 'accent' },
  offer: { label: 'Offer', tone: 'good' }
};

const shortDate = (ymd) => {
  if (!ymd) return '—';
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
};

/** The customer's whole WhatsApp history, loaded when opened. */
function Conversation({ mobile }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    api.get(`/existing-customers/customers/${mobile}/conversation`).then(setData).catch((e) => setErr(e.message));
  }, [mobile]);
  if (err) return <div className="notice bad">{err}</div>;
  if (!data) return <div className="fu-sub">Loading the conversation…</div>;
  if (!data.messages.length) return <div className="fu-sub">No WhatsApp messages with this number yet.</div>;
  return (
    <div className="ec-convo">
      {data.messages.map((m, i) => (
        <div key={i} className={`ec-msg ${m.from === 'You' ? 'me' : 'them'}`}>
          <div className="ec-msg-body">{m.text}</div>
          <div className="ec-msg-meta">
            {m.from === 'You' ? 'You' : 'Customer'} · {new Date(m.at).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })}
            {m.note ? ` · ${m.note}` : ''}
          </div>
        </div>
      ))}
    </div>
  );
}

export default function ExistingDraftQueue({ boot, notify, reloadStatus, active }) {
  const [status, setStatus] = useState('pending');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(null); // { id, text }
  const [busy, setBusy] = useState(null);       // `${id}:${action}` or 'generate'
  const [snooze, setSnooze] = useState({});     // draft id -> days chosen
  const [convoOpen, setConvoOpen] = useState(() => new Set()); // draft ids showing their conversation
  const toggleConvo = (id) => setConvoOpen((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const latest = useRef(0);

  const load = useCallback(async () => {
    const n = ++latest.current;
    try {
      const r = await api.get(`/existing-customers/drafts?status=${status}`);
      if (n === latest.current) { setData(r); setError(''); }
      return r;
    } catch (e) {
      if (n === latest.current) setError(e.message);
    }
  }, [status]);

  useEffect(() => { if (active) load(); }, [active, load]);

  const run = async (key, fn) => {
    setBusy(key);
    try { return await fn(); } finally { setBusy(null); }
  };

  const generate = () => run('generate', async () => {
    try {
      const r = await api.post('/existing-customers/drafts/generate', {});
      const left = Math.max(0, (r.waiting || 0) - r.created);
      notify(
        r.created
          ? `${r.created} new draft${r.created === 1 ? '' : 's'} added${left ? `. ${left} more are waiting; run it again for the next batch` : ''}.`
          : 'Nobody is due right now.',
        r.failed ? 'bad' : 'good'
      );
      if (r.errors?.length) notify(`${r.failed} could not be drafted: ${r.errors[0]}`, 'bad');
      await Promise.all([load(), reloadStatus()]);
    } catch (e) { notify(e.message, 'bad'); }
  });

  // Refresh reloads the list. With nothing waiting it also looks for customers who are due; only
  // then, so pressing it again doesn't keep paying for another batch of AI drafts.
  const refresh = async () => {
    const r = await load();
    if (r && status === 'pending' && !r.drafts.length && boot.sheet_configured) await generate();
  };

  const send = (d) => run(`${d.id}:send`, async () => {
    try {
      const r = await api.post(`/existing-customers/drafts/${d.id}/send`, { message: editing?.id === d.id ? editing.text : undefined });
      notify(`Sent to ${d.customer_name || d.mobile} (${r.sent_via})${r.warning ? `. ${r.warning}` : ''}`, r.warning ? 'bad' : 'good');
      setEditing(null);
      await Promise.all([load(), reloadStatus()]);
    } catch (e) { notify(e.message, 'bad'); }
  });

  const skip = (d) => run(`${d.id}:skip`, async () => {
    try { await api.post(`/existing-customers/drafts/${d.id}/skip`); await Promise.all([load(), reloadStatus()]); } catch (e) { notify(e.message, 'bad'); }
  });

  const doSnooze = (d) => run(`${d.id}:snooze`, async () => {
    try {
      const r = await api.post(`/existing-customers/drafts/${d.id}/snooze`, { days: Number(snooze[d.id] || 3) });
      notify(`Snoozed until ${shortDate(r.snoozed_until)}.`);
      await load();
    } catch (e) { notify(e.message, 'bad'); }
  });

  const saveEdit = (d) => run(`${d.id}:save`, async () => {
    try {
      await api.patch(`/existing-customers/drafts/${d.id}`, { draft_message: editing.text });
      setData((cur) => ({ ...cur, drafts: cur.drafts.map((x) => (x.id === d.id ? { ...x, draft_message: editing.text } : x)) }));
      setEditing(null);
    } catch (e) { notify(e.message, 'bad'); }
  });

  const rows = data?.drafts || [];
  return (
    <div>
      <div className="fu-bar">
        <button className="btn primary" onClick={generate} disabled={busy === 'generate' || !boot.sheet_configured}>
          {busy === 'generate' ? 'Finding customers…' : 'Find customers who are due'}
        </button>
        <select className="select" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="pending">Waiting for you</option>
          <option value="sent">Sent</option>
          <option value="skipped">Skipped</option>
          <option value="all">All</option>
        </select>
        <button className="btn ghost sm" onClick={refresh} disabled={busy === 'generate'}>
          {busy === 'generate' ? 'Finding customers…' : 'Refresh'}
        </button>
        {data?.snoozed > 0 && status === 'pending' && <span className="fu-sub">{data.snoozed} snoozed</span>}
      </div>
      <p className="fu-hint">
        Each run drafts the most urgent customers first (up to 25), reading their whole chat and visit history. Nothing is sent until you press Approve &amp; send.
      </p>

      {error && <div className="notice bad">{error}</div>}
      {!data && !error && <div style={{ color: 'var(--muted)' }}>Loading…</div>}
      {data && !rows.length && (
        <div className="card" style={{ color: 'var(--muted)' }}>
          {status === 'pending' ? 'No drafts waiting. Press “Find customers who are due” to look.' : 'Nothing here.'}
        </div>
      )}

      {rows.map((d) => {
        const kind = KIND[d.kind] || KIND.feedback;
        const isEditing = editing?.id === d.id;
        const pending = d.status === 'pending';
        return (
          <div className="card" key={d.id} style={{ marginBottom: 12 }}>
            <div className="fu-head">
              <h2>{d.customer_name || 'No name'} <span className="fu-sub" style={{ marginLeft: 6 }}>{d.mobile}</span></h2>
              <span className={`pill-status ${kind.tone}`}><span className="dot" />{kind.label}</span>
              {d.needs_template && pending && (
                <span className="pill-status warn" title="This customer has not written in the last 24 hours. On the WhatsApp Cloud API an approved template is sent instead of this text.">
                  <span className="dot" />Needs approved template
                </span>
              )}
              {!pending && <span className="pill-status"><span className="dot" />{d.status}</span>}
            </div>
            <div className="fu-sub" style={{ marginBottom: 8 }}>
              Services: <strong>{d.services.join(', ') || '—'}</strong> · due {shortDate(d.due_date)} · last visit {shortDate(d.visit_date)}
              {d.snoozed_until && ` · snoozed until ${shortDate(d.snoozed_until)}`}
            </div>

            {d.kind === 'offer' && (
              <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 10 }}>
                {d.image_url
                  ? <img src={d.image_url} alt={d.offer_title || 'Offer'} className="ec-thumb" />
                  : <div className="ec-thumb ec-thumb-empty">No picture</div>}
                <div>
                  <strong>{d.offer_title}</strong>
                  <div className="fu-sub">{d.offer_price != null ? `₹${d.offer_price}` : 'No price set'} · the picture is sent with this text</div>
                </div>
              </div>
            )}

            {isEditing
              ? <textarea className="textarea" rows={5} value={editing.text} onChange={(e) => setEditing({ id: d.id, text: e.target.value })} />
              : <div className="fu-quote">{d.draft_message}</div>}

            {convoOpen.has(d.id) && <div style={{ marginBottom: 10 }}><Conversation mobile={d.mobile} /></div>}

            {pending ? (
              <div className="fu-bar" style={{ marginBottom: 0 }}>
                <button className="btn primary sm" onClick={() => send(d)} disabled={!!busy}>
                  {busy === `${d.id}:send` ? 'Sending…' : 'Approve & send'}
                </button>
                {isEditing ? (
                  <>
                    <button className="btn sm" onClick={() => saveEdit(d)} disabled={!!busy}>Save</button>
                    <button className="btn ghost sm" onClick={() => setEditing(null)}>Cancel</button>
                  </>
                ) : (
                  <button className="btn sm" onClick={() => setEditing({ id: d.id, text: d.draft_message })}>Edit</button>
                )}
                <button className="btn ghost sm" onClick={() => skip(d)} disabled={!!busy}>Skip</button>
                <span className="fu-when">
                  <select className="select" style={{ width: 'auto' }} value={snooze[d.id] || 3} onChange={(e) => setSnooze((s) => ({ ...s, [d.id]: e.target.value }))} aria-label="Snooze for">
                    {[1, 3, 7, 14, 30].map((n) => <option key={n} value={n}>{n} day{n === 1 ? '' : 's'}</option>)}
                  </select>
                  <button className="btn ghost sm" onClick={() => doSnooze(d)} disabled={!!busy}>Snooze</button>
                </span>
                <button className="btn ghost sm" onClick={() => toggleConvo(d.id)} aria-expanded={convoOpen.has(d.id)}>
                  {convoOpen.has(d.id) ? 'Hide conversation' : 'Conversation'}
                </button>
              </div>
            ) : (
              <div className="fu-bar" style={{ marginBottom: 0 }}>
                <button className="btn ghost sm" onClick={() => toggleConvo(d.id)}>{convoOpen.has(d.id) ? 'Hide conversation' : 'Conversation'}</button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
