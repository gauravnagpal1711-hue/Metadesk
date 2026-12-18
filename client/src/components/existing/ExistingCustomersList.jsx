import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api.js';

const shortDate = (ymd) => {
  if (!ymd) return '—';
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
};

const BASIS = { cycle: 'service cycle', 'cycle-floor': 'service cycle (their own rhythm is shorter)', median: 'their own median gap' };

function CyclesSettings({ boot, notify, reloadStatus }) {
  const [draft, setDraft] = useState(null);
  const open = () => setDraft(Object.fromEntries(boot.services.map((s) => [s, boot.cycles[s] ?? ''])));
  async function save() {
    try {
      const cycles = Object.fromEntries(Object.entries(draft).map(([k, v]) => [k, v === '' ? null : Number(v)]));
      await api.put('/existing-customers/settings', { cycles });
      await reloadStatus();
      setDraft(null);
      notify('Cycles saved. Due dates use them from now on.');
    } catch (e) { notify(e.message, 'bad'); }
  }
  if (!draft) {
    return (
      <p className="fu-hint">
        Cycles (days): {boot.services.filter((s) => boot.cycles[s]).map((s) => `${s} ${boot.cycles[s]}`).join(' · ')}.{' '}
        <button className="btn ghost sm" onClick={open}>Edit cycles</button>
      </p>
    );
  }
  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <h2>Service cycles (days)</h2>
      <p className="fu-hint">The cycle is the earliest a recall can go out. Leave a service blank and it gets feedback and offers only, no recall.</p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 10 }}>
        {boot.services.map((s) => (
          <div className="field" key={s} style={{ marginBottom: 0 }}>
            <label htmlFor={`cy-${s}`}>{s}</label>
            <input id={`cy-${s}`} className="input" type="number" min="1" max="730" placeholder="no recall" value={draft[s]}
              onChange={(e) => setDraft((d) => ({ ...d, [s]: e.target.value }))} />
          </div>
        ))}
      </div>
      <div className="fu-bar" style={{ marginTop: 12, marginBottom: 0 }}>
        <button className="btn primary sm" onClick={save}>Save cycles</button>
        <button className="btn ghost sm" onClick={() => setDraft(null)}>Cancel</button>
      </div>
    </div>
  );
}

function Detail({ mobile }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => { api.get(`/existing-customers/customers/${mobile}`).then(setD).catch((e) => setErr(e.message)); }, [mobile]);
  if (err) return <div className="notice bad">{err}</div>;
  if (!d) return <div style={{ color: 'var(--muted)' }}>Loading…</div>;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 18 }}>
      <div>
        <strong>Visit history ({d.visits.length})</strong>
        <div style={{ maxHeight: 260, overflowY: 'auto', marginTop: 6 }}>
          {d.visits.map((v) => (
            <div key={v.date} className="fu-sub" style={{ padding: '3px 0', borderBottom: '1px solid var(--line-soft)' }}>
              <span style={{ color: 'var(--ink)' }}>{shortDate(v.date)}</span> — {v.text || 'service not recorded'}
              {v.amount ? ` · ₹${v.amount}` : ''}
            </div>
          ))}
        </div>
      </div>
      <div>
        <strong>Per service</strong>
        {d.timeline.map((t) => (
          <div key={t.category} className="fu-sub" style={{ padding: '3px 0' }}>
            <span style={{ color: 'var(--ink)' }}>{t.category}</span> ×{t.count}, last {shortDate(t.last)}
            {t.due ? ` · due ${shortDate(t.due)} (${BASIS[t.basis]}${t.medianGap ? `, median ${t.medianGap}d` : ''})` : ' · no recall (no cycle)'}
            {t.lapsed && <span style={{ color: 'var(--warn)' }}> · lapsed</span>}
          </div>
        ))}
        <strong style={{ display: 'block', marginTop: 12 }}>Messages sent ({d.messages_sent.length})</strong>
        {d.messages_sent.length === 0 && <div className="fu-sub">None yet.</div>}
        {d.messages_sent.map((m) => (
          <div key={m.id} className="fu-sub" style={{ padding: '3px 0' }}>
            {shortDate(String(m.sent_at).slice(0, 10))} · {m.message_type} · {m.services.join(', ')} ·{' '}
            {m.outcome === 'success' ? 'rebooked' : m.outcome === 'no_response' ? 'no response' : 'waiting'}{m.replied_at ? ' · replied' : ''}
          </div>
        ))}
      </div>
    </div>
  );
}

