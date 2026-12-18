import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api.js';

const EMPTY = { id: null, title: '', description: '', price: '', suitable_services: [], is_active: true, image: null, imageName: '' };
const MAX_BYTES = 5 * 1024 * 1024;

const readFile = (file) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(new Error('Could not read that file.'));
  r.readAsDataURL(file);
});

export default function ExistingOffers({ boot, notify, reloadStatus, active }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [form, setForm] = useState(null); // null = closed
  const [saving, setSaving] = useState(false);

  const load = useCallback(() => api.get('/existing-customers/offers').then((r) => { setData(r); setError(''); }).catch((e) => setError(e.message)), []);
  useEffect(() => { if (active) load(); }, [active, load]);

  const edit = (o) => setForm({
    id: o.id, title: o.title, description: o.description || '', price: o.price ?? '', suitable_services: o.suitable_services,
    is_active: o.is_active, image: null, imageName: '', existingImage: o.image_url
  });

  async function pick(file) {
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) return notify('Choose a JPEG, PNG or WebP picture.', 'bad');
    if (file.size > MAX_BYTES) return notify('The picture must be 5 MB or smaller.', 'bad');
    try {
      const url = await readFile(file);
      setForm((f) => ({ ...f, image: url, imageName: file.name }));
    } catch (e) {
      notify(e.message, 'bad');
    }
  }

  async function save() {
    setSaving(true);
    try {
      const body = { title: form.title, description: form.description, price: form.price === '' ? null : Number(form.price), suitable_services: form.suitable_services, is_active: form.is_active };
      const saved = form.id ? await api.put(`/existing-customers/offers/${form.id}`, body) : await api.post('/existing-customers/offers', body);
      if (form.image) await api.post(`/existing-customers/offers/${saved.id}/image`, { imageData: form.image });
      notify(form.id ? 'Offer saved.' : 'Offer added.');
      setForm(null);
      await Promise.all([load(), reloadStatus()]);
    } catch (e) { notify(e.message, 'bad'); } finally { setSaving(false); }
  }

  async function deactivate(o) {
    try { await api.post(`/existing-customers/offers/${o.id}/deactivate`); notify(`“${o.title}” is no longer offered.`); await Promise.all([load(), reloadStatus()]); }
    catch (e) { notify(e.message, 'bad'); }
  }
  async function activate(o) {
    try { await api.put(`/existing-customers/offers/${o.id}`, { is_active: true }); notify(`“${o.title}” is active.`); await Promise.all([load(), reloadStatus()]); }
    catch (e) { notify(e.message, 'bad'); }
  }

  const toggleService = (s) => setForm((f) => ({
    ...f, suitable_services: f.suitable_services.includes(s) ? f.suitable_services.filter((x) => x !== s) : [...f.suitable_services, s]
  }));

  return (
    <div>
      <div className="fu-bar">
        <button className="btn primary" onClick={() => setForm({ ...EMPTY })}>+ Add offer</button>
        {data && <span className="fu-sub">{data.active} active · keep {data.min}–{data.max} active at a time</span>}
      </div>
      {data?.notice && <div className="notice">{data.notice}</div>}
      {error && <div className="notice bad">{error}</div>}

      {form && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h2>{form.id ? 'Edit offer' : 'New offer'}</h2>
          <div className="field"><label htmlFor="of-title">Title</label>
            <input id="of-title" className="input" maxLength={120} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. Hydra facial + cleanup" /></div>
          <div className="field"><label htmlFor="of-price">Price (₹) — drafts only ever quote this</label>
            <input id="of-price" className="input" type="number" min="0" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} /></div>
          <div className="field"><label htmlFor="of-desc">Details (optional)</label>
            <textarea id="of-desc" className="textarea" rows={2} maxLength={600} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></div>
          <div className="field"><label>Suitable for (customers who have had these)</label>
            <div className="fu-chips">
              {boot.services.map((s) => (
                <label key={s} className="fu-radio">
                  <input type="checkbox" checked={form.suitable_services.includes(s)} onChange={() => toggleService(s)} /> {s}
                </label>
              ))}
            </div>
          </div>
          <div className="field"><label htmlFor="of-pic">Picture (JPEG, PNG or WebP, up to 5 MB)</label>
            <input id="of-pic" type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => pick(e.target.files?.[0])} />
            {(form.image || form.existingImage) && <img className="ec-thumb ec-thumb-lg" src={form.image || form.existingImage} alt="Offer preview" />}
          </div>
          <label className="fu-radio" style={{ marginBottom: 12 }}>
            <input type="checkbox" checked={form.is_active} onChange={(e) => setForm({ ...form, is_active: e.target.checked })} /> Active (can be offered to customers)
          </label>
          <div className="fu-bar" style={{ marginBottom: 0 }}>
            <button className="btn primary" onClick={save} disabled={saving || !form.title.trim()}>{saving ? 'Saving…' : 'Save offer'}</button>
            <button className="btn ghost" onClick={() => setForm(null)}>Cancel</button>
          </div>
        </div>
      )}

      {!data && !error && <div style={{ color: 'var(--muted)' }}>Loading…</div>}
      {data && !data.offers.length && !form && <div className="card" style={{ color: 'var(--muted)' }}>No offers yet. Add 4–5 and customers can be sent the ones that suit what they have had.</div>}

      <div className="ec-offers">
        {data?.offers.map((o) => (
          <div className={`card ec-offer ${o.is_active ? '' : 'ec-off'}`} key={o.id}>
            {o.image_url ? <img className="ec-offer-img" src={o.image_url} alt={o.title} /> : <div className="ec-offer-img ec-thumb-empty">No picture</div>}
            <div className="fu-head" style={{ marginTop: 10 }}>
              <h2>{o.title}</h2>
              <span className={`pill-status ${o.is_active ? 'good' : ''}`}><span className="dot" />{o.is_active ? 'Active' : 'Inactive'}</span>
            </div>
            <div style={{ fontWeight: 600 }}>{o.price != null ? `₹${o.price}` : <span className="fu-sub">No price</span>}</div>
            {o.description && <div className="fu-sub">{o.description}</div>}
            <div className="fu-sub" style={{ margin: '6px 0 10px' }}>Suits: {o.suitable_services.join(', ') || 'nothing selected (only sent to customers lapsed on everything)'}</div>
            {!o.has_image && <div className="fu-sub" style={{ color: 'var(--warn)' }}>No picture yet, so it would go out as text only.</div>}
            <div className="fu-bar" style={{ marginBottom: 0 }}>
              <button className="btn sm" onClick={() => edit(o)}>Edit</button>
              {o.is_active
                ? <button className="btn ghost sm" onClick={() => deactivate(o)}>Deactivate</button>
                : <button className="btn ghost sm" onClick={() => activate(o)}>Activate</button>}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
