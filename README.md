# Ads Desk

A single-user control room for Meta advertising: make the creative, run the campaigns, work the leads, and talk to them on WhatsApp — all in one app.

| Tab | What it does |
| --- | --- |
| **Create** | Fill in the brief and the app builds a proper image prompt for you — no API key needed. Copy it into ChatGPT, then upload the artwork back into your gallery. If you later add an OpenAI key, a Generate button appears and skips the round trip. |
| **Campaigns** | Live campaign table from your Meta ad account. Edit daily budgets inline, pause and resume — changes go straight to Meta. |
| **Leads** | Kanban funnel. Drag a lead between stages. Open any lead for its full WhatsApp conversation trail, remarks, form answers and history. |
| **Connect** | Pair WhatsApp — either by scanning a QR code (WhatsApp Web) or via the official Cloud API. |

Stack: Express + Postgres + React (Vite). One Railway service serves the API and the built frontend.

---

## Deploy on Railway

1. **Create the project.** Push this folder to a GitHub repo, then in Railway: *New Project → Deploy from GitHub repo*. Or use `railway up` from this directory.
2. **Add Postgres.** In the same project: *New → Database → Add PostgreSQL*.
3. **Set variables** (Settings → Variables). At minimum:

   ```
   DATABASE_URL = ${{Postgres.DATABASE_URL}}
   APP_PASSWORD = <the password you'll type to sign in>
   JWT_SECRET   = <any long random string>
   ```

   Then add the Meta, AI and WhatsApp keys from `.env.example` as you get them. The app boots fine without them — each tab tells you what's missing.
4. **Generate a domain.** Settings → Networking → Generate Domain.
5. Open the domain, sign in with `APP_PASSWORD`. Tables are created automatically on first boot, along with six default funnel stages.

### If you want WhatsApp Web pairing to survive redeploys

Railway's filesystem is wiped on every deploy, so the paired session would be lost. Add a volume:

*Service → Settings → Volumes → New Volume*, mount path `/data`. Then set `WA_SESSION_DIR=/data/wa-session`.

---

## Getting the Meta credentials

You need a Meta app with a **system user token**, not a short-lived one.

