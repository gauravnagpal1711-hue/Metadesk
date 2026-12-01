/**
 * Messages on their way out. A message appears in the chat the moment you press
 * send and is delivered in the background; this lives outside the drawer so
 * closing it doesn't lose a message that is still sending or has failed.
 *
 * Messages to the same lead go one at a time, in the order they were typed.
 */
import { api } from '../api.js';

let items = []; // { tempId, leadId, payload, quoted, afterId, createdAt, status: 'sending'|'failed', error }
let counter = 0;
const changeListeners = new Set();
const sentListeners = new Set();
const queues = new Map(); // leadId -> promise tail

const subscriber = (set) => (fn) => { set.add(fn); return () => set.delete(fn); };
export const subscribeOutbox = subscriber(changeListeners);
export const onMessageSent = subscriber(sentListeners);
export const getOutbox = () => items;

function setItems(next) {
  items = next;
  changeListeners.forEach((fn) => fn());
}
const patch = (tempId, changes) => setItems(items.map((i) => (i.tempId === tempId ? { ...i, ...changes } : i)));

function schedule(tempId, leadId) {
  const next = (queues.get(leadId) || Promise.resolve()).then(() => deliver(tempId));
  queues.set(leadId, next);
}

async function deliver(tempId) {
  const item = items.find((i) => i.tempId === tempId);
  if (!item || item.status !== 'sending') return;
  try {
    const row = await api.post(`/leads/${item.leadId}/messages`, item.payload);
    // Hand over the saved row before dropping the placeholder, so the chat never blinks.
    sentListeners.forEach((fn) => fn(item.leadId, row));
    setItems(items
      .filter((i) => i.tempId !== tempId)
      .map((i) => (i.leadId === item.leadId ? { ...i, afterId: Math.max(i.afterId, row.id || 0) } : i)));
  } catch (e) {
    patch(tempId, { status: 'failed', error: e.message });
  }
}

/** `afterId` = newest message id already in the chat when this one was sent. */
export function queueMessage(leadId, payload, { quoted = null, afterId = 0 } = {}) {
  const tempId = `out-${Date.now()}-${++counter}`;
  const id = Number(leadId);
  setItems([...items, { tempId, leadId: id, payload, quoted, afterId, createdAt: new Date().toISOString(), status: 'sending', error: '' }]);
  schedule(tempId, id);
}

export function retryMessage(tempId) {
  const item = items.find((i) => i.tempId === tempId);
  if (!item || item.status !== 'failed') return;
  patch(tempId, { status: 'sending', error: '' });
  schedule(tempId, item.leadId);
}

export function discardMessage(tempId) {
  setItems(items.filter((i) => i.tempId !== tempId));
}
