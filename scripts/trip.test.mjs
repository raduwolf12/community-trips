// node --test scripts/
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { normalizeTrip, extractTripJson, tripSlug, indexEntry, shapeComments } from './lib/trip.mjs';

const sample = {
  guide: { title: 'Prague in 3 Days', location: 'Prague' },
  blocks: [
    { type: 'day', data: { dayNumber: 1 } },
    { type: 'place', data: { name: 'Old Town', category: 'Attraction', lat: 50.08, lon: 14.42, photoDataUri: 'data:image/png;base64,AAA', evil: '<script>' } },
    { type: 'script', data: { name: 'x' } },
  ],
};

test('normalizeTrip keeps allowlisted fields and drops the rest', () => {
  const { trip, errors } = normalizeTrip(sample);
  assert.deepEqual(errors, []);
  assert.equal(trip.blocks.length, 2);
  const place = trip.blocks[1].data;
  assert.equal(place.name, 'Old Town');
  assert.equal(place.photoDataUri, undefined);
  assert.equal(place.evil, undefined);
  assert.equal(trip.guide.template, 'itinerary');
});

test('normalizeTrip rejects bad input', () => {
  assert.ok(normalizeTrip(null).errors.length);
  assert.ok(normalizeTrip({ guide: {}, blocks: [] }).errors.length);
  assert.ok(normalizeTrip({ guide: { title: 'x' }, blocks: Array(401).fill({ type: 'place', data: { name: 'a' } }) }).errors.length);
  const bad = normalizeTrip({ guide: { title: 'x' }, blocks: [{ type: 'place', data: { name: 'a', lat: 999, lon: '1' } }] });
  assert.equal(bad.trip.blocks[0].data.lat, null);
  assert.equal(bad.trip.blocks[0].data.lon, null);
  const zero = normalizeTrip({ guide: { title: 'x' }, blocks: [{ type: 'place', data: { name: 'a', lat: 0, lon: 0 } }, { type: 'place', data: { name: 'b', lat: 0, lon: 12.5 } }] });
  assert.deepEqual(zero.trip.blocks.map((b) => [b.data.lat, b.data.lon]), [[null, null], [0, 12.5]]);
});

test('extractTripJson reads the issue form fence and plain JSON', () => {
  const json = JSON.stringify(sample);
  assert.equal(extractTripJson(`### Trip data\n\n\`\`\`json\n${json}\n\`\`\`\n\n### Confirm\n\n- [X] ok`).guide.title, 'Prague in 3 Days');
  assert.equal(extractTripJson(`some text ${json} more`).guide.title, 'Prague in 3 Days');
  assert.throws(() => extractTripJson('no data here'), /No trip data/);
  assert.throws(() => extractTripJson('```json\n{nope}\n```'), /not valid JSON/);
});

test('tripSlug is scoped to the author', () => {
  assert.equal(tripSlug('Prague in 3 Days!', 'Some-User'), 'prague-in-3-days-some-user');
  assert.notEqual(tripSlug('Rome', 'a'), tripSlug('Rome', 'b'));
});

test('indexEntry counts places and days', () => {
  const { trip } = normalizeTrip(sample);
  trip.meta = { author: 'u', addedAt: '2026-12-01' };
  const e = indexEntry('s', trip);
  assert.deepEqual([e.placeCount, e.days, e.file, e.updatedAt], [1, 1, 'trips/s.json', '2026-12-01']);
});

