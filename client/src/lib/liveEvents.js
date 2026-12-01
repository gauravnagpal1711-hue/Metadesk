/**
 * One shared connection to /api/events. Subscribers get { type, leadId } when a
 * chat changes on the server, and { type: 'resync' } after a dropped connection
 * comes back (something may have been missed meanwhile).
 */
const listeners = new Set();
let source = null;
let retryTimer = null;
let dropped = false;

const emit = (event) => listeners.forEach((fn) => fn(event));

function open() {
  if (typeof window.EventSource !== 'function') return;
  source = new EventSource('/api/events');
  source.onopen = () => {
    if (dropped) emit({ type: 'resync', leadId: null });
    dropped = false;
  };
  source.onmessage = (e) => {
    try { emit(JSON.parse(e.data)); } catch { /* ignore a malformed frame */ }
  };
  source.onerror = () => {
    dropped = true;
    // The browser retries on its own unless the server answered with an error
    // status (e.g. a 502 mid-deploy) — then the source is closed for good.
    if (source?.readyState === EventSource.CLOSED) {
      source = null;
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => { if (listeners.size && !source) open(); }, 5000);
    }
  };
}

export function subscribeLive(fn) {
  listeners.add(fn);
  if (!source) open();
  return () => {
    listeners.delete(fn);
    if (!listeners.size) {
      clearTimeout(retryTimer);
      source?.close();
      source = null;
      dropped = false;
    }
  };
}

/** Runs `fn` at most once per `ms`, however many events arrive in between. */
export function throttled(fn, ms) {
  let timer = null;
  const run = () => {
    if (!timer) timer = setTimeout(() => { timer = null; fn(); }, ms);
  };
  run.cancel = () => { clearTimeout(timer); timer = null; };
  return run;
}
