# Earth In Sound

![Earth In Sound logo](public/NavbarAssets/DesktopAssets/SVG/EarthInSoundLogoOffNavbar.svg)

Earth In Sound is the website for a production company that also hosts a
podcast. The project scope is to present the company, its music-production
identity, artist-related work, podcast presence, community touchpoints, and
store access through a custom interface rather than a generic web header.

The current build focuses on a hardware-console-inspired navigation system.
Each navbar cell is treated as its own artwork surface, allowing every brand
area to develop a custom visual identity while still behaving as one coherent
site interface.

## Current Scope

- Brand-forward landing experience for Earth In Sound.
- Custom navbar as the primary interface object.
- Dedicated sections for Earth In Sound, Jason Walton, I Hate Music, account,
  store, and cart access.
- Better Auth email/password sign-up, sign-in, sign-out, and project user
  profiles with owner/admin/user roles.
- Account settings for usernames, passwords, active sessions, and confirmed
  account closure, with atomic username/profile synchronization.
- I Hate Music podcast page powered by the public Acast RSS feed.
- A structure that supports future custom artwork per cell.

## Out Of Scope For The Current Build

- Full page content for every navigation target.
- Checkout and payment behavior.
- Email verification, emailed password recovery, and administrative account UI.
- Podcast hosting infrastructure.
- Store inventory or payment integration.

## Verification

Run `npm run verify` before merging or deploying a completed change. It checks
TypeScript, lint rules, unit behavior, database and authentication behavior,
browser interactions, responsive layouts, and the production build.

The browser authentication tests use a disposable local database under
`test-results`, so they never create accounts in the configured development or
production database. The production build does not connect to the database, so
GitHub verification needs no production credentials.

For a new database, run `npm run database:setup`. When an existing deployment
needs only the Better Auth schema update (including the rate-limit table), run
`npm run database:migrate:auth` against the intended database before deploying.
This does not run owner setup.
