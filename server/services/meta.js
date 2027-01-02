/**
 * Meta Marketing Graph API wrapper — per tenant.
 *
 * Each user connects their own Facebook account. The connection (token + ad
 * account + page) lives in the `meta_connections` table, one row per user, and
 * is loaded with loadConnection(userId).
 *
 * Every Graph call takes an explicit `conn` object so nothing is shared between
 * tenants.
 */
import { openAsBlob } from 'node:fs';
import path from 'node:path';
import { q, getSetting, setSetting } from '../db.js';

const VERSION = process.env.META_API_VERSION || 'v21.0';
const BASE = `https://graph.facebook.com/${VERSION}`;
const WA_SETTING_KEY = 'campaign_wa_number';
const SHOP_LOCATION_KEY = 'shop_location';

/* ---------- connection storage (per user) ---------- */

function rowToConn(r) {
  if (!r) return null;
  return {
    accessToken: r.access_token || null,
    adAccountId: r.ad_account_id || null,
    pageId: r.page_id || null,
    pageToken: r.page_token || null,
    name: r.fb_name || null,
    fbUserId: r.fb_user_id || null,
    connectedAt: r.connected_at || null,
    expiresAt: r.expires_at || null
  };
}

const EMPTY_CONN = {
  accessToken: null, adAccountId: null, pageId: null, pageToken: null,
  name: null, fbUserId: null, connectedAt: null, expiresAt: null
};

/**
 * Load a user's Meta connection from the meta_connections table.
 * One row per tenant; no row means "not connected" (an explicit disconnect,
 * or never connected). The legacy env-var fallback for the first user was
 * removed — it made Disconnect impossible to persist while META_ACCESS_TOKEN
 * lingered in the environment.
 */
export async function loadConnection(userId) {
  if (!userId) return { ...EMPTY_CONN };
  const { rows } = await q('SELECT * FROM meta_connections WHERE user_id = $1', [userId]);
  if (rows.length) return rowToConn(rows[0]);
  return { ...EMPTY_CONN };
}

/** Merge a patch into a user's connection row. */
export async function saveConnection(userId, patch = {}) {
  const cur = (await q('SELECT * FROM meta_connections WHERE user_id = $1', [userId])).rows[0];
  const next = {
    access_token: patch.accessToken !== undefined ? patch.accessToken : cur?.access_token ?? null,
    fb_user_id: patch.fbUserId !== undefined ? patch.fbUserId : cur?.fb_user_id ?? null,
    fb_name: patch.name !== undefined ? patch.name : cur?.fb_name ?? null,
    ad_account_id: patch.adAccountId !== undefined ? patch.adAccountId : cur?.ad_account_id ?? null,
    page_id: patch.pageId !== undefined ? patch.pageId : cur?.page_id ?? null,
    page_token: patch.pageToken !== undefined ? patch.pageToken : cur?.page_token ?? null,
    expires_at: patch.expiresAt !== undefined ? patch.expiresAt : cur?.expires_at ?? null
  };
  await q(
    `INSERT INTO meta_connections (user_id, access_token, fb_user_id, fb_name, ad_account_id, page_id, page_token, expires_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now())
     ON CONFLICT (user_id) DO UPDATE SET
       access_token=EXCLUDED.access_token, fb_user_id=EXCLUDED.fb_user_id, fb_name=EXCLUDED.fb_name,
       ad_account_id=EXCLUDED.ad_account_id, page_id=EXCLUDED.page_id, page_token=EXCLUDED.page_token,
       expires_at=EXCLUDED.expires_at, updated_at=now()`,
    [userId, next.access_token, next.fb_user_id, next.fb_name, next.ad_account_id, next.page_id, next.page_token, next.expires_at]
  );
  return loadConnection(userId);
}

export async function clearConnection(userId) {
  await q('DELETE FROM meta_connections WHERE user_id = $1', [userId]);
}

/** True when a connection can actually call the Marketing API. */
export function connConfigured(conn) {
  return Boolean(conn && conn.accessToken && conn.adAccountId);
}

/** Connection minus the token, for sending to the client. */
export function safeConn(conn) {
  const c = conn || EMPTY_CONN;
  return {
    name: c.name,
    fbUserId: c.fbUserId,
    adAccountId: c.adAccountId,
    pageId: c.pageId,
    connectedAt: c.connectedAt,
    expiresAt: c.expiresAt ?? null,
    hasToken: Boolean(c.accessToken)
  };
}

/* ---------- Graph plumbing ---------- */

function accountId(conn) {
  const id = conn?.adAccountId || '';
  return id.startsWith('act_') ? id : `act_${id}`;
}

