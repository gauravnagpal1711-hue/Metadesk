import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api.js';
import StageBadge from './StageBadge.jsx';
import ConversationDialog from './ConversationDialog.jsx';
import { writeClipboard } from './clipboard.js';

const STATUS = {
  pending: { label: '🟡 Pending', tone: 'warn' },
  reviewed: { label: '🔵 Reviewed', tone: '' },
  sent: { label: '🟢 Sent', tone: 'good' },
  skipped: { label: '⚫ Skipped', tone: 'off' }
};
const KINDS = { appointment_reminder: 'Reminder', appointment_noshow: 'No-show' };
const NO_FILTERS = { stage_id: '', campaign_name: '', status: '', date_from: '', date_to: '', search: '' };
const PAGE_SIZE = 20;

const shortDate = (ymd) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
};

/** Current page with two either side, plus the first and last; null marks a gap. */
function pageNumbers(page, pages) {
  const wanted = [...new Set([1, page - 2, page - 1, page, page + 1, page + 2, pages])]
    .filter((n) => n >= 1 && n <= pages)
    .sort((a, b) => a - b);
  return wanted.flatMap((n, i) => (i && n - wanted[i - 1] > 1 ? [null, n] : [n]));
}

/** `request` = { stageId, n }: the settings tab asking for one stage's pending drafts. */
export default function DraftQueue({ stages, campaigns, enabled, active, request, notify }) {
  const [form, setForm] = useState(NO_FILTERS);
  const [query, setQuery] = useState({ filters: NO_FILTERS, page: 1 });
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(() => new Set());
  const [expanded, setExpanded] = useState(null);
  const [editing, setEditing] = useState(null); // { id, text }
  const [copiedId, setCopiedId] = useState(null);
  const [convo, setConvo] = useState(null); // draft whose full conversation is open
  const [busy, setBusy] = useState(false);
  const latest = useRef(0);
  const loaded = useRef(false);
  const copyTimer = useRef(null);

  const loadDrafts = useCallback(async ({ filters, page }) => {
    const n = ++latest.current;
    const params = new URLSearchParams(Object.entries(filters).filter(([, v]) => v));
    params.set('page', page);
    params.set('limit', PAGE_SIZE);
    try {
      const r = await api.get(`/messages/drafts?${params}`);
      if (n !== latest.current) return;
      loaded.current = true;
      setData(r);
      setSelected(new Set());
      setError('');
    } catch (e) {
      if (n === latest.current) setError(e.message);
    }
  }, []);

  // On page load, on every filter/page change, and each time this tab is opened.
  useEffect(() => {
    if (active || !loaded.current) loadDrafts(query);
  }, [query, active, loadDrafts]);

  useEffect(() => {
    if (!request) return;
    const filters = { ...NO_FILTERS, stage_id: String(request.stageId), status: 'pending' };
    setForm(filters);
    setQuery({ filters, page: 1 });
  }, [request]);

  useEffect(() => () => clearTimeout(copyTimer.current), []);

  const rows = data?.drafts || [];
  const allSelected = rows.length > 0 && rows.every((d) => selected.has(d.id));
  const setField = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  /** Applies changes to one row. A draft that became sent leaves the queue unless the filter asks for sent ones. */
  function applyChange(d, id, changes) {
    if (!d) return d;
    const hideSent = changes.status === 'sent' && !['sent', 'all'].includes(query.filters.status);
    if (hideSent) {
      const drafts = d.drafts.filter((row) => row.id !== id);
      return { ...d, drafts, total: Math.max(0, d.total - (drafts.length < d.drafts.length ? 1 : 0)) };
    }
    return { ...d, drafts: d.drafts.map((row) => (row.id === id ? { ...row, ...changes } : row)) };
  }

  /** Saves changes to one draft and refreshes that row in place. */
  async function patchDraft(id, changes) {
    try {
      await api.patch(`/messages/drafts/${id}`, changes);
      setData((d) => applyChange(d, id, changes));
      return true;
    } catch (e) {
      notify(e.message, 'bad');
      return false;
    }
  }

  /** Has the AI write this draft again from the lead's chat as it is now. Resolves to the new draft, or null. */
  async function rewriteDraft(id) {
    try {
      const r = await api.post(`/messages/drafts/${id}/regenerate`);
      setData((d) => ({
        ...d,
        drafts: d.drafts.map((row) => (row.id === id ? { ...row, draft_message: r.draft_message, template_id: r.template_id, status: r.status } : row))
      }));
      return r;
    } catch (e) {
      notify(e.message, 'bad');
      return null;
    }
  }

  /** Sends the reviewed draft on WhatsApp now. Throws with the reason if it could not be sent. */
  async function sendDraft(id, message) {
    const r = await api.post(`/messages/drafts/${id}/send`, { message });
    setData((d) => applyChange(d, id, { draft_message: r.draft_message, status: 'sent' }));
    notify(`Sent on WhatsApp${r.sent_via ? ` (${r.sent_via})` : ''}${r.warning ? `. ${r.warning}` : ''}`, r.warning ? 'bad' : 'good');
    return r;
  }

  async function saveEdit(row) {
    const changes = { draft_message: editing.text };
    if (row.status === 'pending') changes.status = 'reviewed';
    if (await patchDraft(row.id, changes)) setEditing(null);
  }

  async function copyToClipboard(row) {
    try {
      await writeClipboard(row.draft_message);
      setCopiedId(row.id);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopiedId(null), 2000);
    } catch (e) {
      notify(e.message, 'bad');
    }
  }

  async function bulkAction(status) {
    setBusy(true);
    const results = await Promise.allSettled([...selected].map((id) => api.patch(`/messages/drafts/${id}`, { status })));
    const failed = results.filter((r) => r.status === 'rejected').length;
    notify(
      failed ? `${failed} of ${results.length} could not be updated` : `${results.length} marked as ${status}`,
      failed ? 'bad' : 'good'
    );
    await loadDrafts(query);
    setBusy(false);
  }

  function toggleSelected(id) {
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  const goTo = (page) => setQuery((q) => ({ ...q, page }));

  return (
    <div>
      <form className="fu-bar" onSubmit={(e) => { e.preventDefault(); setQuery({ filters: { ...form }, page: 1 }); }}>
        <select className="select" aria-label="Stage" value={form.stage_id} onChange={setField('stage_id')}>
          <option value="">All Stages</option>
          {stages.filter((s) => !s.is_lost).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <select className="select" aria-label="Campaign" value={form.campaign_name} onChange={setField('campaign_name')}>
          <option value="">All Campaigns</option>
          {campaigns.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <select className="select" aria-label="Status" value={form.status} onChange={setField('status')}>
          <option value="">To do (not sent)</option>
          <option value="pending">Pending</option>
          <option value="reviewed">Reviewed</option>
          <option value="skipped">Skipped</option>
          <option value="sent">Sent</option>
          <option value="all">All statuses</option>
        </select>
        <label className="fu-date">From <input type="date" className="input" value={form.date_from} onChange={setField('date_from')} /></label>
        <label className="fu-date">To <input type="date" className="input" value={form.date_to} onChange={setField('date_to')} /></label>
        <input className="input" placeholder="Lead name or phone" aria-label="Search lead name or phone" value={form.search} onChange={setField('search')} />
        <button className="btn primary" type="submit">Apply</button>
        <button className="btn ghost" type="button" onClick={() => { setForm(NO_FILTERS); setQuery({ filters: NO_FILTERS, page: 1 }); }}>Clear</button>
      </form>

      {selected.size > 0 && (
        <div className="notice good fu-bar">
          <strong>{selected.size} selected</strong>
          <button className="btn sm" onClick={() => bulkAction('sent')} disabled={busy}>Mark as Sent</button>
          <button className="btn sm" onClick={() => bulkAction('skipped')} disabled={busy}>Skip</button>
        </div>
      )}

      {error && <div className="notice bad">{error}</div>}

      <div className="scroll-x">
        <table className="table" id="draftsTable">
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  aria-label="Select all drafts on this page"
                  checked={allSelected}
                  onChange={() => setSelected(allSelected ? new Set() : new Set(rows.map((d) => d.id)))}
                />
              </th>
              <th>Lead</th><th>Phone</th><th>Campaign</th><th>Stage</th><th>Scheduled</th><th>Draft Message</th><th>Status</th><th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((d) => {
              const isEditing = editing?.id === d.id;
              const isOpen = expanded === d.id;
              return (
                <Fragment key={d.id}>
                  <tr className="fu-row" onClick={() => !isEditing && setExpanded(isOpen ? null : d.id)}>
                    <td onClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" aria-label={`Select draft for ${d.lead_name || d.lead_phone}`} checked={selected.has(d.id)} onChange={() => toggleSelected(d.id)} />
                    </td>
                    <td className="name">
                      <button type="button" className="fu-expand" aria-expanded={isOpen}>{d.lead_name || 'Unnamed lead'}</button>
                      {d.moved_to && <div className="fu-moved">Now in {d.moved_to}</div>}
                    </td>
                    <td className="num">{d.lead_phone || '—'}</td>
                    <td>{d.campaign_name || '—'}</td>
                    <td>
                      <StageBadge name={d.stage_name} color={d.color_code} />
                      {KINDS[d.kind] && <div className="fu-sub">{KINDS[d.kind]}</div>}
                    </td>
                    <td>{shortDate(d.scheduled_for)}</td>
                    <td className="fu-message" onClick={isEditing ? (e) => e.stopPropagation() : undefined}>
                      {isEditing ? (
                        <>
                          <textarea className="textarea" aria-label="Draft message" autoFocus value={editing.text} onChange={(e) => setEditing({ id: d.id, text: e.target.value })} />
                          <div className="fu-chips">
                            <button className="btn primary sm" onClick={() => saveEdit(d)} disabled={!editing.text.trim()}>Save</button>
                            <button className="btn ghost sm" onClick={() => setEditing(null)}>Cancel</button>
                          </div>
                        </>
                      ) : (
                        d.draft_message.length > 100 ? `${d.draft_message.slice(0, 100)}…` : d.draft_message
                      )}
                    </td>
                    <td><span className={`tag ${STATUS[d.status].tone}`}>{STATUS[d.status].label}</span></td>
                    <td className="fu-actions" onClick={(e) => e.stopPropagation()}>
                      <div className="fu-actions-wrap">
                        <button className="btn sm" title="Read the full conversation before sending" aria-label="Open conversation" onClick={() => setConvo(d)}>💬 Conversation</button>
                        <button className="btn ghost sm" title="Edit" aria-label="Edit draft" onClick={() => setEditing({ id: d.id, text: d.draft_message })}>✏️</button>
                        <button className="btn ghost sm" title="Copy" aria-label="Copy draft" onClick={() => copyToClipboard(d)}>{copiedId === d.id ? '✅' : '📋'}</button>
                        <button className="btn ghost sm" title="Mark as sent" aria-label="Mark as sent" onClick={() => patchDraft(d.id, { status: 'sent' })} disabled={d.status === 'sent'}>✅ Sent</button>
                        <button className="btn ghost sm" title="Skip" aria-label="Skip draft" onClick={() => patchDraft(d.id, { status: 'skipped' })} disabled={d.status === 'skipped'}>⏭️ Skip</button>
                      </div>
                    </td>
                  </tr>
                  {isOpen && (
                    <tr className="fu-detail">
                      <td colSpan={9}>
                        <p className="fu-full">{d.draft_message}</p>
                        <div className="mono-label">Last message from lead</div>
                        <div className="fu-quote">{d.last_message || 'No message from this lead yet.'}</div>
                        <div style={{ marginBottom: 12 }}>
                          <button className="btn sm" onClick={() => setConvo(d)}>💬 Open full conversation</button>
                        </div>
                        <label className="mono-label" htmlFor={`notes-${d.id}`}>Operator notes</label>
                        <textarea
                          id={`notes-${d.id}`}
                          className="textarea"
                          defaultValue={d.operator_notes || ''}
                          onBlur={(e) => {
                            if (e.target.value !== (d.operator_notes || '')) patchDraft(d.id, { operator_notes: e.target.value });
                          }}
                        />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {data && rows.length === 0 && (
              <tr>
                <td colSpan={9} className="empty-mini">
                  {enabled
                    ? 'No drafts here. New ones are created daily at 9:00 AM India time for leads that are due that day.'
                    : 'No drafts here. Follow-ups are off — press Start follow-ups above to begin creating drafts.'}
                </td>
              </tr>
            )}
            {!data && !error && <tr><td colSpan={9} className="empty-mini">Loading…</td></tr>}
          </tbody>
        </table>
      </div>

      {data && (
        <div className="fu-bar fu-pages">
          <span className="fu-sub">{data.total} draft{data.total === 1 ? '' : 's'}</span>
          <button className="btn sm" onClick={() => goTo(data.page - 1)} disabled={data.page <= 1}>Prev</button>
          {pageNumbers(data.page, data.pages).map((n, i) => (
            n === null
              ? <span key={`gap-${i}`} className="fu-sub">…</span>
              : <button key={n} className={`btn sm ${n === data.page ? 'primary' : ''}`} aria-current={n === data.page ? 'page' : undefined} onClick={() => goTo(n)}>{n}</button>
          ))}
          <button className="btn sm" onClick={() => goTo(data.page + 1)} disabled={data.page >= data.pages}>Next</button>
        </div>
      )}

      {convo && (
        <ConversationDialog
          key={convo.id}
          draft={convo}
          onPatch={(changes) => patchDraft(convo.id, changes)}
          onRewrite={() => rewriteDraft(convo.id)}
          onSend={(message) => sendDraft(convo.id, message)}
          onClose={() => setConvo(null)}
        />
      )}
    </div>
  );
}
