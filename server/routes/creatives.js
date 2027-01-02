import express from 'express';
import { q } from '../db.js';
import { generateImage, generateCopy, imageProvider, copyProvider, videoProvider, startVideo, pollVideo } from '../services/ai.js';
import { syncBriefForCreative } from './campaignBriefs.js';
import { saveVideo, deleteVideo, videoPath, videoMime } from '../services/creativeVideos.js';

export const creativesRouter = express.Router();

creativesRouter.get('/providers', (req, res) => {
  res.json({ image: imageProvider(), copy: copyProvider(), video: videoProvider() });
});

creativesRouter.get('/', async (req, res, next) => {
  try {
    const { rows } = await q(
      'SELECT * FROM creatives WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200',
      [req.user.id]
    );
    res.json(rows);
  } catch (e) {
    next(e);
  }
});

/** Write headline / primary text / CTA and a stronger image prompt. */
creativesRouter.post('/copy', async (req, res, next) => {
  try {
    const { brief, offer, audience, language } = req.body || {};
    if (!brief) return res.status(400).json({ error: 'Describe what you are advertising.' });
    res.json(await generateCopy(brief, { offer, audience, language }));
  } catch (e) {
    next(e);
  }
});

/** Generate an image and store it as an unsaved 'review' draft (auto-deleted
 *  after 30 days unless the user Saves it). */
creativesRouter.post('/image', async (req, res, next) => {
  try {
    const { prompt, size, referenceImage, referenceImages, headline, primary_text, cta } = req.body || {};
    if (!prompt) return res.status(400).json({ error: 'Write a prompt first.' });
    const { provider, dataUrl } = await generateImage(prompt, { size, referenceImage, referenceImages });
    const { rows } = await q(
      `INSERT INTO creatives (kind, prompt, headline, primary_text, cta, provider, image_data, status, review_expires_at, user_id)
       VALUES ('image',$1,$2,$3,$4,$5,$6,'review', now() + interval '30 days', $7) RETURNING *`,
      [prompt, headline || null, primary_text || null, cta || null, provider, dataUrl, req.user.id]
    );
    res.json(rows[0]);
  } catch (e) {
    next(e);
  }
});

/** Kick off a Veo video job and store it as an unsaved 'review' draft (auto-
 *  deleted after 30 days unless the user Saves it). Poll POST /:id/video/poll
 *  to find out when it's ready. */
creativesRouter.post('/video', async (req, res, next) => {
  try {
    const { prompt, aspectRatio, referenceImage, referenceImages, headline, primary_text, cta } = req.body || {};
    if (!prompt) return res.status(400).json({ error: 'Write a prompt first.' });
    const { provider, operationName } = await startVideo(prompt, { aspectRatio, referenceImage, referenceImages });
    const { rows } = await q(
      `INSERT INTO creatives (kind, prompt, headline, primary_text, cta, provider, video_status, video_operation_name, status, review_expires_at, user_id)
       VALUES ('video',$1,$2,$3,$4,$5,'pending',$6,'review', now() + interval '30 days', $7) RETURNING *`,
      [prompt, headline || null, primary_text || null, cta || null, provider, operationName, req.user.id]
    );
    res.json(rows[0]);
  } catch (e) {
    next(e);
  }
});

/** Check on a pending video job; fills in video_url once Veo finishes. */
creativesRouter.post('/:id/video/poll', async (req, res, next) => {
  try {
    const { rows } = await q('SELECT * FROM creatives WHERE id=$1 AND user_id=$2', [req.params.id, req.user.id]);
    const creative = rows[0];
    if (!creative) return res.status(404).json({ error: 'That creative no longer exists.' });
    if (creative.video_status !== 'pending' || !creative.video_operation_name) return res.json(creative);

    const result = await pollVideo(creative.video_operation_name);
    if (!result.done) return res.json(creative);

    const { rows: updated } = await q(
      `UPDATE creatives SET
         video_status = $3,
         video_url = COALESCE($4, video_url),
         video_error = $5
       WHERE id = $1 AND user_id = $2 RETURNING *`,
      [req.params.id, req.user.id, result.error ? 'failed' : 'ready', result.dataUrl || null, result.error || null]
    );
    res.json(updated[0]);
  } catch (e) {
    next(e);
  }
});

/** Save artwork you generated elsewhere (ChatGPT, Canva, a designer). */
creativesRouter.post('/upload', async (req, res, next) => {
  try {
    const { imageData, prompt, headline, primary_text, cta } = req.body || {};
    if (!imageData) return res.status(400).json({ error: 'Choose an image file first.' });
    const { rows } = await q(
      `INSERT INTO creatives (kind, prompt, headline, primary_text, cta, provider, image_data, user_id)
       VALUES ('image',$1,$2,$3,$4,'manual',$5,$6) RETURNING *`,
      [prompt || 'Uploaded artwork', headline || null, primary_text || null, cta || null, imageData, req.user.id]
    );
    res.json(rows[0]);
  } catch (e) {
    next(e);
  }
});

