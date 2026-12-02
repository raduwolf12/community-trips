# Community Trips

Browse real trips other TREK users have shared, import one as your own trip,
and share yours through a reviewed GitHub issue. No tokens needed.

## What it does

Community Trips is a TREK page listing real itineraries that other TREK users
have shared. These are trips someone actually planned, not curated guides,
and each one is reviewed before it appears here.

**Browse** shows a searchable list of shared trips: the newest as a large
banner, the rest as cards with a location, author, and place or day count.
**View** opens a trip's detail page with its day-by-day itinerary, a
breakdown by category, and an interactive map with a pin for every place
that has coordinates. The **Suggestions** panel shows what other travellers
have said about the trip: a place to add, a better order for a day, or a
warning about something that has changed. **Add a suggestion on GitHub**
opens the trip's discussion so you can join in.

**Import** turns a shared trip into a real trip in your own TREK. You pick a
start date, and the plugin creates the trip, adds every place and schedules
each one on the right day. From then on it is an ordinary trip you can edit,
share with travel companions or delete.

**Share a trip** lets anyone pick one of their own trips and review exactly
what will become public before anything leaves TREK. Only public,
place-level information is included: place names, addresses, coordinates,
categories and descriptions, plus a route-level summary of transport
bookings such as "Train: Berlin → Prague". Booking and confirmation
numbers, dates, times, prices, notes and your email are always left out.
The plugin then opens a GitHub issue form, where you paste the trip and
submit it under your own GitHub account. A bot in the community-trips
repository checks the data, removes anything outside the allowed fields
and opens a pull request. A maintainer reviews your first trip; once you
have one trip published, later ones go live straight away. Each published
trip gets its own suggestions discussion. Sharing the same trip title again
later updates your existing entry instead of adding a copy.

## Screenshots

![Community Trips — reviewing a trip before sharing it](docs/screenshot.png)

Sharing a trip: the review step shows every place exactly as it will be
published, with the trip data to paste into the GitHub form underneath.
Behind it is the browse list, where each shared trip has **View** and
**Import** actions.

## Permissions

| Permission | Why |
|---|---|
| `http:outbound` | Marker permission required alongside the specific outbound hosts below. |
| `http:outbound:raw.githubusercontent.com` | Reads the shared trips (plain JSON files in the public community-trips repository) for the browse list, the trip pages and imports. Read-only and keyless: nothing about you is sent there. |
| `http:outbound:a.tile.openstreetmap.fr` | Loads the free, keyless OpenStreetMap tiles (HOT style, hosted by OpenStreetMap France) on a trip's detail page, so places with coordinates appear as pins on a real map. Only the tile coordinates being viewed are sent. |
| `db:read:trips` | Lists your own trips so you can pick one to share, and reads its places, days and bookings to build the public copy you review. |
| `db:create:trips` | Creates a new trip in your TREK when you import a shared trip. |
| `db:write:places` | Adds the shared trip's places to the trip that import created. |
| `db:write:days` | Creates any missing days on the imported trip so every place lands on the right date. |
| `db:write:itinerary` | Schedules each imported place on its day, in the order the original trip had. |

All writes happen only when you press **Import**, only on the new trip that
import creates, and only with your own TREK permissions.

## Setup

1. Install and activate the plugin. Browsing, viewing and importing need no
   setup at all.
2. Open **Community Trips** from the main navigation.
3. To share a trip you need a free GitHub account. Press **Share a trip**,
   review the trip, then press **Open GitHub form**. If the trip data is not
   filled in already, press **Copy** in the plugin and paste it into the form.

Upgrading from 1.x: the GitHub token setting is gone and can be deleted from
your password manager, and the old local "My imported trips" copies are no
longer shown. Every shared trip is still listed, and importing it now
creates a real, editable trip instead.

### Maintaining the community-trips repository

The repository runs three GitHub Actions:

- **Share trip intake** turns each `share-trip` issue into a pull request.
  Authors who already have a trip published are merged automatically; set
  the repository variable `AUTO_MERGE_TRUSTED` to `false` to review every
  submission by hand.
- **Publish trips** rebuilds `marketplace/trips/index.json` and opens the
  suggestions discussion after a merge.
- **Sync suggestions** copies each discussion's comments into
  `marketplace/comments/` whenever a comment changes (and every six hours),
  which is what the plugin shows in its Suggestions panel.

They need **Settings → Actions → General → Allow GitHub Actions to create
and approve pull requests** turned on, Discussions enabled, and a
`share-trip` label. The scripts have tests: `npm test`.

## License

MIT
