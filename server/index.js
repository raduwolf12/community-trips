// Built plugin entry — runs in an isolated child process.
// Community Trips 2.x only reads from GitHub. Sharing hands the user a cleaned-up copy of their
// trip to paste into a GitHub issue form, and an Action in the community-trips repo does every
// write there. So there are no tokens and no GitHub API calls in this process.
const { definePlugin } = require('trek-plugin-sdk');

const RAW_BASE = 'https://raw.githubusercontent.com/raduwolf12/community-trips/main/marketplace/';
const FETCH_TIMEOUT_MS = 8000;
// GitHub caps an issue body at 65,536 characters; leave room for the form's own text.
const MAX_SHARE_JSON = 60000;
// Pacing for host-managed writes (ctx.places/days/itinerary can't be batched in one tx): the
// per-plugin RPC limit refills at 20/s. Import processes this many places per request, and the
// client repeats the call with the returned tripId + offset until done.
const RATE_LIMIT_GAP_MS = 60;
const IMPORT_BATCH_SIZE = 8;

function json(status, body) {
  return { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}
function error(status, message) {
  return json(status, { error: message });
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
const str = (v, max) => (v != null && String(v).trim() ? String(v).trim().slice(0, max) : null);

// ctx.trips methods don't return a bare array on every host; probe the common wrapper shapes.
function toArray(maybeArray) {
  if (Array.isArray(maybeArray)) return maybeArray;
  if (!maybeArray || typeof maybeArray !== 'object') return [];
  for (const key of ['items', 'trips', 'places', 'data', 'results']) {
    if (Array.isArray(maybeArray[key])) return maybeArray[key];
  }
  return [];
}

// ---- Trip -> shareable JSON ----

// Fixed taxonomy; keep in sync with CATEGORIES in scripts/lib/trip.mjs and the client.
const PLACE_CATEGORIES = ['Activity', 'Attraction', 'Bar/Cafe', 'Beach', 'Hotel', 'Nature', 'Other', 'Restaurant', 'Shopping', 'Transport'];
const CATEGORY_KEYWORDS = [
  ['Hotel', ['hotel', 'hostel', 'guesthouse', 'guest house', 'apartment', 'accommodation', 'lodging', 'resort', 'inn']],
  ['Restaurant', ['restaurant', 'food', 'dining', 'eatery', 'bakery', 'bistro', 'diner', 'dessert', 'brunch', 'pizza', 'sushi', 'seafood']],
  ['Bar/Cafe', ['bar', 'cafe', 'café', 'pub', 'winery', 'brewery', 'coffee']],
  ['Beach', ['beach', 'coast', 'shore']],
  ['Nature', ['nature', 'park', 'trail', 'forest', 'mountain', 'waterfall', 'lake', 'hiking', 'campsite', 'wildlife', 'garden']],
  ['Shopping', ['shop', 'mall', 'market', 'store']],
  ['Transport', ['airport', 'transport', 'station', 'parking', 'bus', 'train', 'ferry']],
  ['Activity', ['activity', 'spa', 'amusement', 'sport', 'tour', 'swimming', 'pool', 'entertainment']],
  ['Attraction', ['attraction', 'museum', 'church', 'landmark', 'monument', 'viewpoint', 'historic', 'castle', 'palace', 'tourist']],
];
function normalizeCategory(raw) {
  const s = str(raw && typeof raw === 'object' ? raw.name : raw, 100);
  if (!s) return null;
  const exact = PLACE_CATEGORIES.find((c) => c.toLowerCase() === s.toLowerCase());
  if (exact) return exact;
  const low = s.toLowerCase();
  for (const [canonical, keywords] of CATEGORY_KEYWORDS) {
    if (keywords.some((k) => low.includes(k))) return canonical;
  }
  return 'Other';
}

const coord = (...vals) => vals.find((v) => typeof v === 'number' && Number.isFinite(v)) ?? null;

// Place rows mirror TREK's DB row with undocumented field names; probe the plausible synonyms.
// Only public, place-level fields are copied: never notes, prices, times or booking data.
function placeData(p) {
  let lat = coord(p.lat, p.latitude);
  let lon = coord(p.lon, p.lng, p.longitude);
  if (lat === 0 && lon === 0) lat = lon = null; // missing coordinates stored as 0,0
  return {
    name: str(p.name || p.title, 200),
    category: normalizeCategory(p.category || p.category_name),
    description: str(p.description, 2000),
    address: str(p.address, 500),
    lat,
    lon,
    tips: [],
  };
}

// getDays returns each day with its `assignments`; older hosts used other key names.
function dayAssignedPlaceIds(day) {
  for (const key of ['assignments', 'places', 'itinerary', 'items', 'entries']) {
    const val = day[key];
    if (Array.isArray(val)) {
      return val.map((v) => (v && typeof v === 'object' ? (v.place_id ?? v.placeId ?? (v.place && v.place.id) ?? v.id) : v)).filter((id) => id != null);
    }
  }
  return [];
}

// Route-level summary only ("Train Prague → Vienna"): no confirmation or flight numbers, no
// dates or times. Those were published by 1.x and must never reach a public repo again.
function reservationLine(r) {
  if (!r || typeof r !== 'object') return null;
  const kind = str(r.type || r.kind || r.category, 40) || 'Booking';
  const legs = Array.isArray(r.endpoints) ? r.endpoints : (Array.isArray(r.legs) ? r.legs : []);
  const first = legs[0] || {};
  const last = legs[legs.length - 1] || first;
  const from = str(first.from || first.from_location || first.origin || first.name, 100);
  const to = str(last.to || last.to_location || last.destination || (legs.length > 1 ? last.name : null), 100);
  if (!from || !to) return null;
  return `${kind[0].toUpperCase()}${kind.slice(1)}: ${from} → ${to}`;
}

async function buildShare(ctx, tripId) {
  const trip = await ctx.trips.getById(tripId);
  if (!trip) return null;
  const places = toArray(await ctx.trips.getPlaces(tripId));
  let days = [];
  try { days = toArray(await ctx.trips.getDays(tripId)); } catch { /* no day breakdown */ }
  let reservations = [];
  try { reservations = toArray(await ctx.trips.getReservations(tripId)); } catch { /* optional */ }

  days.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')) || (a.day_number || 0) - (b.day_number || 0));
  const placeById = new Map(places.map((p) => [p.id, p]));
  const used = new Set();
  const blocks = [];

  const routeLines = [...new Set(reservations.map(reservationLine).filter(Boolean))].slice(0, 30);
  if (routeLines.length) {
    blocks.push({ type: 'heading', data: { text: 'Getting around', level: 'medium' } });
    for (const text of routeLines) blocks.push({ type: 'body', data: { text } });
  }

  days.forEach((d, i) => {
    const ids = dayAssignedPlaceIds(d).filter((id) => placeById.has(id) && !used.has(id));
    if (!ids.length) return;
    blocks.push({ type: 'day', data: { dayNumber: i + 1, title: str(d.title, 200) } });
    for (const id of ids) {
      used.add(id);
      const data = placeData(placeById.get(id));
      if (data.name) blocks.push({ type: 'place', data });
    }
  });
  // Places in the pool but on no day go last, after the day blocks.
  const loose = places.filter((p) => !used.has(p.id)).map(placeData).filter((p) => p.name);
  if (loose.length && blocks.some((b) => b.type === 'day')) blocks.push({ type: 'heading', data: { text: 'More places', level: 'medium' } });
  for (const data of loose) blocks.push({ type: 'place', data });

  const share = {
    guide: {
      title: str(trip.title, 200) || 'Untitled trip',
      location: str(trip.location, 200),
      description: str(trip.description, 2000),
      template: blocks.some((b) => b.type === 'day') ? 'itinerary' : 'list',
    },
    blocks,
  };

  // Keep the JSON under the issue-body limit: shorten place descriptions, then drop them.
  let trimmed = 'none';
  let text = JSON.stringify(share);
  for (const [limit, label] of [[500, 'shortened'], [0, 'removed']]) {
    if (text.length <= MAX_SHARE_JSON) break;
    for (const b of share.blocks) {
      if (b.type === 'place' && b.data.description) b.data.description = limit ? b.data.description.slice(0, limit) : null;
    }
    trimmed = label;
    text = JSON.stringify(share);
  }
  return { share, text, trimmed, tooLarge: text.length > MAX_SHARE_JSON };
}

// ---- Community trip -> real TREK trip ----

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,119}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function isValidDateStr(s) {
  return typeof s === 'string' && DATE_RE.test(s) && !Number.isNaN(new Date(s + 'T00:00:00Z').getTime());
}
function addDaysISO(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Read the trip from the repo here rather than accepting blocks from the client, so an import
// only ever creates what the reviewed community file contains.
async function fetchCommunityTrip(slug) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${RAW_BASE}trips/${slug}.json`, { signal: controller.signal });
    if (!res.ok) throw new Error(res.status === 404 ? 'That trip is no longer listed.' : `GitHub returned ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// Flatten blocks into [{data, dayNumber}] in itinerary order.
function importItems(payload) {
  const items = [];
  let dayNumber = null;
  for (const b of Array.isArray(payload && payload.blocks) ? payload.blocks : []) {
    if (!b || typeof b !== 'object' || !b.data) continue;
    if (b.type === 'day') {
      dayNumber = Number.isInteger(b.data.dayNumber) && b.data.dayNumber >= 1 && b.data.dayNumber <= 366 ? b.data.dayNumber : null;
    } else if (b.type === 'heading') {
      dayNumber = null; // "More places" and similar sections are unscheduled
    } else if ((b.type === 'place' || b.type === 'activity') && str(b.data.name, 200)) {
      items.push({ data: b.data, dayNumber });
    }
  }
  return items;
}

// ctx.places.create silently drops unknown keys and its coordinate key names aren't
// documented, so send every plausible spelling (same as Featured Guides).
function placeCreateInput(p) {
  const input = { name: str(p.name, 200), description: str(p.description, 2000) || undefined, address: str(p.address, 500) || undefined };
  if (p.lat === 0 && p.lon === 0) return input; // missing coordinates stored as 0,0
  if (typeof p.lat === 'number') { input.lat = p.lat; input.latitude = p.lat; }
  if (typeof p.lon === 'number') { input.lon = p.lon; input.lng = p.lon; input.longitude = p.lon; }
  return input;
}

function hostError(e, fallback) {
  const message = String((e && e.message) || e);
  if (message.startsWith('PERMISSION_DENIED')) return error(403, 'This plugin needs its new permissions approved: ask an admin to re-approve Community Trips in Admin → Plugins.');
  if (message.startsWith('RESOURCE_FORBIDDEN')) return error(403, "You don't have permission to do that on this TREK instance.");
  return error(502, fallback);
}

module.exports = definePlugin({
  routes: [
    {
      // The signed-in user's own trips, for the Share picker.
      method: 'GET', path: '/trips', auth: true,
      async handler(req, ctx) {
        try {
          const trips = toArray(await ctx.trips.listMine());
          return json(200, { trips: trips.map((t) => ({ id: t.id, title: t.title, startDate: t.start_date, endDate: t.end_date })) });
        } catch (e) {
          return hostError(e, 'Could not load your trips.');
        }
      },
    },
    {
      // The cleaned-up, public-safe copy of one trip, for the user to review and paste into the
      // share-trip issue form. Nothing leaves TREK from here.
      method: 'GET', path: '/trip/export', auth: true,
      async handler(req, ctx) {
        const tripId = Number(req.query.tripId);
        if (!Number.isInteger(tripId)) return error(400, 'tripId is required');
        let result;
        try {
          result = await buildShare(ctx, tripId);
        } catch (e) {
          return hostError(e, "Could not read that trip.");
        }
        if (!result) return error(404, 'Trip not found');
        if (!result.share.blocks.some((b) => b.type === 'place')) return error(400, 'Add at least one place to this trip before sharing it.');
        if (result.tooLarge) return error(400, 'This trip is too big to share in one GitHub issue. Remove some places and try again.');
        return json(200, { trip: result.share, text: result.text, trimmed: result.trimmed });
      },
    },
    {
      // Creates a real TREK trip from a community trip, one batch of places per call. Call 1
      // (no tripId) creates the trip; the client repeats with the returned tripId and
      // offset = completed until done.
      method: 'POST', path: '/trip/import', auth: true,
      async handler(req, ctx) {
        const b = req.body || {};
        const slug = String(b.slug || '');
        if (!SLUG_RE.test(slug)) return error(400, 'A valid trip id is required');
        if (!isValidDateStr(b.startDate)) return error(400, 'startDate must be YYYY-MM-DD');
        const offset = Number.isInteger(b.offset) && b.offset > 0 ? b.offset : 0;
        let tripId = Number.isInteger(b.tripId) ? b.tripId : null;

        let payload;
        try {
          payload = await fetchCommunityTrip(slug);
        } catch (e) {
          return error(502, 'Could not load that trip: ' + String((e && e.message) || e));
        }
        const items = importItems(payload);
        if (!items.length) return error(400, 'That trip has no places to import.');
        const dayCount = Math.max(1, ...items.map((i) => i.dayNumber || 0));
        const endDate = addDaysISO(b.startDate, dayCount - 1);
        const guide = (payload && payload.guide) || {};
        const author = payload && payload.meta && str(payload.meta.author, 80);

        if (!tripId) {
          try {
            const created = await ctx.trips.create({
              title: str(guide.title, 200) || 'Community trip',
              description: `From Community Trips${author ? `, shared by ${author}` : ''}.`,
              start_date: b.startDate,
              end_date: endDate,
            });
            tripId = created.id;
          } catch (e) {
            return hostError(e, 'Could not create the trip.');
          }
        }

        const dayIdByDate = {};
        try {
          for (const d of toArray(await ctx.trips.getDays(tripId))) if (d.date) dayIdByDate[d.date] = d.id;
        } catch (e) {
          ctx.log.error('import: getDays failed', { message: e && e.message });
        }
        async function dayIdFor(date) {
          if (!dayIdByDate[date]) {
            dayIdByDate[date] = (await ctx.days.create(tripId, { date })).id;
            await sleep(RATE_LIMIT_GAP_MS);
          }
          return dayIdByDate[date];
        }

        const batch = items.slice(offset, offset + IMPORT_BATCH_SIZE);
        let failed = 0;
        for (const item of batch) {
          let placeId;
          try {
            placeId = (await ctx.places.create(tripId, placeCreateInput(item.data))).id;
          } catch (e) {
            ctx.log.error('import: place create failed', { message: e && e.message });
            failed++;
            continue;
          }
          await sleep(RATE_LIMIT_GAP_MS);
          if (item.dayNumber == null || placeId == null) continue;
          try {
            await ctx.itinerary.assign(tripId, await dayIdFor(addDaysISO(b.startDate, item.dayNumber - 1)), placeId);
            await sleep(RATE_LIMIT_GAP_MS);
          } catch (e) {
            // The place stays in the trip's pool even if scheduling it fails.
            ctx.log.error('import: assign failed', { message: e && e.message });
          }
        }

        const completed = Math.min(offset + batch.length, items.length);
        return json(201, { tripId, failed, completed, total: items.length, done: completed >= items.length });
      },
    },
  ],
});
