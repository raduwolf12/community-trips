// Run by .github/workflows/share-trip.yml on a "share-trip" issue. Reads the issue from env
// (never interpolated into a shell), writes marketplace/trips/<slug>.json, and reports back
// through $GITHUB_OUTPUT plus comment.md (the reply posted on the issue when it fails).
import { readFileSync, writeFileSync, existsSync, appendFileSync, readdirSync } from 'node:fs';
import { extractTripJson, normalizeTrip, tripSlug } from './lib/trip.mjs';

const TRIPS_DIR = process.env.TRIPS_DIR || 'marketplace/trips';
const body = process.env.ISSUE_BODY || '';
const login = process.env.ISSUE_AUTHOR || '';
const issue = Number(process.env.ISSUE_NUMBER) || null;

function output(key, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${String(value).replace(/[\r\n]+/g, ' ')}\n`);
  else console.log(`${key}=${value}`);
}

function fail(lines) {
  writeFileSync('comment.md', [
    "Thanks for sharing! This trip couldn't be added yet:",
    '',
    ...lines.map((l) => `- ${l}`),
    '',
    'Edit this issue to fix it (the check re-runs automatically), or copy the trip again from the Community Trips plugin.',
  ].join('\n'));
  output('ok', 'false');
}

let raw;
try {
  raw = extractTripJson(body);
} catch (e) {
  fail([e.message]);
  process.exit(0);
}

const { trip, errors } = normalizeTrip(raw);
if (!trip) {
  fail(errors);
  process.exit(0);
}

const slug = tripSlug(trip.guide.title, login);
const path = `${TRIPS_DIR}/${slug}.json`;
const today = new Date().toISOString().slice(0, 10);
const previous = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
const prevMeta = (previous && previous.meta) || {};
// Hyphens in titles and logins mean two different people can produce the same slug
// ("Rome" by a-b and "Rome A" by b). A file is only ever updated by the person who added it.
if (previous && String(prevMeta.author || '').toLowerCase() !== login.toLowerCase()) {
  fail(['Another trip already uses this name. Change the trip title in TREK, then copy it again.']);
  process.exit(0);
}

// Someone with a trip already merged (the checkout is main) is trusted: the intake workflow
// merges their submission straight away instead of waiting for a maintainer.
const trusted = readdirSync(TRIPS_DIR).some((f) => {
  if (!f.endsWith('.json') || f === 'index.json') return false;
  try {
    const author = (JSON.parse(readFileSync(`${TRIPS_DIR}/${f}`, 'utf8')).meta || {}).author;
    return String(author || '').toLowerCase() === login.toLowerCase();
  } catch {
    return false;
  }
});

trip.meta = {
  author: login,
  addedAt: prevMeta.addedAt || today,
  updatedAt: today,
  discussionUrl: prevMeta.discussionUrl || null,
  issue,
};
writeFileSync(path, JSON.stringify(trip, null, 2) + '\n');

output('ok', 'true');
output('slug', slug);
output('title', trip.guide.title);
output('updated', previous ? 'true' : 'false');
output('trusted', trusted ? 'true' : 'false');