1. Go to [business.facebook.com](https://business.facebook.com) → Business Settings → Users → System Users → Add.
2. Assign your ad account and Facebook page to that system user with full control.
3. Generate a token with scopes: `ads_management`, `ads_read`, `leads_retrieval`, `pages_show_list`, `pages_read_engagement`, `business_management`.
4. Copy it into `META_ACCESS_TOKEN`. Your ad account ID is in Ads Manager, formatted `act_123456789`. Your page ID is on the page's About tab.

Leads only sync if `META_PAGE_ID` is set, since lead forms belong to the page rather than the ad account.

## Getting the WhatsApp credentials

**Cloud API (recommended for anything ongoing):** In Meta for Developers, add the WhatsApp product to your app. Copy the phone number ID into `WA_PHONE_NUMBER_ID` and a permanent token into `WA_TOKEN`. Pick any string for `WA_VERIFY_TOKEN`. In WhatsApp → Configuration, set the callback URL to `https://your-app.up.railway.app/api/whatsapp/webhook`, paste the same verify token, and subscribe to the `messages` field.

**WhatsApp Web:** nothing to configure — open the Connect tab and scan the code. Note this is an unofficial route; keep the volume of outbound messages sane.

---

## Running locally

```bash
npm install
cp .env.example .env      # fill in DATABASE_URL, APP_PASSWORD, JWT_SECRET
npm run dev:server        # http://localhost:3000
npm run dev:client        # http://localhost:5173, proxies /api to :3000
```

You need a Postgres instance. The easiest option is to copy the `DATABASE_URL` from your Railway Postgres — click the database → Connect → Public Network URL.

---

## How the pieces connect

- A background job runs every `SYNC_INTERVAL_MINUTES` and pulls campaigns plus new lead-form submissions into Postgres. The Sync buttons in the UI trigger the same code on demand.
- Incoming WhatsApp messages — from either route — are matched to a lead by phone number. Unknown numbers create a new lead in your first funnel stage, so nothing gets lost.
- Phone numbers are normalised on the way in: 10 digits get `DEFAULT_COUNTRY_CODE` prepended, so a Meta lead and a WhatsApp chat resolve to the same person.
- Dragging a card writes the new stage and logs a history entry on that lead.

## Working without API keys

The Create tab is built to be useful on day one with zero API spend:

- The image prompt is assembled in your browser from the brief, offer, audience, look and placement. Nothing is called.
- **Copy prompt** puts it on your clipboard. Paste it into ChatGPT (your consumer subscription is fine), download the image, and upload it back under *Bring the artwork back*. It lands in the gallery tagged `manual`, with your headline and primary text attached.
- **Copy for Ads Manager** gives you the headline, primary text and button in one block, ready to paste when you build the ad.

Add `OPENAI_API_KEY` later and a **Generate here instead** button appears, removing the round trip. Add `ANTHROPIC_API_KEY` and a **Write the ad copy for me** button appears. Neither is required.

Note that a ChatGPT Plus or Go subscription does **not** include API access — the API is billed separately at platform.openai.com.

## Creating campaigns

The app **never writes to Meta** — not even reads that change anything. It shows
the shopkeeper plain-language choices, resolves the Meta bits behind the scenes
(city → geo key, "WhatsApp" → your number, interests → interest IDs) via
**read-only** `/api/meta/*` lookups, and saves a **campaign brief**. Claude Code's
Meta Ads MCP connector creates the real campaign from that brief, all `PAUSED`,
then records the Meta IDs back.

Everything the shopkeeper sees is one short question per step; Meta's real knobs
(age, gender, interests, optimization goal, max cost-per-result) live under an
**"Advanced"** toggle, pre-filled so they are never required.

**Flow**

1. **Advertise your Brand → gallery card → "Set up for campaign".** Name it, choose
   what happens on tap — *Message you on WhatsApp* (number auto-detected, no
   typing), *Fill your form* (pick an existing Page form), or *Visit your website*
   (URL) — then **Approve**. Shows `✓ campaign-ready`.
2. **Campaigns → "Create campaign".** Pick the creative, set ₹/day (min ₹100),
   type your cities (auto-resolved), pick a schedule. Advanced holds age / gender
   / interests / tuning. Save → `campaign_briefs` row (`draft` → `ready`).
3. Tell Claude Code: **`create campaign brief #<id>`** — it runs with no
   follow-up questions because the brief already carries resolved geo keys, the
   WhatsApp number / form id, and any interest IDs.

**Meta lookups** (`server/routes/metaTargeting.js`): `GET /api/meta/geo`,
`/interests`, `/whatsapp-number`, `/page`, `/lead-forms` — all reads. The single
exception is `POST /api/meta/lead-forms`.

**Instant Forms:** the Meta Ads MCP connector has no lead-form tool, so the app
creates them itself with the one Graph write it makes — `POST /{page_id}/leadgen_forms`
via `createLeadForm()` in `server/services/meta.js`. In *Set up for campaign* →
*Fill a quick form* → *+ New form*, the shopkeeper fills a plain mini-builder
(name, greeting, which standard fields to collect, **extra questions** —
a label alone = short text, a label + comma-separated choices = multiple choice,
mapped to Meta `questions:[{type:'CUSTOM', label, options?}]` — thank-you text,
privacy URL). The form is created on the Page instantly (no spend, deletable)
and auto-selected. The picker also lists any forms that already exist.

**Nearby targeting:** the location step defaults to *Near my shop* — the shopkeeper
taps *Use my current location* (browser geolocation) or types a PIN code (resolved
via `GET /api/meta/geo`, which now includes `zip` results with lat/long) and sets
a radius (1–40 km). Saved once via `POST /api/meta/shop-location`, every new
campaign pre-fills it. *Whole city* mode keeps the city type-ahead.

**What Claude Code does** (no code in this repo — MCP tools run in the session):

| Step | Meta Ads MCP tool | Notes |
|---|---|---|
| Resolve account / page | `ads_get_ad_accounts`, `ads_get_ad_account_pages` | |
| Upload the image | `ads_creative_upload_local_image` | creative `image_data` (a data URL from `GET /api/campaign-briefs/:id`) is written to a temp file first → `image_hash` |
| Campaign | `ads_create_campaign` | `objective=OUTCOME_LEADS`, `status=PAUSED`, `special_ad_categories=[]` |
| Ad set | `ads_create_ad_set` | `status=PAUSED`, `daily_budget` in paise; WhatsApp → `optimization_goal=CONVERSATIONS`, `destination_type=WHATSAPP`, `promoted_object={page_id}`; Instant form → `optimization_goal=LEAD_GENERATION`, `promoted_object={page_id, lead_gen_form_id}`. **Targeting from `audience`:** `location_mode:'nearby'` → `geo_locations.custom_locations:[{latitude, longitude, radius:<radius_km>, distance_unit:'kilometer'}]` from `radius_center` + `radius_km`; `location_mode:'cities'` → `geo_locations.cities:[{key, radius:<radius_km>, distance_unit:'kilometer'}]` from `locations`. `who:'residents'` → `geo_locations.location_types:['home']` (omit for 'anyone'). `age_min/max`, `genders` (1=male, 2=female; omit for all), `flexible_spec:[{interests:[{id}]}]` when interests set. `audience.advanced.optimization_goal` / `bid_cap_rupees` override the defaults. |
| Ad creative | `ads_create_creative` | `image_hash` + primary text/headline + `call_to_action {type, value}` (WhatsApp deep link / `lead_gen_form_id` / `link_url`) |
| Ad | `ads_create_ad` | `status=PAUSED`, ad set + creative |
| Preview | `ads_get_ad_preview` | sanity-check the render |
| Record | `PATCH /api/campaign-briefs/:id` | writes `meta_*` ids, `status=created` |

`POST /api/campaigns/sync` then pulls the new (paused) campaign into the table
with no extra code.

**Turning it on** is a separate explicit request — `turn on brief #<id>` →
`ads_activate_entity` on the campaign + ad set, then `PATCH … status=live`.

**Editing a campaign** — the **Edit** button on a campaign row. Name, running/paused
and daily budget apply instantly (`PATCH /api/campaigns/:id` → `setStatus` /
`setDailyBudget` / `renameObject`). Audience / schedule / creative-swap changes are
queued as a `campaign_edits` row (`/api/campaign-edits`) and shown under **Campaign
changes**; apply with `apply campaign edit #<id>` → `ads_update_entity` on the ad
set for targeting/schedule, or a fresh `ads_create_creative` + `ads_create_ad`
(and pause the old ad) for a picture swap, then `PATCH /api/campaign-edits/:id
status=applied`.

**Lead attribution** — leads whose `campaign_id` matches a
`campaign_briefs.meta_campaign_id` are tagged **Ads Desk** on the board, table and
lead drawer, and the Leads filter bar has an *"Ads Desk campaigns only"* toggle
(`GET /api/leads/list?adsdesk=1`, `from_adsdesk` on `/board` + `/:id`).

**Safety / testing:** the FB OAuth token already carries `ads_management`.
Everything is created `PAUSED`; verify with `ads_get_ad_preview`; **never run the
turn-on step while testing**; delete test campaigns afterward (Ads Manager or an
`ads_*` delete tool). This account has live spend — see the "never mutate
production ads" rule.

## Where to extend it next

- **Video creatives.** The `creatives` table already has a `kind` and `video_url` column. Wire a video model into `server/services/ai.js` and post to `/api/creatives/video`.
- **Automations.** Add a rule table and fire a WhatsApp template the moment a lead lands in a given stage.

## Layout

```
server/
  index.js              Express app, background sync, serves the built client
  db.js schema.sql      Postgres pool, tables, default stages
  auth.js               password login, JWT cookie
  routes/               creatives, campaigns, leads, whatsapp
  services/             meta.js, ai.js, whatsappCloud.js, whatsappWeb.js
client/src/
  App.jsx               rail navigation, auth gate
  tabs/                 Creative, Campaigns, Leads, Connect
  components/           LeadDrawer, Login
  styles.css            all styling
```


## Existing Customers

A separate module (main menu: **Existing Customers**) for people who have already visited. It never touches the lead funnel or its follow-up draft queue. Customers are read **live** from a Google Sheet; the app adds drafts, offers, opt-outs and a learning log on top.

**Nothing is ever sent automatically.** The module only writes drafts. You read each one and press *Approve & send*.

### Setup

1. **Service account.** In Google Cloud project `metadesk-video-gen`, the service account `metadesk-clients@metadesk-video-gen.iam.gserviceaccount.com` needs a JSON key (IAM & Admin > Service accounts > Keys > Add key > JSON). Enable the **Google Sheets API** on that project.
2. **Share the sheet.** Open the customer sheet, press Share, and add the service account's email as **Viewer** (the owner has already done this).
3. **Env var.** Set `GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON` to the key file's contents, raw or base64. On Railway paste it as one variable. Do not use `GOOGLE_SERVICE_ACCOUNT_JSON`: the Vertex AI image/video generator already uses that name for a different account. (If only `GOOGLE_SERVICE_ACCOUNT_JSON` exists, the module falls back to it.) Never commit the key; `.env.example` holds placeholders only.
4. `ANTHROPIC_API_KEY` (already used by the follow-ups) writes the drafts. Without it a plain built-in text is used.
5. **Templates** (optional but needed for most customers). WhatsApp only allows free text within 24 hours of the customer's last message. Create four templates in Meta Business Manager (feedback, recall, check-in, offer; body `{{1}}` = first name, `{{2}}` = service names; the offer one with an image header), then set `EC_TEMPLATE_FEEDBACK`, `EC_TEMPLATE_RECALL`, `EC_TEMPLATE_CHECKIN`, `EC_TEMPLATE_OFFER` (and `EC_TEMPLATE_LANGUAGE`). A draft for someone outside the 24 hours is flagged **Needs approved template**; on the Cloud API the template is sent instead of the draft text (its wording is fixed on Meta's side). Through paired WhatsApp Web there is no 24-hour rule and the draft text is sent as is.
6. The database tables are created on boot (`server/migrations/add_existing_customers.sql`).