export default function ExistingCustomersList({ boot, notify, reloadStatus, active }) {
  const [form, setForm] = useState({ search: '', filter: '', sort: 'due' });
  const [query, setQuery] = useState({ search: '', filter: '', sort: 'due', page: 1 });
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const latest = useRef(0);

  const load = useCallback(async (qy) => {
    const n = ++latest.current;
    try {
      const params = new URLSearchParams(Object.entries(qy).filter(([, v]) => v));
      const r = await api.get(`/existing-customers/customers?${params}`);
      if (n === latest.current) { setData(r); setError(''); }
    } catch (e) {
      if (n === latest.current) setError(e.message);
    }
  }, []);

  useEffect(() => { if (active && boot.sheet_configured) load(query); }, [active, query, load, boot.sheet_configured]);

  const apply = (e) => { e?.preventDefault(); setQuery({ ...form, page: 1 }); };

  async function refresh() {
    setRefreshing(true);
    try {
      const r = await api.post('/existing-customers/refresh');
      notify(`Sheet re-read: ${r.customers} customers, ${r.stats.visits} visits.`);
      await load(query);
    } catch (e) { notify(e.message, 'bad'); } finally { setRefreshing(false); }
  }

  async function toggleOptOut(c) {
    const next = !c.opted_out;
    try {
      await api.put(`/existing-customers/customers/${c.mobile}/opt-out`, { opted_out: next });
      setData((d) => ({ ...d, customers: d.customers.map((x) => (x.mobile === c.mobile ? { ...x, opted_out: next } : x)) }));
      notify(next ? `${c.name || c.mobile} will not get any messages.` : `${c.name || c.mobile} can get messages again.`);
      reloadStatus();
    } catch (e) { notify(e.message, 'bad'); }
  }

  const rows = data?.customers || [];
  return (
    <div>
      <CyclesSettings boot={boot} notify={notify} reloadStatus={reloadStatus} />

      <form className="fu-bar" onSubmit={apply}>
        <input className="input" placeholder="Search name or mobile" value={form.search} onChange={(e) => setForm({ ...form, search: e.target.value })} />
        <select className="select" value={form.filter} onChange={(e) => { const f = { ...form, filter: e.target.value }; setForm(f); setQuery({ ...f, page: 1 }); }}>
          <option value="">All customers</option>
          <option value="due">Due now</option>
          <option value="paused">Paused</option>
          <option value="opted_out">Opted out</option>
        </select>
        <select className="select" value={form.sort} onChange={(e) => { const f = { ...form, sort: e.target.value }; setForm(f); setQuery({ ...f, page: 1 }); }}>
          <option value="due">Sort: next due</option>
          <option value="last_visit">Sort: last visit</option>
          <option value="name">Sort: name</option>
        </select>
        <button className="btn sm" type="submit">Search</button>
        <button className="btn ghost sm" type="button" onClick={refresh} disabled={refreshing}>{refreshing ? 'Reading…' : 'Re-read sheet now'}</button>
        {data && <span className="fu-sub">{data.total} of {data.total_customers} customers{data.stale ? ' · showing the last good read of the sheet' : ''}</span>}
      </form>

      {error && <div className="notice bad">{error}</div>}
      {!data && !error && <div style={{ color: 'var(--muted)' }}>Loading the sheet…</div>}

      {data && (
        <table className="table">
          <thead>
            <tr><th>Customer</th><th>Visits</th><th>Last visit</th><th>Services</th><th>Next due</th><th title="Opted-out customers never get a draft">Opt-out</th></tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <Fragment key={c.mobile}>
                <tr className="fu-row" onClick={() => setOpen(open === c.mobile ? null : c.mobile)}>
                  <td>
                    <div className="name">{c.name || 'No name'}{c.card && ' 💳'}</div>
                    <div className="fu-sub">{c.mobile}</div>
                    {c.paused_until && <div className="fu-sub" style={{ color: 'var(--warn)' }}>Paused until {shortDate(c.paused_until)}</div>}
                  </td>
                  <td>{c.visit_count}</td>
                  <td>{shortDate(c.last_visit)}<div className="fu-sub">{c.days_since_visit}d ago</div></td>
                  <td className="fu-sub">{c.services.map((s) => `${s.service}${s.count > 1 ? ` ×${s.count}` : ''}`).join(', ') || '—'}</td>
                  <td>
                    {c.next_due
                      ? <>{shortDate(c.next_due.due)}<div className="fu-sub" style={c.next_due.overdue_days ? { color: 'var(--warn)' } : undefined}>{c.next_due.service}{c.next_due.overdue_days ? ` · ${c.next_due.overdue_days}d overdue` : ''}</div></>
                      : <span className="fu-sub">—</span>}
                  </td>
                  <td onClick={(e) => e.stopPropagation()}>
                    <button className={`toggle ${c.opted_out ? 'on' : ''}`} role="switch" aria-checked={c.opted_out} aria-label={`Opt out ${c.name || c.mobile}`} onClick={() => toggleOptOut(c)}><span /></button>
                  </td>
                </tr>
                {open === c.mobile && <tr><td colSpan={6} style={{ background: 'var(--surface-soft)' }}><Detail mobile={c.mobile} /></td></tr>}
              </Fragment>
            ))}
            {!rows.length && <tr><td colSpan={6} style={{ color: 'var(--muted)' }}>No customers match.</td></tr>}
          </tbody>
        </table>
      )}

      {data && data.pages > 1 && (
        <div className="fu-bar fu-pages">
          <button className="btn ghost sm" disabled={data.page <= 1} onClick={() => setQuery((q) => ({ ...q, page: data.page - 1 }))}>← Previous</button>
          <span className="fu-sub">Page {data.page} of {data.pages}</span>
          <button className="btn ghost sm" disabled={data.page >= data.pages} onClick={() => setQuery((q) => ({ ...q, page: data.page + 1 }))}>Next →</button>
        </div>
      )}
    </div>
  );
}