async function graph(pathname, { method = 'GET', params = {}, body, form, token, conn } = {}) {
  const useToken = token || conn?.accessToken;
  if (!useToken) throw new Error('Meta is not connected. Open the Facebook tab and sign in with Facebook.');
  const url = new URL(`${BASE}/${pathname.replace(/^\//, '')}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  url.searchParams.set('access_token', useToken);

  const init = { method, headers: {} };
  if (form) {
    // Some Graph endpoints (leadgen_forms is the notorious one) reject a nested
    // JSON body and only accept form-urlencoded params with each nested field as
    // a JSON string. Failure mode is a contentless code-1 "unknown error".
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) {
      if (v === undefined || v === null) continue;
      usp.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = usp.toString();
  } else if (body) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = json?.error || {};
    let fields;
    try {
      const bfs = typeof e.error_data === 'string' ? JSON.parse(e.error_data) : e.error_data;
      const spec = bfs?.blame_field_specs || e.error_data?.blame_field_specs;
      if (Array.isArray(spec)) fields = spec.flat().filter(Boolean).join(', ');
    } catch { /* ignore */ }
    const msg = [
      e.message || `Meta API returned ${res.status}`,
      e.error_user_msg && e.error_user_msg !== e.message ? `— ${e.error_user_msg}` : null,
      e.error_subcode ? `(subcode ${e.error_subcode})` : null,
      fields ? `[field: ${fields}]` : null
    ].filter(Boolean).join(' ');
    const err = new Error(msg);
    err.metaError = e;
    throw err;
  }
  return json;
}

/* ---------- campaigns ---------- */

/** Every campaign in the ad account, with 30-day performance merged in. */
export async function listCampaigns(conn) {
  const fields = 'id,name,objective,status,effective_status,daily_budget,lifetime_budget,created_time';
  const campaigns = await graph(`${accountId(conn)}/campaigns`, { conn, params: { fields, limit: 200 } });

  const insights = await graph(`${accountId(conn)}/insights`, {
    conn,
    params: {
      level: 'campaign',
      fields: 'campaign_id,spend,impressions,clicks,ctr,actions,cost_per_action_type',
      date_preset: 'last_30d',
      limit: 500
    }
  }).catch(() => ({ data: [] }));

  const byCampaign = new Map();
  for (const row of insights.data || []) byCampaign.set(row.campaign_id, row);

  return (campaigns.data || []).map((c) => {
    const i = byCampaign.get(c.id) || {};
    const RESULT_ACTION_TYPES = ['onsite_conversion.messaging_conversation_started_7d', 'onsite_conversion.total_messaging_connection', 'lead'];
    const valueFor = (type) => Number((i.actions || []).find((a) => a.action_type === type)?.value || 0);
    const resultType = RESULT_ACTION_TYPES.find((t) => valueFor(t) > 0) || 'lead';
    const leadAction = { value: valueFor(resultType) };
    const leadCost = (i.cost_per_action_type || []).find((a) => a.action_type === resultType);
    return {
      id: c.id,
      name: c.name,
      objective: c.objective,
      status: c.status,
      effective_status: c.effective_status,
      daily_budget: c.daily_budget ? Number(c.daily_budget) / 100 : null,
      lifetime_budget: c.lifetime_budget ? Number(c.lifetime_budget) / 100 : null,
      spend: Number(i.spend || 0),
      impressions: Number(i.impressions || 0),
      clicks: Number(i.clicks || 0),
      ctr: Number(i.ctr || 0),
      leads_count: Number(leadAction?.value || 0),
      cpl: Number(leadCost?.value || 0),
      raw: c
    };
  });
}

/** Ad sets inside one campaign. */
export async function listAdSets(conn, campaignId) {
  const data = await graph(`${campaignId}/adsets`, {
    conn,
    params: {
      fields: 'id,name,status,daily_budget,lifetime_budget,optimization_goal,billing_event,start_time,end_time,promoted_object,targeting',
      limit: 100
    }
  });
  return (data.data || []).map((a) => ({
    ...a,
    daily_budget: a.daily_budget ? Number(a.daily_budget) / 100 : null,
    lifetime_budget: a.lifetime_budget ? Number(a.lifetime_budget) / 100 : null
  }));
}

/** Ads inside one campaign (id + status). */
export async function listAds(conn, campaignId) {
  const data = await graph(`${campaignId}/ads`, {
    conn,
    params: { fields: 'id,name,status,effective_status', limit: 200 }
  });
  return data.data || [];
}

/**
 * Turn a whole campaign on: the campaign, its ad sets and their ads all need to
 * be ACTIVE for Meta to deliver. Our launcher builds all three PAUSED, so
 * flipping only the campaign leaves the ad "Processing" and off.
 */
export async function activateCampaignTree(conn, campaignId) {
  await setStatus(conn, campaignId, 'ACTIVE');
  const adsets = await listAdSets(conn, campaignId).catch(() => []);
  for (const a of adsets) {
    if (a.status !== 'ACTIVE') await setStatus(conn, a.id, 'ACTIVE').catch(() => {});
  }
  const ads = await listAds(conn, campaignId).catch(() => []);
  for (const ad of ads) {
    if (ad.status !== 'ACTIVE') await setStatus(conn, ad.id, 'ACTIVE').catch(() => {});
  }
}

/** Pause / resume a campaign or ad set. status is ACTIVE or PAUSED. */
export async function setStatus(conn, objectId, status) {
  return graph(objectId, { conn, method: 'POST', params: { status } });
}

/** Budget is passed in rupees/dollars; Meta wants minor units. */
export async function setDailyBudget(conn, objectId, amount) {
  return graph(objectId, { conn, method: 'POST', params: { daily_budget: Math.round(Number(amount) * 100) } });
}

export async function renameObject(conn, objectId, name) {
  return graph(objectId, { conn, method: 'POST', params: { name } });
}

export async function deleteObject(conn, objectId) {
  return graph(objectId, { conn, method: 'DELETE' });
}

/* ---------- creating a campaign from a brief (all PAUSED) ---------- */

const GENDER_CODE = { female: 2, male: 1 };

/** Turn a stored brief.audience blob into a Meta targeting spec. */
export function buildTargeting(audience = {}) {
  // Meta no longer lets audiences that include under-18s use anything but age and
  // city-or-larger locations — interests or a PIN/radius area are rejected with
  // subcode 3858683 on targeting_age_min. These ads always use a radius and often
  // interests, so the floor is 18 (an AI-drafted brief once carried 16).
  const ageMin = Math.max(18, Number(audience.age_min) || 18);
  const t = {
    age_min: ageMin,
    age_max: Math.min(65, Math.max(ageMin, Number(audience.age_max) || 65))
  };
  const genders = (audience.genders || []).map((g) => GENDER_CODE[g]).filter(Boolean);
  if (genders.length === 1) t.genders = genders; // omit = all

  if (audience.location_mode === 'cities' && Array.isArray(audience.locations) && audience.locations.length) {
    t.geo_locations = {
      cities: audience.locations.map((l) => {
        const city = { key: String(l.key) };
        const r = Number(l.radius_km);
        // Meta only accepts a city radius of 17–80 km; outside that, omit it and
        // let Meta use the city's own boundary.
        if (r >= 17 && r <= 80) { city.radius = r; city.distance_unit = 'kilometer'; }
        return city;
      })
    };
  } else if (audience.radius_center) {
    t.geo_locations = {
      custom_locations: [{
        latitude: audience.radius_center.lat ?? audience.radius_center.latitude,
        longitude: audience.radius_center.lng ?? audience.radius_center.longitude,
        radius: Number(audience.radius_km) || 10,
        distance_unit: 'kilometer'
      }]
    };
  }

  const interests = (audience.interests || [])
    .filter((i) => i && i.id)
    .map((i) => ({ id: String(i.id), name: i.name }));
  if (interests.length) t.flexible_spec = [{ interests }];

  // Meta requires an explicit choice on Advantage audience expansion.
  // 0 = keep the manual targeting above as-is.
  t.targeting_automation = { advantage_audience: 0 };

  return t;
}

export async function createCampaign(conn, { name, objective }) {
  return graph(`${accountId(conn)}/campaigns`, {
    conn,
    method: 'POST',
    body: {
      name,
      objective: objective || 'OUTCOME_LEADS',
      status: 'PAUSED',
      special_ad_categories: [],
      // Budget lives on the ad set (no campaign budget), so Meta requires this
      // flag to be explicit. false = each ad set keeps its own budget.
      is_adset_budget_sharing_enabled: false
    }
  });
}

/**
 * Ad set for a brief launch, always PAUSED. `destination` picks the flavour:
 *   'whatsapp'  → CONVERSATIONS goal, WHATSAPP destination (click-to-WhatsApp)
 *   'lead_form' → LEAD_GENERATION goal, ON_AD destination (Instant Form). This
 *                 matches a known-good ad set in the account; the caller must
 *                 pass a lead-valid optimizationGoal (never a stale CONVERSATIONS
 *                 left over from a WhatsApp creative) or Meta rejects it
 *                 (subcode 2490408 on optimization_goal).
 * Both promote the connected page.
 */
export async function createAdSet(conn, {
  name, campaignId, dailyBudgetRupees, optimizationGoal, pageId, targeting,
  bidCapRupees, startAt, endAt, destination = 'whatsapp'
}) {
  const isLeadForm = destination === 'lead_form';
  // Meta mandates Advantage+ Audience for LEAD_GENERATION and rejects an ad set
  // that sets advantage_audience:0 — with the error mis-blamed on
  // optimization_goal (subcode 2490408). buildTargeting always writes a 0, so
  // force it back on for the lead-form path.
  const adSetTargeting = isLeadForm
    ? { ...targeting, targeting_automation: { ...(targeting.targeting_automation || {}), advantage_audience: 1 } }
    : targeting;
  const body = {
    name,
    campaign_id: campaignId,
    daily_budget: Math.round(Number(dailyBudgetRupees) * 100),
    billing_event: 'IMPRESSIONS',
    optimization_goal: optimizationGoal || (isLeadForm ? 'LEAD_GENERATION' : 'CONVERSATIONS'),
    destination_type: isLeadForm ? 'ON_AD' : 'WHATSAPP',
    promoted_object: { page_id: String(pageId) },
    targeting: adSetTargeting,
    status: 'PAUSED'
  };
  if (bidCapRupees) {
    body.bid_amount = Math.round(Number(bidCapRupees) * 100);
    body.bid_strategy = 'LOWEST_COST_WITH_BID_CAP';
  } else {
    // Automatic bidding, no cap — otherwise Meta demands a bid amount.
    body.bid_strategy = 'LOWEST_COST_WITHOUT_CAP';
  }
  if (startAt) body.start_time = new Date(startAt).toISOString();
  if (endAt) body.end_time = new Date(endAt).toISOString();
  return graph(`${accountId(conn)}/adsets`, { conn, method: 'POST', body });
}

/** Upload a data-URL image to the ad account, returns its image hash. */
export async function uploadAdImage(conn, dataUrl) {
  const m = /^data:([^;]+);base64,(.*)$/.exec(dataUrl || '');
  if (!m) throw new Error('The creative has no usable image to upload.');
  const res = await graph(`${accountId(conn)}/adimages`, { conn, method: 'POST', body: { bytes: m[2] } });
  const first = res.images && Object.values(res.images)[0];
  if (!first?.hash) throw new Error('Meta did not return an image hash for the creative.');
  return first.hash;
}

/**
 * Upload a video to the ad account (multipart). Returns the video id. `video` is
 * a data URL (AI-generated) or { path, mime } for an uploaded file on disk.
 * Meta processes the video asynchronously — the id is usable straight away for a
 * PAUSED ad, but the thumbnail (getVideoThumbnail) takes a few more seconds.
 */
export async function uploadAdVideo(conn, video) {
  let blob;
  let fileName = 'creative.mp4';
  if (video?.path) {
    blob = await openAsBlob(video.path, { type: video.mime })
      .catch(() => { throw new Error('The uploaded video file is missing. Upload it again.'); });
    fileName = `creative${path.extname(video.path)}`;
  } else {
    const m = /^data:([^;]+);base64,(.*)$/.exec(video || '');
    if (!m) throw new Error('The creative has no usable video to upload.');
    blob = new Blob([Buffer.from(m[2], 'base64')], { type: m[1] || 'video/mp4' });
  }
  const form = new FormData();
  form.append('access_token', conn.accessToken);
  form.append('name', 'Ads Desk creative');
  form.append('source', blob, fileName);
  const res = await fetch(`${BASE}/${accountId(conn)}/advideos`, { method: 'POST', body: form });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.id) throw new Error(json?.error?.message || 'Meta rejected the video upload.');
  return json.id;
}

/**
 * Poll a freshly uploaded video for a usable thumbnail URL. Meta generates these
 * within a few seconds of the upload; we wait up to ~75s. A video ad creative
 * needs a thumbnail (image_url), so a null here is a real failure.
 */
export async function getVideoThumbnail(conn, videoId) {
  for (let i = 0; i < 15; i++) {
    const data = await graph(videoId, { conn, params: { fields: 'thumbnails{uri,is_preferred}' } }).catch(() => ({}));
    const thumbs = data?.thumbnails?.data || [];
    const pick = thumbs.find((t) => t.is_preferred) || thumbs[0];
    if (pick?.uri) return pick.uri;
    await new Promise((r) => setTimeout(r, 5000));
  }
  return null;
}

/** Click-to-WhatsApp ad creative from the page + an uploaded image or video. */
export async function createCreative(conn, { name, pageId, message, imageHash, videoId, thumbnailUrl, waNumber }) {
  const link = `https://api.whatsapp.com/send?phone=${waNumber}`;
  const spec = videoId
    // video_data rejects a top-level `link` — the WhatsApp destination rides on
    // the call_to_action value instead.
    ? {
        video_data: {
          video_id: String(videoId),
          message: message || '',
          image_url: thumbnailUrl,
          call_to_action: { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP', link } }
        }
      }
    : {
        link_data: {
          message: message || '',
          image_hash: imageHash,
          link,
          call_to_action: { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } }
        }
      };
  return graph(`${accountId(conn)}/adcreatives`, {
    conn,
    method: 'POST',
    body: { name, object_story_spec: { page_id: String(pageId), ...spec } }
  });
}

/**
 * Instant-Form ad creative (image or video): tapping the CTA opens the lead form
 * on Facebook. `link` is Meta's documented placeholder for lead ads — the form id
 * in the call_to_action is what actually drives it.
 */
export async function createLeadFormCreative(conn, { name, pageId, message, imageHash, videoId, thumbnailUrl, leadFormId, ctaType }) {
  const cta = { type: ctaType || 'SIGN_UP', value: { lead_gen_form_id: String(leadFormId) } };
  const spec = videoId
    ? { video_data: { video_id: String(videoId), message: message || '', call_to_action: cta, image_url: thumbnailUrl } }
    : { link_data: { message: message || '', image_hash: imageHash, link: 'https://fb.me/', call_to_action: cta } };
  return graph(`${accountId(conn)}/adcreatives`, {
    conn,
    method: 'POST',
    body: { name, object_story_spec: { page_id: String(pageId), ...spec } }
  });
}

export async function createAd(conn, { name, adsetId, creativeId }) {
  return graph(`${accountId(conn)}/ads`, {
    conn,
    method: 'POST',
    body: { name, adset_id: adsetId, creative: { creative_id: creativeId }, status: 'PAUSED' }
  });
}

/** Every lead-gen form attached to the page. Uses the page token when we have one. */
export async function listLeadForms(conn, pageId) {
  const id = pageId || conn?.pageId;
  if (!id) throw new Error('No Facebook page selected. Pick one on the Facebook tab.');
  const data = await graph(`${id}/leadgen_forms`, {
    conn,
    params: { fields: 'id,name,status,leads_count,questions', limit: 200 },
    token: conn?.pageToken || undefined
  });
  return (data.data || []).map((f) => ({
    id: f.id,
    name: f.name,
    status: f.status,
    leads_count: f.leads_count,
    fields: (f.questions || []).map((qq) => qq.type)
  }));
}

/* ---------- in-app campaign builder helpers ---------- */

/* Meta's location search returns PIN codes (type "zip") with NO coordinates, but
   the ad is targeted as "a radius around a point" — so a PIN is useless until we
   know where it is. OpenStreetMap's Nominatim turns it into lat/lng. Its usage
   policy asks for a descriptive User-Agent and at most 1 request/second, so calls
   are queued ~1.1 s apart and successful lookups are cached. */
const geocodeCache = new Map();
let geocodeChain = Promise.resolve();

function nominatim(params) {
  const run = async () => {
    const url = 'https://nominatim.openstreetmap.org/search?' + new URLSearchParams({
      format: 'jsonv2', limit: '1', addressdetails: '1', ...params
    });
    const res = await fetch(url, {
      headers: { 'User-Agent': 'AdsDesk/1.0 (PIN code lookup)', 'Accept-Language': 'en' },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) throw new Error(`Geocoder returned ${res.status}`);
    return res.json();
  };
  const result = geocodeChain.then(run);
  // geocodeChain must never reject, or every later lookup would fail with it.
  geocodeChain = result.then(() => null, () => null).then(() => new Promise((r) => setTimeout(r, 1100)));
  return result;
}

/** { postalcode?, q?, country? } -> { latitude, longitude, city, region, country_code } or null. */
export async function geocodePlace({ postalcode, q: text, country } = {}) {
  const cc = /^[a-z]{2}$/i.test(country || '') ? country.toLowerCase() : '';
  const pc = String(postalcode || '').trim().slice(0, 12);
  const free = String(text || '').trim().slice(0, 150);
  if (!pc && !free) return null;
  const key = `${pc}|${free}|${cc}`;
  if (geocodeCache.has(key)) return geocodeCache.get(key);

  const params = pc ? { postalcode: pc } : { q: free };
  if (cc) params.countrycodes = cc;
  const row = (await nominatim(params))?.[0];
  if (!row || !row.lat || !row.lon) return null;

  const a = row.address || {};
  const out = {
    latitude: Number(row.lat),
    longitude: Number(row.lon),
    city: a.city || a.town || a.village || a.state_district || a.county || null,
    region: a.state || null,
    country_code: (a.country_code || cc || '').toUpperCase() || null
  };
  geocodeCache.set(key, out); // misses and failures are not cached, so a retry can succeed
  return out;
}

export async function searchGeo(conn, qStr) {
  if (!qStr || !qStr.trim()) return [];
  // An Indian PIN code is exactly 6 digits. Resolve it straight to a point — this
  // is what makes it selectable — and only fall back to Meta's search if that fails.
  if (/^\d{6}$/.test(qStr.trim())) {
    try {
      const g = await geocodePlace({ postalcode: qStr.trim(), country: 'in' });
      if (g) {
        return [{
          key: `IN:${qStr.trim()}`,
          name: qStr.trim(),
          type: 'zip',
          region: g.region,
          country_code: 'IN',
          primary_city: g.city,
          latitude: g.latitude,
          longitude: g.longitude
        }];
      }
    } catch { /* fall through to Meta's own search */ }
  }
  const isPin = /^\d{4,10}$/.test(qStr.trim());
  const data = await graph('search', {
    conn,
    params: {
      type: 'adgeolocation',
      q: qStr.trim(),
      location_types: JSON.stringify(isPin ? ['zip'] : ['city', 'region', 'zip']),
      limit: 8
    }
  });
  return (data.data || []).map((g) => ({
    key: g.key,
    name: g.name,
    type: g.type,
    region: g.region || null,
    country_code: g.country_code || null,
    primary_city: g.primary_city || null,
    latitude: g.latitude ?? null,
    longitude: g.longitude ?? null
  }));
}

export async function searchInterests(conn, qStr) {
  if (!qStr || !qStr.trim()) return [];
  const data = await graph('search', { conn, params: { type: 'adinterest', q: qStr.trim(), limit: 10 } });
  return (data.data || []).map((i) => ({
    id: i.id,
    name: i.name,
    audience_size: i.audience_size_lower_bound || i.audience_size || null,
    path: i.path || []
  }));
}

/* ---------- per-user settings (no Meta call) ---------- */

/** The shopkeeper's saved shop location — every campaign defaults to "near here". */
export async function getShopLocation(userId) {
  try {
    return (await getSetting(userId, SHOP_LOCATION_KEY, null)) || null;
  } catch {
    return null;
  }
}

export async function setShopLocation(userId, loc) {
  if (loc && loc.lat != null && loc.lng != null) {
    await setSetting(userId, SHOP_LOCATION_KEY, {
      lat: Number(loc.lat),
      lng: Number(loc.lng),
      label: String(loc.label || 'My shop').slice(0, 80),
      radius_km: Math.min(80, Math.max(1, Number(loc.radius_km) || 5))
    });
  } else {
    await setSetting(userId, SHOP_LOCATION_KEY, null);
  }
  return getShopLocation(userId);
}

/**
 * Resolve the WhatsApp number leads should message for this user. A number they
 * saved in-app wins; otherwise their Page's connected number → WA_DISPLAY_NUMBER
 * env → the paired WhatsApp-Web number.
 */
export async function resolveWhatsappNumber(userId) {
  try {
    const saved = await getSetting(userId, WA_SETTING_KEY, null);
    if (saved) return { number: String(saved).replace(/\D/g, ''), source: 'saved', manual: true };
  } catch {
    /* settings table not ready */
  }
  // The number linked through the WhatsApp tab (QR / pairing code) wins over the
  // Page's number: that's the number this app actually receives messages on, so
  // ads must send people there or their chats would never become leads here.
  try {
    const { webStatus } = await import('./whatsappWeb.js');
    const { loadWaConnection } = await import('./waConnection.js');
    const live = webStatus(userId);
    const me = (live?.status === 'connected' && live.me) || (await loadWaConnection(userId))?.webPhone;
    if (me) return { number: String(me).replace(/\D/g, ''), source: 'whatsapp-web', manual: false };
  } catch {
    /* Baileys not running */
  }
  const conn = await loadConnection(userId).catch(() => null);
  if (conn?.pageId) {
    try {
      const p = await graph(`${conn.pageId}`, {
        conn,
        params: { fields: 'connected_whatsapp_number,whatsapp_number' },
        token: conn.pageToken || undefined
      });
      const n = p.connected_whatsapp_number || p.whatsapp_number;
      if (n) return { number: String(n).replace(/\D/g, ''), source: 'page', manual: false };
    } catch {
      /* page has no WA field / no permission — fall through */
    }
  }
  // WA_DISPLAY_NUMBER is the original owner's number — only they may fall back to
  // it, never another tenant (their ads would otherwise send leads to the owner).
  if (process.env.WA_DISPLAY_NUMBER) {
    const first = (await q('SELECT id FROM users ORDER BY id LIMIT 1').catch(() => ({ rows: [] }))).rows[0];
    if (first && first.id === userId) {
      return { number: String(process.env.WA_DISPLAY_NUMBER).replace(/\D/g, ''), source: 'env', manual: false };
    }
  }
  return { number: null, source: null, manual: false };
}

/**
 * The WhatsApp number actually linked to the user's Facebook Page on Meta's side.
 * Meta refuses to create a click-to-WhatsApp ad set unless the Page has one
 * ("Your Page is not linked to a WhatsApp account", subcode 2446886) — a number
 * typed or paired inside Ads Desk does not count.
 */
const PAGE_WA_VERIFIED_KEY = 'page_wa_verified';

export async function pageLinkedWhatsapp(userId) {
  const conn = await loadConnection(userId).catch(() => null);
  if (!conn?.pageId) return { number: null, noPage: true };
  // Meta's verification edge answers {verification_status: "VERIFIED"}, but the
  // Page's number fields often stay empty on read-back. A verified link we saved
  // ourselves (for this same Page) counts, otherwise step 8 never turns green.
  const verified = await getSetting(userId, PAGE_WA_VERIFIED_KEY, null).catch(() => null);
  const fallback = verified && String(verified.pageId) === String(conn.pageId) ? String(verified.number) : null;
  try {
    const p = await graph(`${conn.pageId}`, {
      conn,
      params: { fields: 'connected_whatsapp_number,whatsapp_number' },
      token: conn.pageToken || undefined
    });
    const n = p.connected_whatsapp_number || p.whatsapp_number;
    return { number: n ? String(n).replace(/\D/g, '') : fallback };
  } catch (e) {
    return { number: fallback, error: e.message };
  }
}

/**
 * Link a WhatsApp number to the Page through Meta's Page WhatsApp-number
 * verification edge. Call without `code` to make Meta send the verification code
 * to that WhatsApp number; call again with the `code` to finish linking.
 */
export async function pageWhatsappVerify(userId, { number, code }) {
  const conn = await loadConnection(userId);
  if (!conn?.pageId) throw new Error('Choose your Facebook Page first (Facebook tab).');
  const form = { whatsapp_number: String(number || '').replace(/\D/g, '') };
  if (code) form.verification_code = String(code).trim();
  // Asking for a fresh code means the person is (re)linking: forget the saved
  // "verified" flag so a number removed on Facebook doesn't keep showing as linked.
  if (!code) await setSetting(userId, PAGE_WA_VERIFIED_KEY, null).catch(() => {});
  let result;
  try {
    result = await graph(`${conn.pageId}/page_whatsapp_number_verification`, {
      conn,
      method: 'POST',
      form,
      token: conn.pageToken || undefined
    });
  } catch (err) {
    // Show which permissions the stored tokens really carry, so a "(#283)
    // Requires pages_manage_metadata" can be told apart from a stale token.
    const settle = (p) => p.then((v) => ({ v }), (e) => ({ e: e.message }));
    const [perms, userDbg, pageDbg] = await Promise.all([
      settle(graph('me/permissions', { token: conn.accessToken })),
      settle(graph('debug_token', { token: conn.accessToken, params: { input_token: conn.accessToken } })),
      conn.pageToken
        ? settle(graph('debug_token', { token: conn.accessToken, params: { input_token: conn.pageToken } }))
        : Promise.resolve({ e: 'no page token saved' })
    ]);
    const granted = perms.v ? (perms.v.data || []).filter((p) => p.status === 'granted').map((p) => p.permission).join(', ') || 'none' : `lookup failed: ${perms.e}`;
    const declined = perms.v ? (perms.v.data || []).filter((p) => p.status !== 'granted').map((p) => `${p.permission}(${p.status})`).join(', ') : '';
    const scopes = (d) => (d.v ? (d.v.data?.scopes || []).join(', ') || 'none' : `lookup failed: ${d.e}`);
    err.message += ` [diagnostic — granted: ${granted}${declined ? `; not granted: ${declined}` : ''}; user-token scopes: ${scopes(userDbg)}; page-token scopes: ${scopes(pageDbg)}]`;
    throw err;
  }
  if (code && result?.verification_status === 'VERIFIED') {
    await setSetting(userId, PAGE_WA_VERIFIED_KEY, { pageId: conn.pageId, number: form.whatsapp_number });
  }
  return { result, linked: (await pageLinkedWhatsapp(userId)).number };
}

export async function setWhatsappNumber(userId, raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  await setSetting(userId, WA_SETTING_KEY, digits || null);
  return resolveWhatsappNumber(userId);
}

/* ---------- page + lead forms ---------- */

/** Page info the form flow needs: id, name, and whether lead terms are accepted. */
export async function getPageInfo(conn) {
  const pageId = conn?.pageId;
  if (!pageId) return { page_id: null, page_name: null, leadgen_tos_accepted: null };
  try {
    const p = await graph(`${pageId}`, {
      conn,
      params: { fields: 'id,name,leadgen_tos_accepted' },
      token: conn?.pageToken || undefined
    });
    return { page_id: p.id, page_name: p.name, leadgen_tos_accepted: !!p.leadgen_tos_accepted };
  } catch {
    return { page_id: pageId, page_name: conn?.name || null, leadgen_tos_accepted: null };
  }
}

const QUESTION_TYPE = { name: 'FULL_NAME', phone: 'PHONE', email: 'EMAIL', city: 'CITY' };

/**
 * Turn a raw Graph failure from POST /leadgen_forms into something a shopkeeper
 * can act on. Meta almost always answers with a bare `code 1` OAuthException
 * ("An unknown error has occurred.") for the two real blockers — Lead Ads terms
 * not accepted, or the app not being Live — so we spell both out and flag when
 * the client should show the "Accept Lead Ads terms" button.
 */
function explainLeadFormError(err) {
  const e = err?.metaError || {};
  const raw = String(e.message || err?.message || '');
  const fbtrace = e.fbtrace_id || null;
  const ref = fbtrace ? ` (ref ${fbtrace})` : '';
  const has = (s) => raw.toLowerCase().includes(s);

  if (e.error_subcode === 1885183 || has('development mode') || has('must be in public')) {
    return { status: 502, needs_tos: false, fbtrace,
      message: `The Ads Desk app is still in development mode on Meta, so it can't create live forms yet.${ref}` };
  }
  if (has('permission') || e.code === 200 || e.code === 10) {
    return { status: 403, needs_tos: false, fbtrace,
      message: `The Facebook login is missing permission to manage this Page's forms. Disconnect and reconnect on the Facebook tab and grant every permission.${ref}` };
  }
  if (e.type === 'OAuthException' && (e.code === 1 || e.code === 2) && !e.error_subcode) {
    return { status: 400, needs_tos: true, fbtrace,
      message: `Meta rejected the form without a reason. Usual causes: Lead Ads terms not accepted for your profile AND your Page (use "Accept Lead Ads terms" below, then wait a minute), or the Ads Desk Meta app isn't Live yet. If you just accepted the terms, try once more.${ref}` };
  }
  return { status: 502, needs_tos: false, fbtrace,
    message: `${e.error_user_msg || e.message || 'Meta could not create the form.'}${ref}` };
}

/** Create an Instant Form on the connected Page. The one Graph write the app makes. */
export async function createLeadForm(conn, spec = {}) {
  const pageId = conn?.pageId;
  if (!pageId) throw new Error('Connect a Facebook page first (Facebook tab).');
  if (!conn?.pageToken) throw new Error('Missing page access token — re-pick your page on the Facebook tab.');

  const wanted = Array.isArray(spec.fields) && spec.fields.length ? spec.fields : ['name', 'phone'];
  const questions = [...new Set(wanted)].map((f) => ({ type: QUESTION_TYPE[f] || 'FULL_NAME' }));
  if (!questions.some((qq) => qq.type === 'PHONE')) questions.push({ type: 'PHONE' });

  for (const cq of Array.isArray(spec.custom_questions) ? spec.custom_questions : []) {
    const label = String(cq?.label || '').trim();
    if (!label) continue;
    const opts = (Array.isArray(cq.options) ? cq.options : []).map((o) => String(o).trim()).filter(Boolean);
    questions.push(opts.length ? { type: 'CUSTOM', label, options: opts.map((value) => ({ value })) } : { type: 'CUSTOM', label });
  }

  // Prefer the advertiser's own URL; fall back to the app-hosted /privacy page
  // (see routes/legal.js) so a form can be created without hunting for one.
  const appPrivacy = process.env.PUBLIC_URL
    ? `${process.env.PUBLIC_URL.replace(/\/$/, '')}/privacy`
    : 'https://www.facebook.com/privacy/policy/';
  const privacyUrl = (spec.privacy_url || '').trim() || appPrivacy;
  const body = {
    name: (spec.name || 'Ads Desk form').slice(0, 250),
    locale: 'EN_US',
    questions,
    privacy_policy: { url: privacyUrl, link_text: 'Privacy policy' },
    context_card: {
      title: (spec.greeting || 'Get in touch').slice(0, 60),
      style: 'PARAGRAPH_STYLE',
      content: [(spec.subtext || 'Leave your details and we will contact you shortly.').slice(0, 200)]
    },
    thank_you_page: {
      title: (spec.thank_you_title || 'Thank you!').slice(0, 60),
      body: (spec.thank_you_body || 'We will be in touch soon.').slice(0, 200),
      button_type: 'VIEW_WEBSITE',
      button_text: (spec.thank_you_button || 'Visit website').slice(0, 60),
      website_url: privacyUrl
    }
  };

  let res;
  try {
    res = await graph(`${pageId}/leadgen_forms`, { conn, method: 'POST', form: body, token: conn.pageToken });
  } catch (err) {
    // One-off diagnostic: with the very tokens we used, ask Meta what the page
    // token can do, what tasks the user holds on the page, and whether the lead
    // terms read as accepted from here.
    try {
      const [pageChk, accounts, dbg] = await Promise.all([
        graph(pageId, { token: conn.pageToken, params: { fields: 'name,leadgen_tos_accepted' } }).catch((e) => ({ error: e.message })),
        graph('me/accounts', { token: conn.accessToken, params: { fields: 'id,name,tasks' } }).catch((e) => ({ error: e.message })),
        graph('debug_token', { token: conn.accessToken, params: { input_token: conn.pageToken } }).catch((e) => ({ error: e.message }))
      ]);
      const thisPage = (accounts.data || []).find((p) => String(p.id) === String(pageId)) || accounts.error || 'page not in me/accounts';
      const scopes = dbg?.data?.scopes || dbg?.error || dbg;
      console.error('leadgen diagnostic | page:', JSON.stringify(pageChk),
        '| user tasks on page:', JSON.stringify(thisPage),
        '| page-token scopes:', JSON.stringify(scopes),
        '| form keys:', Object.keys(body).join(','));
    } catch (d) {
      console.error('leadgen diagnostic failed:', d.message);
    }

    const info = explainLeadFormError(err);
    const friendly = new Error(info.message);
    friendly.status = info.status;
    friendly.needsTos = info.needs_tos;
    friendly.fbtrace = info.fbtrace;
    console.error('createLeadForm failed:', info.message, '| raw:', err?.metaError || err?.message);
    throw friendly;
  }
  return { id: res.id, name: body.name };
}

/** Raw leads for one form, newest first. */
export async function fetchFormLeads(conn, formId, since) {
  const params = { fields: 'id,created_time,field_data,campaign_id,campaign_name,form_id', limit: 200 };
  if (since) params.filtering = JSON.stringify([
    { field: 'time_created', operator: 'GREATER_THAN', value: Math.floor(new Date(since).getTime() / 1000) }
  ]);
  const data = await graph(`${formId}/leads`, { conn, params, token: conn?.pageToken || undefined });
  return data.data || [];
}

/** Turn Meta's field_data array into a flat object. */
export function flattenLead(lead) {
  const fields = {};
  for (const f of lead.field_data || []) {
    fields[f.name] = Array.isArray(f.values) ? f.values.join(', ') : f.values;
  }
  const pick = (...keys) => keys.map((k) => fields[k]).find(Boolean) || null;
  return {
    fields,
    full_name: pick('full_name', 'name', 'first_name'),
    phone: normalisePhone(pick('phone_number', 'phone', 'mobile')),
    email: pick('email', 'email_address'),
    city: pick('city', 'town')
  };
}

export function normalisePhone(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/\D/g, '');
  if (!digits) return null;
  const cc = (process.env.DEFAULT_COUNTRY_CODE || '91').replace(/\D/g, '');
  if (digits.length === 10) return cc + digits;
  return digits;
}

export { graph };
