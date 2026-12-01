import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import TemplatesPanel from '../components/followups/TemplatesPanel.jsx';
import SettingsPanel from '../components/followups/SettingsPanel.jsx';
import DraftQueue from '../components/followups/DraftQueue.jsx';

const PANELS = [
  ['templates', 'Message Templates'],
  ['settings', 'Follow-Up Settings'],
  ['drafts', 'Draft Queue']
];

export default function FollowUps() {
  const [boot, setBoot] = useState(null);
  const [error, setError] = useState('');
  const [panel, setPanel] = useState('templates');
  const [draftRequest, setDraftRequest] = useState(null);
  const [toast, setToast] = useState(null);
  const [switching, setSwitching] = useState(false);
  const timer = useRef(null);

  useEffect(() => {
    api.get('/messages').then(setBoot).catch((e) => setError(e.message));
    return () => clearTimeout(timer.current);
  }, []);

  const notify = useCallback((text, kind = 'good') => {
    setToast({ text, kind });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setToast(null), 3000);
  }, []);

  /** The Start / Stop button. */
  async function setRunning(enabled) {
    setSwitching(true);
    try {
      const r = await api.post('/messages/status', { enabled });
      setBoot((b) => ({ ...b, enabled: r.enabled }));
      notify(r.enabled ? 'Follow-ups started' : 'Follow-ups stopped');
    } catch (e) {
      notify(e.message, 'bad');
    } finally {
      setSwitching(false);
    }
  }

  /** Programmatic switch to the draft queue, filtered to one stage. */
  function switchToTab(id, stageId) {
    if (stageId) setDraftRequest((r) => ({ stageId, n: (r?.n || 0) + 1 }));
    setPanel(id);
  }

  if (!boot) {
    return error ? <div className="notice bad">{error}</div> : <div style={{ color: 'var(--muted)' }}>Loading…</div>;
  }

  const shared = { stages: boot.stages, campaigns: boot.campaigns, notify };

  return (
    <div>
      <div className={`notice fu-switch ${boot.enabled ? 'good' : ''}`}>
        <div>
          <strong>{boot.enabled ? 'Follow-ups are on' : 'Follow-ups are off'}</strong>
          <div>
            {boot.enabled
              ? 'New drafts are created every day at 9:00 AM India time. You still send every message yourself.'
              : 'No drafts are being created. Set up your templates and timing, then press Start. Drafts without a matching template are written by AI, which is billed.'}
          </div>
        </div>
        <button className={`btn ${boot.enabled ? 'danger' : 'primary'}`} onClick={() => setRunning(!boot.enabled)} disabled={switching}>
          {boot.enabled ? (switching ? 'Stopping…' : '■ Stop follow-ups') : (switching ? 'Starting…' : '▶ Start follow-ups')}
        </button>
      </div>

      <div className="fu-tabs" role="tablist">
        {PANELS.map(([id, label]) => (
          <button key={id} role="tab" aria-selected={panel === id} className={`drawer-tab ${panel === id ? 'on' : ''}`} onClick={() => setPanel(id)}>
            {label}
          </button>
        ))}
      </div>

      {/* All three stay mounted so unsaved settings and filters survive a tab switch. */}
      <div hidden={panel !== 'templates'}><TemplatesPanel {...shared} /></div>
      <div hidden={panel !== 'settings'}>
        <SettingsPanel
          {...shared}
          active={panel === 'settings'}
          aiConfigured={boot.aiConfigured}
          onOpenDrafts={(stageId) => switchToTab('drafts', stageId)}
        />
      </div>
      <div hidden={panel !== 'drafts'}>
        <DraftQueue {...shared} enabled={boot.enabled} active={panel === 'drafts'} request={draftRequest} />
      </div>

      {toast && <div className={`notice ${toast.kind} fu-toast`} role="status">{toast.text}</div>}
    </div>
  );
}
