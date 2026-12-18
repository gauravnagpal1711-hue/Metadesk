import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import ExistingDraftQueue from '../components/existing/ExistingDraftQueue.jsx';
import ExistingCustomersList from '../components/existing/ExistingCustomersList.jsx';
import ExistingOffers from '../components/existing/ExistingOffers.jsx';

// A module of its own: it shares nothing with the lead follow-ups or their draft queue.
const PANELS = [
  ['drafts', 'Existing Customer Draft Queue'],
  ['customers', 'Customers'],
  ['offers', 'Offers']
];

export default function ExistingCustomers() {
  const [boot, setBoot] = useState(null);
  const [error, setError] = useState('');
  const [panel, setPanel] = useState('drafts');
  const [toast, setToast] = useState(null);
  const timer = useRef(null);

  const loadStatus = useCallback(() => api.get('/existing-customers/status').then(setBoot).catch((e) => setError(e.message)), []);
  useEffect(() => { loadStatus(); return () => clearTimeout(timer.current); }, [loadStatus]);

  const notify = useCallback((text, kind = 'good') => {
    setToast({ text, kind });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setToast(null), 4000);
  }, []);

  if (!boot) return error ? <div className="notice bad">{error}</div> : <div style={{ color: 'var(--muted)' }}>Loading…</div>;

  const shared = { boot, notify, reloadStatus: loadStatus };
  return (
    <div>
      {!boot.sheet_configured && (
        <div className="notice bad">
          <strong>The customer sheet is not connected.</strong> Add <code>GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON</code> on the server and share the sheet with that service account as Viewer. See the Existing Customers section of the README.
        </div>
      )}
      {boot.sheet_configured && !boot.ai_configured && (
        <div className="notice">Drafts are written from a plain built-in text because <code>ANTHROPIC_API_KEY</code> is not set. Add it for personalised, language-matched drafts.</div>
      )}
      <div className="notice good">
        <strong>Nothing here sends by itself.</strong> Drafts wait for you to approve each one. Rules that always apply: one feedback, recall or check-in per customer every {boot.rules.contactGapDays} days; one offer every {boot.rules.offerGapDays} days; a 60-day pause after {boot.rules.unansweredLimit} unanswered messages; nobody who visited in the last {boot.rules.skipIfVisitedWithinDays} days; opted-out customers never.
      </div>

      <div className="fu-tabs" role="tablist">
        {PANELS.map(([id, label]) => (
          <button key={id} role="tab" aria-selected={panel === id} className={`drawer-tab ${panel === id ? 'on' : ''}`} onClick={() => setPanel(id)}>
            {label}
            {id === 'drafts' && boot.pending_drafts > 0 && <span className="count" style={{ marginLeft: 6 }}>{boot.pending_drafts}</span>}
          </button>
        ))}
      </div>

      {/* All three stay mounted so filters and unsaved edits survive a tab switch. */}
      <div hidden={panel !== 'drafts'}><ExistingDraftQueue {...shared} active={panel === 'drafts'} /></div>
      <div hidden={panel !== 'customers'}><ExistingCustomersList {...shared} active={panel === 'customers'} /></div>
      <div hidden={panel !== 'offers'}><ExistingOffers {...shared} active={panel === 'offers'} /></div>

      {toast && <div className={`notice ${toast.kind} fu-toast`} role="status">{toast.text}</div>}
    </div>
  );
}
