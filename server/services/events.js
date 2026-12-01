/**
 * "Something changed" pushes to a user's open browser tabs over Server-Sent
 * Events, so chats update the moment a message arrives instead of on the next
 * poll. In-process only — fine while the app runs as a single instance.
 *
 * Events carry no message content, just what to re-fetch:
 *   { type: 'message', leadId }  a message was added or removed
 *   { type: 'status',  leadId }  ticks / reaction / star changed
 * leadId null means "possibly any lead" (e.g. a history sync).
 */
const clients = new Map(); // userId -> Set<res>
const HEARTBEAT_MS = 25000; // keeps proxies from closing an idle stream

export function eventStream(req, res) {
  const userId = req.user.id;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('retry: 3000\n\n');

  let set = clients.get(userId);
  if (!set) clients.set(userId, (set = new Set()));
  set.add(res);

  const beat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
  req.on('close', () => {
    clearInterval(beat);
    set.delete(res);
    if (!set.size) clients.delete(userId);
  });
}

export function publish(userId, type, leadId = null) {
  const set = clients.get(userId);
  if (!set) return;
  const data = `data: ${JSON.stringify({ type, leadId })}\n\n`;
  for (const res of set) res.write(data);
}
