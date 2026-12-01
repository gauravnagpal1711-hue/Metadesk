/**
 * Outgoing attachment prep, shared by both WhatsApp transports.
 *
 * Chrome, Edge and Safari record voice notes as Opus audio inside WebM, which
 * WhatsApp doesn't take — it wants the same Opus audio inside Ogg. Only the
 * container is rewritten here; the audio itself is copied untouched.
 */

/** Splits a base64 data URL. The type may carry parameters, as in
 *  "data:audio/webm;codecs=opus;base64,…". */
export function parseDataUrl(dataUrl) {
  const text = String(dataUrl || '');
  const comma = text.indexOf(',');
  const head = comma > 0 ? text.slice(0, comma) : '';
  if (!head.startsWith('data:') || !head.endsWith(';base64')) throw new Error('mediaData must be a base64 data URL.');
  return { mime: head.slice(5, -';base64'.length), buffer: Buffer.from(text.slice(comma + 1), 'base64') };
}

/** The bytes and type to actually hand to WhatsApp. */
export function prepareOutgoingMedia(dataUrl, mimeType) {
  const { mime, buffer } = parseDataUrl(dataUrl);
  const mimetype = mimeType || mime || 'application/octet-stream';
  if (/^audio\/webm\b/i.test(mimetype)) {
    return { buffer: webmOpusToOgg(buffer), mimetype: 'audio/ogg; codecs=opus' };
  }
  return { buffer, mimetype };
}

/* ---------- WebM (EBML) reading ---------- */

// Containers we step into; every other element is read or skipped whole.
const SEGMENT = 0x18538067, TRACKS = 0x1654ae6b, TRACK_ENTRY = 0xae, CLUSTER = 0x1f43b675, BLOCK_GROUP = 0xa0;
const CONTAINERS = new Set([SEGMENT, TRACKS, TRACK_ENTRY, CLUSTER, BLOCK_GROUP]);
const TRACK_NUMBER = 0xd7, CODEC_ID = 0x86, CODEC_PRIVATE = 0x63a2, SIMPLE_BLOCK = 0xa3, BLOCK = 0xa1;

/** EBML variable-length integer. IDs keep their marker bit, sizes drop it. */
function readVint(buf, pos, keepMarker) {
  const first = buf[pos];
  if (!first) return null;
  const length = Math.clz32(first) - 23;
  if (pos + length > buf.length) return null;
  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = !keepMarker && value === (0xff >> length);
  for (let i = 1; i < length; i++) {
    value = value * 256 + buf[pos + i];
    if (buf[pos + i] !== 0xff) allOnes = false;
  }
  return { value, length, unknown: allOnes }; // live recordings leave sizes "unknown"
}

/** Returns the Opus header and packets, or null if there's no Opus track. */
function readWebmOpus(buf) {
  const tracks = [];
  const blocks = [];
  let pos = 0;
  while (pos < buf.length) {
    const id = readVint(buf, pos, true);
    const size = id && readVint(buf, pos + id.length, false);
    if (!size) break;
    const start = pos + id.length + size.length;
    if (CONTAINERS.has(id.value)) {
      if (id.value === TRACK_ENTRY) tracks.push({});
      pos = start;
      continue;
    }
    const end = start + size.value;
    if (size.unknown || end > buf.length) break; // cut off mid-element
    const data = buf.subarray(start, end);
    const track = tracks[tracks.length - 1];
    if (id.value === TRACK_NUMBER && track) track.number = data.reduce((n, b) => n * 256 + b, 0);
    else if (id.value === CODEC_ID && track) track.codec = data.toString('latin1').replace(/\0+$/, '');
    else if (id.value === CODEC_PRIVATE && track) track.header = data;
    else if (id.value === SIMPLE_BLOCK || id.value === BLOCK) blocks.push(data);
    pos = end;
  }

  const opus = tracks.find((t) => t.codec === 'A_OPUS');
  if (!opus) return null;
  const packets = [];
  for (const block of blocks) {
    // track number, 2-byte timecode, flags, frame
    const number = readVint(block, 0, false);
    if (!number || number.value !== opus.number) continue;
    if (block[number.length + 2] & 0x06) throw new Error('Unsupported voice recording (laced audio).');
    const packet = block.subarray(number.length + 3);
    if (packet.length) packets.push(packet);
  }
  return { header: opus.header, packets };
}

/* ---------- Ogg writing ---------- */

const CRC_TABLE = Array.from({ length: 256 }, (_, i) => {
  let r = i << 24;
  for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  return r >>> 0;
});

function oggCrc(buf) {
  let crc = 0;
  for (const byte of buf) crc = ((crc << 8) ^ CRC_TABLE[(crc >>> 24) ^ byte]) >>> 0;
  return crc;
}

/** A packet occupies one 255-byte segment per full 255 bytes, plus a final short one. */
const segmentsFor = (length) => Math.floor(length / 255) + 1;

function oggPage(packets, { flags = 0, granule = 0, sequence }) {
  const lacing = [];
  for (const p of packets) {
    for (let i = 1; i < segmentsFor(p.length); i++) lacing.push(255);
    lacing.push(p.length % 255);
  }
  const head = Buffer.alloc(27 + lacing.length);
  head.write('OggS', 0);
  head[5] = flags; // 2 = first page, 4 = last page
  head.writeBigUInt64LE(BigInt(granule), 6);
  head.writeUInt32LE(1, 14); // stream serial
  head.writeUInt32LE(sequence, 18);
  head[26] = lacing.length;
  Buffer.from(lacing).copy(head, 27);
  const page = Buffer.concat([head, ...packets]);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}

/** Length of one Opus packet in 48 kHz samples, from its first byte(s) (RFC 6716 §3.1). */
function opusSamples(packet) {
  const config = packet[0] >> 3;
  const frame = config < 12 ? [480, 960, 1920, 2880][config % 4]
    : config < 16 ? [480, 960][config % 2]
    : [120, 240, 480, 960][config % 4];
  const code = packet[0] & 3;
  const frames = code === 0 ? 1 : code === 3 ? packet[1] & 0x3f : 2;
  return frame * frames;
}

function defaultOpusHead() {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0);
  head[8] = 1; // version
  head[9] = 1; // mono
  head.writeUInt32LE(48000, 12);
  return head;
}

export function webmOpusToOgg(webm) {
  const audio = readWebmOpus(webm);
  if (!audio) return failed('no Opus audio found');
  if (!audio.packets.length) return failed('it is empty');

  const vendor = Buffer.from('ads-desk');
  const tags = Buffer.alloc(16 + vendor.length);
  tags.write('OpusTags', 0);
  tags.writeUInt32LE(vendor.length, 8);
  vendor.copy(tags, 12); // followed by a zero comment count

  const pages = [
    oggPage([audio.header || defaultOpusHead()], { flags: 2, sequence: 0 }),
    oggPage([tags], { sequence: 1 })
  ];
  let batch = [];
  let segments = 0;
  let granule = 0;
  const flush = (flags = 0) => {
    pages.push(oggPage(batch, { flags, granule, sequence: pages.length }));
    batch = [];
    segments = 0;
  };
  for (const packet of audio.packets) {
    const need = segmentsFor(packet.length);
    if (need > 255) return failed('a frame is too large');
    if (batch.length >= 50 || segments + need > 255) flush();
    batch.push(packet);
    segments += need;
    granule += opusSamples(packet);
  }
  flush(4);
  return Buffer.concat(pages);
}

function failed(why) {
  throw new Error(`Could not convert the voice recording: ${why}.`);
}
