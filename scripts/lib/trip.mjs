// Shared by the share-trip intake Action and the index rebuild. Trip JSON arrives in a public
// issue body, so everything here treats it as untrusted: an allowlist of block types and
// fields, type checks and length caps. Unknown keys are dropped, never copied through.

export const MAX_BLOCKS = 400;
export const CATEGORIES = ['Activity', 'Attraction', 'Bar/Cafe', 'Beach', 'Hotel', 'Nature', 'Other', 'Restaurant', 'Shopping', 'Transport'];
const HEADING_LEVELS = ['normal', 'medium', 'large'];

const str = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const num = (v, min, max) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null);

function normalizeBlock(b) {
  if (!b || typeof b !== 'object') return null;
  const d = b.data && typeof b.data === 'object' ? b.data : {};
  switch (b.type) {
    case 'day': {
      const dayNumber = Number.isInteger(d.dayNumber) && d.dayNumber >= 1 && d.dayNumber <= 366 ? d.dayNumber : null;
      return dayNumber ? { type: 'day', data: { dayNumber, title: str(d.title, 200) } } : null;
    }
    case 'heading': {
      const text = str(d.text, 200);
      return text ? { type: 'heading', data: { text, level: HEADING_LEVELS.includes(d.level) ? d.level : 'normal' } } : null;
    }
    case 'body': {
      const text = str(d.text, 5000);
      return text ? { type: 'body', data: { text } } : null;
    }
    case 'place': {
      const name = str(d.name, 200);
      if (!name) return null;
      const category = CATEGORIES.includes(d.category) ? d.category : null;
      const tips = Array.isArray(d.tips) ? d.tips.map((t) => str(t, 300)).filter(Boolean).slice(0, 20) : [];
      let lat = num(d.lat, -90, 90);
      let lon = num(d.lon, -180, 180);
      if (lat === 0 && lon === 0) lat = lon = null; // 0,0 is how missing coordinates arrive, never a real place
      return {
        type: 'place',
        data: {
          name, category,
          description: str(d.description, 2000),
          address: str(d.address, 500),
          lat,
          lon,
          tips,
        },
      };
    }
    default:
      return null;
  }
}

// Returns { trip, errors }. `trip` is the {guide, blocks} shape every plugin version reads;
// 1.x clients ignore the extra top-level `meta` that writeTrip adds.
export function normalizeTrip(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object') return { trip: null, errors: ['The trip data is not a JSON object.'] };
  const g = raw.guide && typeof raw.guide === 'object' ? raw.guide : {};
  const title = str(g.title, 200);
  if (!title) errors.push('The trip needs a title (guide.title).');
  if (!Array.isArray(raw.blocks)) {
    errors.push('The trip has no blocks list.');
    return { trip: null, errors };
  }
  if (raw.blocks.length > MAX_BLOCKS) errors.push(`The trip has ${raw.blocks.length} blocks; the limit is ${MAX_BLOCKS}.`);
  const blocks = raw.blocks.slice(0, MAX_BLOCKS).map(normalizeBlock).filter(Boolean);
  if (!blocks.some((b) => b.type === 'place')) errors.push('The trip has no places.');
  if (errors.length) return { trip: null, errors };
  const hasDays = blocks.some((b) => b.type === 'day');
  return {
    trip: {
      guide: { title, location: str(g.location, 200), description: str(g.description, 2000), template: hasDays ? 'itinerary' : 'list' },
      blocks,
    },
    errors,
  };
}

// The issue form renders the textarea as a ```json fence; fall back to the outermost braces
// in case someone edits the issue by hand and drops the fence.
export function extractTripJson(issueBody) {
  const text = String(issueBody || '');
  const fence = text.match(/```(?:json)?\s*\n([\s\S]*?)\n```/);
  let candidate = fence ? fence[1] : null;
  if (!candidate) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end <= start) throw new Error('No trip data found in the issue. Paste the JSON from the plugin into the "Trip data" field.');
    candidate = text.slice(start, end + 1);
  }
  try {
    return JSON.parse(candidate);
  } catch (e) {
    throw new Error('The trip data is not valid JSON (' + e.message + '). Copy it again from the plugin without editing it.');
  }
}

export function slugify(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'trip';
}

// Author login in the slug: the same person re-sharing the same title updates their own
// file, and two people can never overwrite each other.
export function tripSlug(title, login) {
  return `${slugify(title).slice(0, 50)}-${slugify(login)}`;
}

export function counts(trip) {
  const placeCount = trip.blocks.filter((b) => b.type === 'place').length;
  const days = trip.blocks.filter((b) => b.type === 'day').length;
  return { placeCount, days: days || null };
}

export function indexEntry(slug, trip) {
  const meta = trip.meta || {};
  const { placeCount, days } = counts(trip);
  return {
    id: slug,
    title: trip.guide.title,
    location: trip.guide.location || null,
    description: trip.guide.description || null,
    author: meta.author || 'a TREK user',
    coverPhoto: null,
    placeCount,
    days,
    addedAt: meta.addedAt || null,
    updatedAt: meta.updatedAt || meta.addedAt || null,
    file: `trips/${slug}.json`,
    discussionUrl: meta.discussionUrl || null,
  };
}

// Newest first, matching what the plugin's browse list expects.
export function buildIndex(entries) {
  return entries.slice().sort((a, b) => String(b.addedAt || '').localeCompare(String(a.addedAt || '')) || a.id.localeCompare(b.id));
}

// Shapes a discussion's GraphQL comments into the public marketplace/comments/<slug>.json the
// plugin reads (it has no GitHub token, so it can't query discussions itself). Hidden
// (minimized) comments are dropped; replies stay on GitHub, reachable via the Discuss link.
export const MAX_COMMENTS = 50;
export function shapeComments(discussionUrl, discussion) {
  const conn = (discussion && discussion.comments) || {};
  const comments = (conn.nodes || [])
    .filter((c) => c && !c.isMinimized && str(c.body, 2000))
    .slice(-MAX_COMMENTS)
    .map((c) => ({
      author: (c.author && str(c.author.login, 80)) || 'ghost',
      body: str(c.body, 2000),
      createdAt: str(c.createdAt, 40),
      url: str(c.url, 300),
    }));
  return { discussionUrl, count: comments.length, comments };
}
