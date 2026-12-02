// Run by .github/workflows/publish-trips.yml after a trip lands on main (and safe to run by
// hand). Rebuilds marketplace/trips/index.json from the trip files, so share PRs only ever
// add their own file and never conflict with each other. With GITHUB_TOKEN set, it also opens
// the Suggestions discussion for any trip that doesn't have one yet.
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { normalizeTrip, indexEntry, buildIndex } from './lib/trip.mjs';

const TRIPS_DIR = process.env.TRIPS_DIR || 'marketplace/trips';
const REPO = process.env.GITHUB_REPOSITORY || 'raduwolf12/community-trips';
const TOKEN = process.env.GITHUB_TOKEN || '';
const indexPath = `${TRIPS_DIR}/index.json`;

// Trips shared before 2.0 keep their author/dates/discussion in the old index only.
const previousIndex = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, 'utf8')) : [];
const previousById = Object.fromEntries(previousIndex.map((e) => [e.id, e]));

async function graphql(query, variables) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const data = await res.json();
  if (!res.ok || data.errors) throw new Error(JSON.stringify(data.errors || data));
  return data.data;
}

let repoInfo;
async function createDiscussion(slug, trip) {
  const [owner, name] = REPO.split('/');
  if (!repoInfo) {
    const d = await graphql(
      'query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){ id discussionCategories(first:20){ nodes{ id name } } } }',
      { owner, name }
    );
    const cats = d.repository.discussionCategories.nodes;
    const category = cats.find((c) => /^general$/i.test(c.name)) || cats.find((c) => /ideas|q&a/i.test(c.name)) || cats[0];
    if (!category) throw new Error('The repo has no Discussion categories.');
    repoInfo = { repoId: d.repository.id, categoryId: category.id };
  }
  const e = indexEntry(slug, trip);
  const body = [
    `**${e.title}**${e.location ? ` — ${e.location}` : ''}`,
    '',
    `${e.days ? `${e.days} day${e.days === 1 ? '' : 's'}, ` : ''}${e.placeCount} place${e.placeCount === 1 ? '' : 's'}. Shared by @${trip.meta.author} via the Community Trips plugin for TREK.`,
    '',
    `Itinerary: https://github.com/${REPO}/blob/main/${TRIPS_DIR}/${slug}.json`,
    '',
    '---',
    '',
    "Been here, or planning to go? Leave a suggestion below: a place to add, a day to reorder, or something that's changed.",
  ].join('\n');
  const d = await graphql(
    'mutation($r:ID!,$c:ID!,$t:String!,$b:String!){ createDiscussion(input:{repositoryId:$r,categoryId:$c,title:$t,body:$b}){ discussion{ url } } }',
    { r: repoInfo.repoId, c: repoInfo.categoryId, t: `Suggestions: ${e.title}`, b: body }
  );
  return d.createDiscussion.discussion.url;
}

const entries = [];
for (const file of readdirSync(TRIPS_DIR).filter((f) => f.endsWith('.json') && f !== 'index.json').sort()) {
  const slug = file.slice(0, -5);
  const path = `${TRIPS_DIR}/${file}`;
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const { trip, errors } = normalizeTrip(raw);
  if (!trip) {
    console.error(`Skipping ${file}: ${errors.join(' ')}`);
    continue;
  }
  const old = previousById[slug] || {};
  const rawMeta = raw.meta || {};
  trip.meta = {
    author: rawMeta.author || old.author || null,
    addedAt: rawMeta.addedAt || old.addedAt || null,
    updatedAt: rawMeta.updatedAt || old.updatedAt || null,
    discussionUrl: rawMeta.discussionUrl || old.discussionUrl || null,
    issue: rawMeta.issue || null,
  };
  if (!trip.meta.discussionUrl && TOKEN) {
    try {
      trip.meta.discussionUrl = await createDiscussion(slug, trip);
      console.log(`Opened discussion for ${slug}: ${trip.meta.discussionUrl}`);
    } catch (e) {
      console.error(`Could not open a discussion for ${slug}: ${e.message}`);
    }
  }
  // Rewrite only when something changed, so a no-op run leaves git clean.
  const next = JSON.stringify(trip, null, 2) + '\n';
  if (next !== readFileSync(path, 'utf8')) writeFileSync(path, next);
  entries.push(indexEntry(slug, trip));
}

const nextIndex = JSON.stringify(buildIndex(entries), null, 2) + '\n';
if (!existsSync(indexPath) || nextIndex !== readFileSync(indexPath, 'utf8')) writeFileSync(indexPath, nextIndex);
console.log(`index.json: ${entries.length} trip(s)`);
