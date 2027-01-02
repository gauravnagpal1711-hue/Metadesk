/**
 * Uploaded ad videos. They live on the app's volume, not in Postgres: a phone
 * video is tens of MB and would quickly fill the database.
 *
 * Files: <volume>/creative-videos/<userId>/<uuid>.<ext>. The same volume holds
 * the WhatsApp Web sessions, so uploads always leave some space free.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const MAX_VIDEO_MB = 200;
const MAX_VIDEO_BYTES = MAX_VIDEO_MB * 1024 * 1024;
const KEEP_FREE_BYTES = 500 * 1024 * 1024;

const TYPES = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };

const root = () => path.join(
  process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.WA_SESSION_DIR || '/data/wa-session',
  'creative-videos'
);

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

export const tooLargeMessage = `This video is too large. The limit is ${MAX_VIDEO_MB} MB.`;

/** Absolute path of a stored video. `file` is the creatives.video_file value. */
export function videoPath(userId, file) {
  return path.join(root(), String(userId), path.basename(file));
}

export function videoMime(file) {
  return TYPES[path.extname(file).slice(1).toLowerCase()] || 'video/mp4';
}

/** Stream a request body to disk. Returns the stored file name. */
export async function saveVideo(userId, req, originalName) {
  const ext = path.extname(originalName || '').slice(1).toLowerCase();
  if (!TYPES[ext]) throw fail(400, 'This video type is not supported. Use an MP4, MOV or WEBM file.');

  const declared = Number(req.headers['content-length'] || 0);
  if (declared > MAX_VIDEO_BYTES) throw fail(413, tooLargeMessage);

  const dir = path.join(root(), String(userId));
  await fsp.mkdir(dir, { recursive: true });
  const disk = await fsp.statfs(dir);
  if (disk.bavail * disk.bsize - (declared || MAX_VIDEO_BYTES) < KEEP_FREE_BYTES) {
    throw fail(507, 'There is not enough storage left for this video. Delete some old uploaded videos and try again.');
  }

  const file = `${randomUUID()}.${ext}`;
  const full = path.join(dir, file);
  let size = 0;
  const limit = new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length;
      cb(size > MAX_VIDEO_BYTES ? fail(413, tooLargeMessage) : null, chunk);
    }
  });
  try {
    await pipeline(req, limit, fs.createWriteStream(full));
    if (!size) throw fail(400, 'This video file is empty.');
  } catch (e) {
    await fsp.rm(full, { force: true }).catch(() => {});
    throw e;
  }
  return file;
}

export async function deleteVideo(userId, file) {
  if (!file) return;
  await fsp.rm(videoPath(userId, file), { force: true })
    .catch((e) => console.error('Could not delete an uploaded video:', e.message));
}
