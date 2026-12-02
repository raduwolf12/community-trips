// node --test scripts/server.test.js — exercises the plugin routes with a fake ctx.
const test = require('node:test');
const assert = require('node:assert/strict');
const plugin = require('../server/index.js');

const route = (method, path) => plugin.routes.find((r) => r.method === method && r.path === path).handler;
const body = (res) => JSON.parse(res.body);

function fakeCtx(overrides = {}) {
  const calls = { places: [], assigns: [], trips: [], days: [] };
  const ctx = {
    calls,
    log: { error() {}, info() {} },
    trips: {
      getById: async () => ({ id: 1, title: 'Prague', location: 'Prague, CZ' }),
      getPlaces: async () => [
        { id: 10, name: 'Old Town Square', category: { name: 'Sightseeing landmark' }, lat: 50.08, lng: 14.42, notes: 'door code 1234', price: 30 },
        { id: 11, name: 'Hotel Josef', address: 'Rybná 20', category: 'Hotel' },
        { id: 12, name: 'Somewhere later' },
      ],
      getDays: async () => [
        { id: 2, date: '2026-05-02', assignments: [{ place_id: 11 }] },
        { id: 1, date: '2026-05-01', title: 'Arrival', assignments: [{ place: { id: 10 } }] },
      ],
      getReservations: async () => [
        { type: 'train', confirmation_number: 'ABC123', endpoints: [{ name: 'Berlin', depart_at: '2026-05-01T08:00' }, { name: 'Prague' }] },
      ],
      create: async (input) => { calls.trips.push(input); return { id: 99, title: input.title }; },
      ...overrides.trips,
    },
    places: { create: async (tripId, input) => { calls.places.push(input); return { id: 500 + calls.places.length }; } },
    days: { create: async (tripId, input) => { calls.days.push(input); return { id: 700 + calls.days.length }; } },
    itinerary: { assign: async (tripId, dayId, placeId) => { calls.assigns.push([dayId, placeId]); return {}; } },
  };
  return ctx;
}

test('export orders days by date and leaves out private fields', async () => {
  const res = await route('GET', '/trip/export')({ query: { tripId: '1' } }, fakeCtx());
  assert.equal(res.status, 200);
  const { trip, text } = body(res);
  assert.deepEqual(trip.blocks.map((b) => b.type), ['heading', 'body', 'day', 'place', 'day', 'place', 'heading', 'place']);
  assert.equal(trip.blocks[1].data.text, 'Train: Berlin → Prague');
  assert.equal(trip.blocks[2].data.title, 'Arrival');
  assert.equal(trip.blocks[3].data.name, 'Old Town Square');
  assert.equal(trip.blocks[3].data.category, 'Attraction');
  assert.equal(trip.blocks[3].data.lon, 14.42);
  for (const secret of ['ABC123', '1234', '2026-05-01', 'price']) assert.ok(!text.includes(secret), `leaked ${secret}`);
});

test('export refuses a trip with no places', async () => {
  const ctx = fakeCtx({ trips: { getPlaces: async () => [] } });
  assert.equal((await route('GET', '/trip/export')({ query: { tripId: '1' } }, ctx)).status, 400);
});

test('import validates input before touching the network', async () => {
  const handler = route('POST', '/trip/import');
  assert.equal((await handler({ body: { slug: '../etc', startDate: '2026-05-01' } }, fakeCtx())).status, 400);
  assert.equal((await handler({ body: { slug: 'ok', startDate: 'tomorrow' } }, fakeCtx())).status, 400);
});

test('import creates the trip and schedules places in batches', async () => {
  const file = {
    guide: { title: 'Rome' },
    meta: { author: 'alice' },
    blocks: [
      { type: 'heading', data: { text: 'Getting around' } },
      { type: 'day', data: { dayNumber: 1 } },
      ...Array.from({ length: 9 }, (_, i) => ({ type: 'place', data: { name: 'P' + i, lat: 41.9, lon: 12.5 } })),
      { type: 'day', data: { dayNumber: 2 } },
      { type: 'place', data: { name: 'Day two' } },
      { type: 'heading', data: { text: 'More places' } },
      { type: 'place', data: { name: 'Loose' } },
    ],
  };
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    assert.match(String(url), /\/marketplace\/trips\/rome-alice\.json$/);
    return { ok: true, json: async () => file };
  };
  try {
    const ctx = fakeCtx({ trips: { getDays: async () => [{ id: 1, date: '2026-05-01' }] } });
    const handler = route('POST', '/trip/import');
    let res = body(await handler({ body: { slug: 'rome-alice', startDate: '2026-05-01' } }, ctx));
    assert.deepEqual([res.tripId, res.completed, res.total, res.done], [99, 8, 11, false]);
    assert.deepEqual(ctx.calls.trips[0], { title: 'Rome', description: 'From Community Trips, shared by alice.', start_date: '2026-05-01', end_date: '2026-05-02' });
    res = body(await handler({ body: { slug: 'rome-alice', startDate: '2026-05-01', tripId: 99, offset: 8 } }, ctx));
    assert.deepEqual([res.completed, res.done], [11, true]);
    assert.equal(ctx.calls.trips.length, 1);
    assert.equal(ctx.calls.places.length, 11);
    assert.equal(ctx.calls.places[0].lng, 12.5);
    // 9 on day 1 (existing day id 1), 1 on day 2 (created), the loose place unscheduled
    assert.equal(ctx.calls.assigns.length, 10);
    assert.deepEqual(ctx.calls.days, [{ date: '2026-05-02' }]);
  } finally {
    global.fetch = realFetch;
  }
});
