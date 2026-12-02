// Run by .github/workflows/sync-comments.yml when a discussion comment changes (and on a
// schedule as a backstop). Copies each trip's Suggestions comments into
// marketplace/comments/<slug>.json so the plugin can show them without a GitHub token.
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { shapeComments, MAX_COMMENTS } from './lib/trip.mjs';

const TRIPS_DIR = process.env.TRIPS_DIR || 'marketplace/trips';
const COMMENTS_DIR = process.env.COMMENTS_DIR || 'marketplace/comments';
const REPO = process.env.GITHUB_REPOSITORY || 'raduwolf12/community-trips';
const TOKEN = process.env.GITHUB_TOKEN;
if (!TOKEN) throw new Error('GITHUB_TOKEN is required');
const [owner, name] = REPO.split('/');

async function fetchDiscussion(number) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: `query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){
        discussion(number:$number){ comments(last:${MAX_COMMENTS}){ nodes{ body createdAt url isMinimized author{ login } } } } } }`,
      variables: { owner, name, number },
    }),
  });
  const data = await res.json();
  if (!res.ok || data.errors) throw new Error(JSON.stringify(data.errors || data));
  return data.data.repository.discussion;
}

mkdirSync(COMMENTS_DIR, { recursive: true });
const index = JSON.parse(readFileSync(`${TRIPS_DIR}/index.json`, 'utf8'));
const keep = new Set();
// shortcut: one GraphQL request per trip; batch them with query aliases past a few hundred trips.
for (const entry of index) {
  const prefix = 'https://github.com/' + REPO + '/discussions/';
  const url = String(entry.discussionUrl || '');
  const m = url.startsWith(prefix) && url.slice(prefix.length).match(/^(\d+)$/);
  if (!m) continue;
  keep.add(`${entry.id}.json`);
  const path = `${COMMENTS_DIR}/${entry.id}.json`;
  try {
    const next = JSON.stringify(shapeComments(entry.discussionUrl, await fetchDiscussion(Number(m[1]))), null, 2) + '\n';
    if (!existsSync(path) || readFileSync(path, 'utf8') !== next) writeFileSync(path, next);
  } catch (e) {
    console.error(`Skipping ${entry.id}: ${e.message}`);
  }
}
// Trips removed from the index lose their comment copy too.
for (const file of readdirSync(COMMENTS_DIR)) if (file.endsWith('.json') && !keep.has(file)) unlinkSync(`${COMMENTS_DIR}/${file}`);
console.log(`Synced comments for ${keep.size} trip(s)`);