### Using it

- **Customers**: every customer with their visit history, per-service next due date and why (service cycle, the cycle floor, or their own median gap), and an **opt-out** switch. *Edit cycles* changes the days per service. *Re-read sheet now* skips the 5-minute cache.
- **Offers**: add, edit, deactivate; title, price, picture (JPEG/PNG/WebP up to 5 MB, stored in the database like the app's other media), the services it suits, active flag. Keep **4-5 active**; a 6th is refused. Drafts only ever quote an offer's price from here.
- **Existing Customer Draft Queue**: *Find customers who are due* drafts the most urgent customers (up to 25 per run). Each draft shows the customer, services, reason (feedback / recall / check-in / offer), due date, text and, for offers, the picture. Actions: **Approve & send**, **Edit**, **Skip**, **Snooze**.

### The rules

| | |
|---|---|
| Feedback | 7 days after a visit, once per visit |
| Recall | when a service is due: last visit + the customer's own median gap (2+ visits of it), never earlier than the service cycle. One combined message per visit, timed to the first due service |
| Check-in | a service taken once and not repeated for more than 2 x its cycle |
| Offer | an active offer matching their services; also anyone lapsed on every service; each offer at most once per customer |
| Caps (fixed) | 1 feedback/recall/check-in per 14 days; 1 offer per 15 days; 2 unanswered in a row = 60-day pause; nobody who visited in the last 7 days; opted-out never |

The caps are checked again at the moment you press send, so a stale draft cannot break them. Cycles default to threading 30, wax 30, facial 45, bleach 60, pedicure 60, hair spa 30. Everything tunable lives in `server/config/existingCustomers.js`, including the **service keyword map**: add a spelling there if a service lands in "other".

### Learning loop

Every sent message is logged (draft, mobile, services, type, style variant, time). If the customer's next visit shows up in the sheet within 2 x the cycle, it is marked a success; otherwise no response. Reply and rebooking rates are tracked per service and per style variant (`GET /api/existing-customers/learning`) and rank the style variants for later drafts. The caps, cycles and opt-outs are never changed automatically.

### Dry run and tests

```
npm run ec:dry-run                 # reads the live sheet, prints the drafts it WOULD create, sends and saves nothing
node scripts/ec-dry-run.mjs --limit 60 --ai --user 1
npm test                           # service normalisation, due dates, caps, learning loop
```

The dry run needs the service account env var. With `DATABASE_URL` set it also reads opt-outs, message history and offers, so the caps apply as in the app.