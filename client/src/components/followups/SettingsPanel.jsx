import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api.js';
import StageBadge from './StageBadge.jsx';

const PHRASE_LABELS = {
  new_lead: 'New lead',
  contacted: 'Contacted',
  interested: 'Interested',
  appointment_set: 'Appointment set',
  stay_connected: 'Stay connected'
};

const keyOf = (stageId, campaign) => `${stageId}|${campaign}`;
/** Shown for a stage with nothing saved yet (a Won stage): off until switched on. */
const UNSAVED = {
  follow_up_after_days: 2, appointment_reminder_days_before: 1, appointment_noshow_days_after: 1,
  use_followup_date: false, is_active: false
};
const FIELDS = Object.keys(UNSAVED);

function DaysInput({ value, min, label, onChange, disabled }) {
  return (
    <input
      type="number"
      className="input fu-days"
      min={min}
      max={365}
      value={value}
      aria-label={label}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

/* ---------- stage-wise days ---------- */

function SettingsTable({ stages, campaigns, notify }) {
  const [saved, setSaved] = useState(null); // key -> saved row
  const [edits, setEdits] = useState({});   // key -> changed values, not saved yet
  const [chosen, setChosen] = useState({}); // stage id -> campaign shown in its row
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const loadSettings = useCallback(async () => {
    try {
      const rows = await api.get('/messages/followup-settings');
      setSaved(Object.fromEntries(rows.map((r) => [keyOf(r.stage_id, r.campaign_name), r])));
      setError('');
    } catch (e) {
      setError(e.message);
    }
  }, []);

  useEffect(() => { loadSettings(); }, [loadSettings]);

  /** What a row shows: unsaved edits over the saved row, over "All campaigns". */
  function valuesFor(stageId, campaign) {
    const key = keyOf(stageId, campaign);
    const base = saved?.[key] || (campaign && saved?.[keyOf(stageId, '')]) || UNSAVED;
    return { ...Object.fromEntries(FIELDS.map((f) => [f, base[f]])), ...edits[key] };
  }

  function change(stageId, campaign, field, value) {
    const key = keyOf(stageId, campaign);
    setEdits((all) => ({ ...all, [key]: { ...valuesFor(stageId, campaign), [field]: value } }));
  }

  async function saveSettings() {
    const body = Object.entries(edits).map(([key, values]) => {
      const bar = key.indexOf('|');
      const stageId = Number(key.slice(0, bar));
      // The date option only exists on stages that ask for a follow-up date.
      const hasDate = stages.some((s) => s.id === stageId && s.requires_followup_date);
      return {
        stage_id: stageId, campaign_name: key.slice(bar + 1), ...values,
        use_followup_date: hasDate && !!values.use_followup_date
      };
    });
    setSaving(true);
    setError('');
    try {
      await api.post('/messages/followup-settings', body);
      await loadSettings();
      setEdits({});
      notify('Settings saved');
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }

  async function removeOverride(row) {
    try {
      await api.del(`/messages/followup-settings/${row.id}`);
      setEdits(({ [keyOf(row.stage_id, row.campaign_name)]: _removed, ...rest }) => rest);
      await loadSettings();
      notify('Campaign setting removed');
    } catch (e) {
      setError(e.message);
    }
  }

  const unsaved = Object.keys(edits).length;

  return (
    <section className="fu-section">
      <div className="fu-head"><h2>Stage-Wise Follow-Up Days</h2></div>
      <p className="fu-hint">
        Set how many days after a lead enters a stage before a follow-up draft is auto-generated. Stages that ask for a
        follow-up date can use the date set on each lead instead. While follow-ups are on, drafts are created daily at
        9:00 AM India time, for you to review and send yourself.
      </p>
      {error && <div className="notice bad">{error}</div>}

      <div className="scroll-x">
        <table className="table" id="settingsTable">
          <thead><tr><th>Stage</th><th>When to follow up</th><th>Campaign</th><th>Active</th></tr></thead>
          <tbody>
            {!saved && !error && <tr><td colSpan={4} className="empty-mini">Loading…</td></tr>}
            {saved && stages.map((stage) => {
              if (stage.is_lost) {
                return (
                  <tr key={stage.id}>
                    <td><StageBadge name={stage.name} color="#8A8F9B" /></td>
                    <td colSpan={2} className="fu-sub">— No follow-up —</td>
                    <td><button type="button" className="toggle" disabled aria-label={`${stage.name} follow-up off`}><span /></button></td>
                  </tr>
                );
              }
              const campaign = chosen[stage.id] || '';
              const values = valuesFor(stage.id, campaign);
              const own = campaign ? saved[keyOf(stage.id, campaign)] : null;
              const overrides = Object.values(saved).filter((r) => r.stage_id === stage.id && r.campaign_name);
              const input = (field, min, label, disabled) => (
                <DaysInput value={values[field]} min={min} label={`${stage.name}: ${label}`} disabled={disabled} onChange={(v) => change(stage.id, campaign, field, v)} />
              );
              /** Radio choosing between the day count and the lead's own follow-up date. */
              const timing = (useDate) => (
                <input
                  type="radio"
                  name={`fu-timing-${stage.id}`}
                  checked={!!values.use_followup_date === useDate}
                  onChange={() => change(stage.id, campaign, 'use_followup_date', useDate)}
                />
              );
              return (
                <tr key={stage.id}>
                  <td><StageBadge name={stage.name} color={stage.color} /></td>
                  <td>
                    {stage.requires_appointment_date ? (
                      <div className="fu-when-stack">
                        <div className="fu-when">Reminder {input('appointment_reminder_days_before', 0, 'reminder days before')} days BEFORE appointment</div>
                        <div className="fu-when">No-show follow-up {input('appointment_noshow_days_after', 1, 'no-show days after')} days AFTER</div>
                      </div>
                    ) : stage.requires_followup_date ? (
                      <div className="fu-when-stack" role="radiogroup" aria-label={`${stage.name}: when to follow up`}>
                        <div className="fu-when">
                          <label className="fu-radio">{timing(false)} Follow-up after</label>
                          {input('follow_up_after_days', 1, 'follow-up days', !!values.use_followup_date)} days
                        </div>
                        <div className="fu-when">
                          <label className="fu-radio">{timing(true)} On the follow-up date set on each lead</label>
                        </div>
                      </div>
                    ) : (
                      <div className="fu-when">Follow-up after {input('follow_up_after_days', 1, 'follow-up days')} days</div>
                    )}
                  </td>
                  <td>
                    <select
                      className="select"
                      aria-label={`${stage.name} campaign`}
                      value={campaign}
                      onChange={(e) => setChosen((c) => ({ ...c, [stage.id]: e.target.value }))}
                    >
                      <option value="">All Campaigns</option>
                      {campaigns.map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                    {campaign && !own && <div className="fu-sub">Uses “All Campaigns” until you change and save it.</div>}
                    {own && <button className="btn ghost sm" onClick={() => removeOverride(own)}>Remove campaign setting</button>}
                    {!campaign && overrides.length > 0 && (
                      <div className="fu-sub">Own settings: {overrides.map((r) => r.campaign_name).join(', ')}</div>
                    )}
                  </td>
                  <td>
                    <button
                      type="button"
                      className={`toggle ${values.is_active ? 'on' : ''}`}
                      aria-pressed={!!values.is_active}
                      aria-label={`${stage.name} follow-up ${values.is_active ? 'on' : 'off'}`}
                      onClick={() => change(stage.id, campaign, 'is_active', !values.is_active)}
                    >
                      <span />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="fu-bar" style={{ marginTop: 12 }}>
        <button className="btn primary" onClick={saveSettings} disabled={saving || !unsaved}>
          {saving ? 'Saving…' : 'Save All Settings'}
        </button>
        {unsaved > 0 && <span className="fu-sub">{unsaved} unsaved change{unsaved === 1 ? '' : 's'}</span>}
      </div>
    </section>
  );
}

/* ---------- pending summary ---------- */

function PendingSummary({ active, onOpenDrafts }) {
  const [counts, setCounts] = useState(null);
  const [error, setError] = useState('');

  const loadCounts = useCallback(() => {
    api.get('/messages/drafts/counts')
      .then((c) => { setCounts(c); setError(''); })
      .catch((e) => setError(e.message));
  }, []);

  useEffect(() => { loadCounts(); }, [loadCounts, active]);

  return (
    <section className="fu-section">
      <div className="fu-head">
        <h2>Pending Draft Summary</h2>
        {counts && <span className="fu-sub">{counts.pending_total} pending · {counts.sent_today} sent today</span>}
      </div>
      {error && <div className="notice bad">{error}</div>}
      <div className="stats">
        {counts?.by_stage.map((s) => (
          <button key={s.stage_id} type="button" className="stat fu-card" onClick={() => onOpenDrafts(s.stage_id)}>
            <StageBadge name={s.stage_name} color={s.color_code} />
            <div className="v">{s.pending}</div>
          </button>
        ))}
      </div>
    </section>
  );
}

/* ---------- chat style analysis ---------- */

function ChatAnalysis({ campaigns, aiConfigured }) {
  const [campaign, setCampaign] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');

  async function analyzeCampaign(name) {
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const r = await api.get(`/messages/analyze${name ? `/${encodeURIComponent(name)}` : ''}`);
      setResult({ ...r.analysis, campaign: name });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="fu-section">
      <div className="fu-head"><h2>Analyze Campaign Chat Style</h2></div>
      <p className="fu-hint">
        Sends the messages you wrote (latest 500) to Anthropic to learn your style. AI drafts then follow it.
      </p>
      {!aiConfigured && <div className="notice">Add ANTHROPIC_API_KEY on the server to use AI.</div>}
      <div className="fu-bar">
        <select className="select" aria-label="Campaign to analyze" value={campaign} onChange={(e) => setCampaign(e.target.value)}>
          <option value="">All chats</option>
          {campaigns.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <button className="btn" onClick={() => analyzeCampaign(campaign)} disabled={busy || !aiConfigured}>
          {busy ? <><span className="fu-spinner" aria-hidden="true" /> Analyzing…</> : 'Analyze Chats'}
        </button>
      </div>
      {error && <div className="notice bad">{error}</div>}
      {result && (
        <div className="card">
          <div className="fu-sub">{result.campaign || 'All chats'} · based on {result.messages_analyzed} of your messages</div>
          <p>{result.style_summary}</p>
          <div className="fu-chips">
            <span className="tag">{result.language_mix}</span>
            <span className="tag good">{result.tone}</span>
          </div>
          {Object.entries(PHRASE_LABELS).map(([key, label]) => {
            const phrases = result.stage_phrases?.[key] || [];
            return (
              <details key={key} className="fu-accordion">
                <summary>{label} <span className="fu-sub">({phrases.length})</span></summary>
                {phrases.length ? <ul>{phrases.map((p, i) => <li key={i}>{p}</li>)}</ul> : <div className="empty-mini">No sample phrases.</div>}
              </details>
            );
          })}
        </div>
      )}
    </section>
  );
}

export default function SettingsPanel({ stages, campaigns, active, aiConfigured, onOpenDrafts, notify }) {
  return (
    <div>
      <SettingsTable stages={stages} campaigns={campaigns} notify={notify} />
      <PendingSummary active={active} onOpenDrafts={onOpenDrafts} />
      <ChatAnalysis campaigns={campaigns} aiConfigured={aiConfigured} />
    </div>
  );
}
