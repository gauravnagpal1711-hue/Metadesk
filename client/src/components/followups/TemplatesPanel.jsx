import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api.js';
import StageBadge from './StageBadge.jsx';

const VARIABLES = ['lead_name', 'service', 'operator_name', 'appointment_date'];
const LANGUAGES = [['hindi', 'Hindi'], ['english', 'English'], ['hinglish', 'Hinglish']];
const PURPOSES = { appointment_reminder: 'Reminder (before)', appointment_noshow: 'No-show (after)' };
const NO_FILTERS = { campaign_name: '', stage_id: '' };
const BLANK = {
  template_name: '', stage_id: '', campaign_name: '', purpose: 'appointment_reminder',
  message_body: '', language: 'hinglish'
};

/** Add / edit modal. `template` is null for a new one. */
function TemplateModal({ template, stages, campaigns, onClose, onSaved }) {
  const [draft, setDraft] = useState(() => (template ? { ...BLANK, ...template } : BLANK));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const bodyRef = useRef(null);
  const set = (k) => (e) => setDraft((d) => ({ ...d, [k]: e.target.value }));
  const stage = stages.find((s) => s.id === Number(draft.stage_id));
  const campaignOptions = [...new Set([...campaigns, draft.campaign_name].filter(Boolean))];

  /** Click a variable button: drop it in at the cursor. */
  function initVariable(name) {
    const el = bodyRef.current;
    const body = draft.message_body;
    const start = el ? el.selectionStart : body.length;
    const end = el ? el.selectionEnd : body.length;
    const token = `{{${name}}}`;
    setDraft((d) => ({ ...d, message_body: body.slice(0, start) + token + body.slice(end) }));
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  }

  async function save() {
    if (!draft.template_name.trim()) return setError('Name the template.');
    if (!draft.stage_id) return setError('Choose a stage.');
    if (!draft.message_body.trim()) return setError('Type the message.');
    setBusy(true);
    setError('');
    const payload = {
      template_name: draft.template_name,
      stage_id: Number(draft.stage_id),
      campaign_name: draft.campaign_name,
      purpose: draft.purpose,
      message_body: draft.message_body,
      language: draft.language
    };
    try {
      if (template) await api.put(`/messages/templates/${template.id}`, payload);
      else await api.post('/messages/templates', payload);
      onSaved();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }

  return (
    <>
      <div className="scrim" onClick={onClose} />
      <div className="modal-wrap" style={{ position: 'fixed', inset: 0, zIndex: 42, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
        <div
          id={template ? 'editTemplateModal' : 'addTemplateModal'}
          className="card fu-modal"
          role="dialog"
          aria-label={template ? 'Edit template' : 'Add template'}
        >
          <div style={{ display: 'flex', alignItems: 'center', marginBottom: 12 }}>
            <h2 style={{ margin: 0 }}>{template ? 'Edit template' : 'Add template'}</h2>
            <button className="btn ghost sm" style={{ marginLeft: 'auto' }} onClick={onClose} aria-label="Close">×</button>
          </div>
          {error && <div className="notice bad">{error}</div>}

          <div className="field">
            <label htmlFor="tpl-name">Template name</label>
            <input id="tpl-name" className="input" value={draft.template_name} onChange={set('template_name')} autoFocus />
          </div>
          <div className="field">
            <label htmlFor="tpl-stage">Stage</label>
            <select id="tpl-stage" className="select" value={draft.stage_id} onChange={set('stage_id')} required>
              <option value="">Select a stage…</option>
              {stages.filter((s) => !s.is_lost).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
          {stage?.requires_appointment_date && (
            <div className="field">
              <label htmlFor="tpl-purpose">Used for</label>
              <select
                id="tpl-purpose"
                className="select"
                value={PURPOSES[draft.purpose] ? draft.purpose : 'appointment_reminder'}
                onChange={set('purpose')}
              >
                {Object.entries(PURPOSES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </div>
          )}
          <div className="field">
            <label htmlFor="tpl-campaign">Campaign</label>
            <select id="tpl-campaign" className="select" value={draft.campaign_name} onChange={set('campaign_name')}>
              <option value="">All Campaigns</option>
              {campaignOptions.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          <div className="field" style={{ marginBottom: 8 }}>
            <label htmlFor="messageBodyInput">Message body</label>
            <textarea id="messageBodyInput" ref={bodyRef} className="textarea" rows={5} value={draft.message_body} onChange={set('message_body')} />
          </div>
          <div className="fu-chips">
            {VARIABLES.map((v) => (
              <button key={v} type="button" className="btn sm ghost" onClick={() => initVariable(v)}>{`{{${v}}}`}</button>
            ))}
          </div>
          <div className="fu-chips" role="radiogroup" aria-label="Language" style={{ gap: 16, margin: '12px 0' }}>
            {LANGUAGES.map(([value, label]) => (
              <label key={value} className="fu-radio">
                <input type="radio" name="tpl-language" checked={draft.language === value} onChange={() => setDraft((d) => ({ ...d, language: value }))} />
                {label}
              </label>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button className="btn ghost" onClick={onClose}>Cancel</button>
            <button className="btn primary" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
          </div>
        </div>
      </div>
    </>
  );
}

export default function TemplatesPanel({ stages, campaigns, notify }) {
  const [rows, setRows] = useState(null);
  const [total, setTotal] = useState(0);
  const [form, setForm] = useState(NO_FILTERS);
  const [filters, setFilters] = useState(NO_FILTERS);
  const [modal, setModal] = useState(null); // null | { template: row | null }
  const [confirmId, setConfirmId] = useState(null);
  const [error, setError] = useState('');
  const latest = useRef(0);

  const loadTemplates = useCallback(async (f) => {
    const request = ++latest.current;
    const params = new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString();
    try {
      const list = await api.get(`/messages/templates${params ? `?${params}` : ''}`);
      const all = params ? await api.get('/messages/templates') : list;
      if (request !== latest.current) return;
      setRows(list);
      setTotal(all.length);
      setError('');
    } catch (e) {
      if (request === latest.current) setError(e.message);
    }
  }, []);

  useEffect(() => { loadTemplates(filters); }, [filters, loadTemplates]);

  async function change(run, message) {
    try {
      await run();
      if (message) notify(message);
    } catch (e) {
      notify(e.message, 'bad');
    }
    loadTemplates(filters);
  }

  return (
    <div>
      <div className="fu-head">
        <h2>Message Templates</h2>
        <span className="tag">{total}</span>
        <button className="btn primary" style={{ marginLeft: 'auto' }} onClick={() => setModal({ template: null })}>＋ Add Template</button>
      </div>

      <form className="fu-bar" onSubmit={(e) => { e.preventDefault(); setFilters({ ...form }); }}>
        <select className="select" aria-label="Campaign" value={form.campaign_name} onChange={(e) => setForm((f) => ({ ...f, campaign_name: e.target.value }))}>
          <option value="">All Campaigns</option>
          {campaigns.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <select className="select" aria-label="Stage" value={form.stage_id} onChange={(e) => setForm((f) => ({ ...f, stage_id: e.target.value }))}>
          <option value="">All Stages</option>
          {stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <button className="btn" type="submit">Filter</button>
      </form>

      {error && <div className="notice bad">{error}</div>}

      <div className="scroll-x">
        <table className="table" id="templatesTable">
          <thead>
            <tr><th>#</th><th>Template Name</th><th>Stage</th><th>Campaign</th><th>Preview</th><th>Language</th><th>Active</th><th>Actions</th></tr>
          </thead>
          <tbody>
            {rows?.map((t, i) => (
              <tr key={t.id}>
                <td className="num">{i + 1}</td>
                <td className="name">{t.template_name}</td>
                <td>
                  <StageBadge name={t.stage_name} color={t.color_code} />
                  {PURPOSES[t.purpose] && <div className="fu-sub">{PURPOSES[t.purpose]}</div>}
                </td>
                <td>{t.campaign_name || 'All'}</td>
                <td className="fu-preview">{t.message_body.length > 70 ? `${t.message_body.slice(0, 70)}...` : t.message_body}</td>
                <td><span className="tag off">{t.language}</span></td>
                <td>
                  <button
                    type="button"
                    className={`toggle ${t.is_active ? 'on' : ''}`}
                    aria-pressed={t.is_active}
                    aria-label={`${t.template_name} ${t.is_active ? 'active' : 'inactive'}`}
                    onClick={() => change(() => api.put(`/messages/templates/${t.id}`, { is_active: !t.is_active }))}
                  >
                    <span />
                  </button>
                </td>
                <td className="fu-actions">
                  <button className="btn ghost sm" onClick={() => setModal({ template: t })} aria-label="Edit template" title="Edit">✏️</button>
                  {confirmId === t.id ? (
                    <button
                      className="btn sm danger"
                      autoFocus
                      onBlur={() => setConfirmId(null)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => { setConfirmId(null); change(() => api.del(`/messages/templates/${t.id}`), 'Template deleted'); }}
                    >
                      Delete?
                    </button>
                  ) : (
                    <button className="btn ghost sm danger" onClick={() => setConfirmId(t.id)} aria-label="Delete template" title="Delete">🗑️</button>
                  )}
                </td>
              </tr>
            ))}
            {rows && rows.length === 0 && (
              <tr><td colSpan={8} className="empty-mini">{total ? 'No templates match this filter.' : 'No templates yet. Without one, the AI writes each draft.'}</td></tr>
            )}
            {!rows && !error && <tr><td colSpan={8} className="empty-mini">Loading…</td></tr>}
          </tbody>
        </table>
      </div>

      {modal && (
        <TemplateModal
          template={modal.template}
          stages={stages}
          campaigns={campaigns}
          onClose={() => setModal(null)}
          onSaved={() => { setModal(null); notify('Template saved'); loadTemplates(filters); }}
        />
      )}
    </div>
  );
}