test('submit only lets the original author update a trip file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ct-'));
  const out = join(dir, 'out.txt');
  const run = (title, login) => {
    writeFileSync(out, '');
    const trip = { ...sample, guide: { title } };
    execFileSync(process.execPath, [join(import.meta.dirname, 'submit-trip.mjs')], {
      cwd: dir,
      env: { ...process.env, TRIPS_DIR: dir, GITHUB_OUTPUT: out, ISSUE_BODY: JSON.stringify(trip), ISSUE_AUTHOR: login },
    });
    return readFileSync(out, 'utf8');
  };
  assert.match(run('Rome', 'a-b'), /ok=true[\s\S]*slug=rome-a-b[\s\S]*trusted=false/); // first trip: needs review
  assert.match(run('Rome A', 'b'), /ok=false/); // same slug, different person
  assert.equal(JSON.parse(readFileSync(join(dir, 'rome-a-b.json'), 'utf8')).meta.author, 'a-b');
  assert.match(run('Rome', 'A-B'), /ok=true[\s\S]*updated=true[\s\S]*trusted=true/);
  assert.match(run('Paris', 'a-b'), /ok=true[\s\S]*updated=false[\s\S]*trusted=true/); // new trip, known author
  // Legacy files ("a TREK admin") can't be claimed by a login that happens to match the slug.
  writeFileSync(join(dir, 'prague-in-3-days-81.json'), JSON.stringify({ ...sample, meta: { author: 'a TREK admin' } }));
  assert.match(run('Prague in 3', 'days-81'), /ok=false/);
});

test('submit + publish scripts round-trip, keeping old index metadata', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ct-'));
  writeFileSync(join(dir, 'index.json'), JSON.stringify([{ id: 'old-trip', author: 'a TREK admin', addedAt: '2026-08-16', discussionUrl: 'https://x/discussions/3' }]));
  writeFileSync(join(dir, 'old-trip.json'), JSON.stringify(sample));
  const env = { ...process.env, TRIPS_DIR: dir, GITHUB_OUTPUT: join(dir, 'out.txt'), GITHUB_TOKEN: '' };
  const cwd = dir; // comment.md lands here, not in the repo

  execFileSync(process.execPath, [join(import.meta.dirname, 'submit-trip.mjs')], { cwd, env: { ...env, ISSUE_BODY: '```json\n' + JSON.stringify(sample) + '\n```', ISSUE_AUTHOR: 'alice', ISSUE_NUMBER: '7' } });
  assert.match(readFileSync(env.GITHUB_OUTPUT, 'utf8'), /ok=true[\s\S]*slug=prague-in-3-days-alice/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'prague-in-3-days-alice.json'), 'utf8')).meta.author, 'alice');

  execFileSync(process.execPath, [join(import.meta.dirname, 'submit-trip.mjs')], { cwd, env: { ...env, ISSUE_BODY: 'nothing', ISSUE_AUTHOR: 'bob' } });
  assert.ok(existsSync(join(dir, 'comment.md')));

  execFileSync(process.execPath, [join(import.meta.dirname, 'publish-trips.mjs')], { cwd, env });
  const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
  assert.deepEqual(index.map((e) => e.id).sort(), ['old-trip', 'prague-in-3-days-alice']);
  const old = index.find((e) => e.id === 'old-trip');
  assert.equal(old.discussionUrl, 'https://x/discussions/3');
  assert.equal(old.author, 'a TREK admin');
});

test('shapeComments drops hidden comments and keeps the public fields', () => {
  const out = shapeComments('https://x/discussions/3', {
    comments: { nodes: [
      { body: 'Go early', createdAt: '2026-12-01T10:00:00Z', url: 'https://x/c1', isMinimized: false, author: { login: 'ann' }, extra: 'drop' },
      { body: 'spam', isMinimized: true, author: { login: 'bot' } },
      { body: 'From a deleted user', author: null },
      { body: '   ', author: { login: 'empty' } },
    ] },
  });
  assert.equal(out.count, 2);
  assert.deepEqual(out.comments[0], { author: 'ann', body: 'Go early', createdAt: '2026-12-01T10:00:00Z', url: 'https://x/c1' });
  assert.equal(out.comments[1].author, 'ghost');
  assert.deepEqual(shapeComments('u', null), { discussionUrl: 'u', count: 0, comments: [] });
});