/** Save a video made elsewhere. The request body is the raw file, and ?name= is
 *  its original file name. */
creativesRouter.post('/upload-video', async (req, res, next) => {
  let file;
  try {
    const name = String(req.query.name || '');
    file = await saveVideo(req.user.id, req, name);
    const { rows } = await q(
      `INSERT INTO creatives (id, kind, prompt, provider, video_url, video_file, video_status, user_id)
       SELECT n, 'video', $1, 'manual', '/api/creatives/' || n || '/video', $2, 'ready', $3
       FROM nextval(pg_get_serial_sequence('creatives', 'id')) AS n RETURNING *`,
      ['Uploaded video', file, req.user.id]
    );
    res.json(rows[0]);
  } catch (e) {
    if (file) await deleteVideo(req.user.id, file);
    if (e.status) return res.status(e.status).json({ error: e.message });
    next(e);
  }
});

/** Play or download an uploaded video (sendFile handles seeking). */
creativesRouter.get('/:id/video', async (req, res, next) => {
  try {
    const { rows } = await q('SELECT video_file FROM creatives WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    const file = rows[0]?.video_file;
    if (!file) return res.status(404).json({ error: 'That video no longer exists.' });
    res.sendFile(videoPath(req.user.id, file), {
      cacheControl: false,
      headers: {
        'Content-Type': videoMime(file),
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff'
      }
    }, (err) => {
      if (!err || res.headersSent) return;
      if (err.status === 404) res.status(404).json({ error: 'That video file is missing. Upload it again.' });
      else next(err);
    });
  } catch (e) {
    next(e);
  }
});

/** Save an unsaved 'review' draft to the gallery for good: clears the 30-day
 *  expiry and moves it into the normal 'draft' state (Approve is still separate). */
creativesRouter.post('/:id/keep', async (req, res, next) => {
  try {
    const { rows } = await q(
      `UPDATE creatives SET status = 'draft', review_expires_at = NULL
       WHERE id = $1 AND user_id = $2 AND status = 'review' RETURNING *`,
      [req.params.id, req.user.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'That draft is no longer waiting to be saved.' });
    res.json(rows[0]);
  } catch (e) {
    next(e);
  }
});

creativesRouter.patch('/:id', async (req, res, next) => {
  try {
    const {
      status, headline, primary_text, cta, label, cta_type,
      destination_type, destination_value, link_url, campaign_defaults
    } = req.body || {};
    const { rows } = await q(
      `UPDATE creatives SET
         status = COALESCE($3, status),
         headline = COALESCE($4, headline),
         primary_text = COALESCE($5, primary_text),
         cta = COALESCE($6, cta),
         label = COALESCE($7, label),
         cta_type = COALESCE($8, cta_type),
         destination_type = COALESCE($9, destination_type),
         destination_value = COALESCE($10, destination_value),
         link_url = COALESCE($11, link_url),
         campaign_defaults = COALESCE($12::jsonb, campaign_defaults)
       WHERE id = $1 AND user_id = $2 RETURNING *`,
      [
        req.params.id, req.user.id, status, headline, primary_text, cta, label, cta_type,
        destination_type, destination_value, link_url,
        campaign_defaults !== undefined ? JSON.stringify(campaign_defaults) : null
      ]
    );
    if (!rows.length) return res.status(404).json({ error: 'That creative no longer exists.' });
    // Keep this creative's campaign brief in step (created / updated / left alone).
    const brief = await syncBriefForCreative(req.user.id, rows[0].id).catch(() => null);
    res.json({ ...rows[0], brief });
  } catch (e) {
    next(e);
  }
});

creativesRouter.delete('/:id', async (req, res, next) => {
  try {
    const { rows } = await q(
      'DELETE FROM creatives WHERE id = $1 AND user_id = $2 RETURNING video_file',
      [req.params.id, req.user.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'That creative no longer exists.' });
    await deleteVideo(req.user.id, rows[0].video_file);
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

/** Sweep unsaved 'review' drafts whose 30-day window has passed. Runs on a
 *  timer from index.js; safe to call anytime. */
export async function pruneExpiredReviewDrafts() {
  try {
    const { rowCount } = await q(
      `DELETE FROM creatives
       WHERE status = 'review' AND review_expires_at IS NOT NULL AND review_expires_at < now()`
    );
    if (rowCount) console.log(`[Creatives] Auto-deleted ${rowCount} expired unsaved draft(s).`);
  } catch (e) {
    console.error('Creative draft prune failed:', e.message);
  }
}
