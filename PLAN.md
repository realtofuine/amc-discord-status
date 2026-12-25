# AMC tickets → Discord status (revised plan)

Researched 24 Dec 2026. **[changed]** marks a difference from the original plan.
Nothing here has been run against a real Discord account yet. Phase 1 does that.
See the live results at the end of Phase 1. Phases 2 to 7 are built; README.md describes the
result and is kept current. This file records the reasoning.

## Goal

When a movie I booked at AMC is playing, show "Watching <movie>" on Discord, then
clear it afterwards. Personal use, for a few people:
each email address is matched to its own Discord account. Ships as a Docker image built
by GitHub Actions and runs on an always-on server.

## Architecture

AMC order email → Gmail filter forwards it to a dedicated mailbox
→ container polls over IMAP → parse, store in SQLite → Discord headless session

- One long-running process, one container. State in SQLite on a `/data` volume.
- **Only outbound connections. No published ports. [changed]**
- Parsing and scheduling are pure functions with no network access.
- **Only the `run` process calls Discord. [changed]** Other commands write to SQLite
  and `run` acts on it. Otherwise two processes can refresh the same token and lose
  the login. The one exception is `auth`, which obtains a new login.

### Stack [changed]

| Part       | Choice                             | Why                                                                                                         |
| ---------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Runtime    | Node 26 LTS, `node:26-trixie-slim` | Current LTS; image has amd64 and arm64                                                                      |
| Database   | built-in `node:sqlite`             | No native module to compile per architecture. It is a release candidate, so keep it behind one small module |
| Mail       | `imapflow` + `postal-mime`         | `mailparser` had open security advisories (Dec 2026)                                                        |
| Time zones | `luxon`                            | Local showtime → UTC, including DST                                                                         |
| Checks     | `tsc`, Biome, Vitest               | TypeScript is at 7.x; `typescript-eslint` supports only `<6.1`                                              |

## Manual steps (the user does these)

1. Create a Discord app. Under **Discord Social SDK → Getting Started**, submit the form,
   describing the project truthfully. **Leave Public Client off** and copy the client ID
   and client secret. No redirect URL is needed. **[changed]**
2. In Discord, turn on activity sharing, or the status is hidden. It is also hidden while
   you are set to Invisible. **[changed]**
3. Create the dedicated Gmail account, turn on 2-Step Verification (not security-key-only,
   which blocks app passwords), and create an app password. IMAP is always on in personal
   Gmail. Changing the account password revokes the app password.
4. In the source mailbox, add the forwarding address and confirm it. Then create a filter
   `from:noreply@email.amctheatres.com` → forward (all of it, so refund emails arrive too), and tick
   **Never send to Spam**. Add the same never-spam filter in the dedicated mailbox.
5. Get a free TMDB API key.
6. Create a GitHub repo.
7. After the first image is published, set the package's visibility. GHCR packages start
   **private**. To keep it private, run `docker login ghcr.io` on the server. **[changed]**

## Phase 1: Prove Discord works (do this first)

### Login [changed: device code instead of a callback server]

Discord documents a device flow: the command prints a link and code, you approve on any
device. This removes the callback server, port 8787 and the SSH tunnel.

1. `POST /api/v10/oauth2/device/authorize` with `scope=openid sdk.social_layer_presence`,
   authenticated with the client ID and secret.
2. Print `verification_uri_complete`. The code lasts about 5 minutes.
3. Poll `POST /oauth2/token` with
   `grant_type=urn:ietf:params:oauth:grant-type:device_code` every `interval` seconds.
   Handle `authorization_pending`, `slow_down`, `expired_token` and `access_denied`.
4. Save the access token, refresh token and expiry.

Fallback if device login is refused: authorization code + PKCE + `state`.

**Bug fixed:** the original had no client secret. PKCE login works without one, but Discord
rejects _refreshes_ without the secret unless the app is a Public Client, so the status
would have stopped working after about 7 days.

### Set the status

`POST /api/v10/users/@me/headless-sessions`

```json
{
	"activities": [
		{
			"type": 3,
			"name": "Test Movie",
			"application_id": "<APP_ID>",
			"platform": "desktop"
		}
	]
}
```

- Exactly one activity. `type`, `name`, `application_id` and `platform` are all required.
- `name` is 1–128 characters, so truncate titles.
- The response has a `token`. Send it back as top-level `token` to update. **Save the token
  from every response**, since it may change. Updating without it creates a second session,
  and the old one lingers for up to 20 minutes.
- **`202` is not success [changed]:** it means Discord has not cached the app yet. Wait
  `retry_after` and retry. Check the units: one client treats the value as seconds, while
  another's fallback of 4000 suggests milliseconds.
- Clear: `POST /users/@me/headless-sessions/delete` with `{"token": "..."}` → `204`.

### What is known about this API

| Question               | Finding                                                                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Officially documented? | No. Described in community docs and used by several open-source projects                                                                          |
| Which scope?           | `sdk.social_layer_presence`. The endpoint needs `activities.write`, which this scope includes; Discord does not grant `activities.write` directly |
| `platform: "desktop"`? | Used by two working projects                                                                                                                      |
| Type 3 (Watching)?     | A valid activity type, but those projects default to type 0. **Unverified here**                                                                  |
| Lifetime               | 20 minutes                                                                                                                                        |

- The consent screen also mentions friends and invites. This app must never use those.
- Discord support told one developer that this functionality "is not intended to be readily
  available", then pointed them to the Social SDK. **It could be withdrawn without notice.**
- I could not read the full Social SDK Terms (the page blocks automated access), and the
  SDK is aimed at games. Read them before submitting the form.

### Phase 1 checklist

View the profile from a **second account**, with your own Discord apps closed:

- [ ] Device login works and grants the scope
- [ ] It says "Watching Test Movie", not "Playing" or the app's name
- [ ] It works with only the phone app, and with every Discord app closed
- [ ] What it does to your online/offline dot
- [ ] It survives 25 minutes with a refresh every 10
- [ ] A forced token refresh works; record whether the refresh token changes
- [ ] The response to an expired session token is recorded
- [ ] Delete clears it promptly

### Live results, 24 Dec 2026 (Public Client test mode)

- Device login works, and the scope is granted without special approval.
- The API accepted type 3 (Watching) with `platform: "desktop"`, and accepted the clear.
- A forced refresh works, and Discord **changes the refresh token** each time.
- The profile showed "Watching Test Movie" (confirmed by the user).
- One status stayed up for 30 minutes through its 10-minute renewals, then cleared.
- The poster and countdown show. Discord fetches image links itself but crops them to a square,
  so posters are padded first (see README).
- Deleting a session that is already gone still returns `204`.
- Not yet confirmed: the online dot with every Discord app closed, and login with the client secret.

**Stop and report if this fails.** If only type 3 fails, ask whether "Playing" is acceptable.
Never use a Discord user token or self-bot.

## Phase 2: Parse emails

Recognize a ticket by its content, or by `AMC … Order Number` in the subject, allowing `Fwd:`. Gmail filter forwarding normally
keeps the original sender and subject; manual forwarding changes both.

Relevant body text (IDs are fake):

```text
Order Number:
1234567890

Ticket Confirmation#:
0123456789

Example Movie

1:45 PM 3/5/2030

AMC Example 12

The listed showtime is when trailers and additional content begin. The movie will
start 25-30 minutes after the listed showtime.

Auditorium: 1
Reserved Seats: A1
```

- **First get a real email** ("Show original"), check its MIME parts, and make a redacted
  fixture. Ask for a multi-ticket order and a refund email if they exist.
- Strip tracking URLs, `&zwnj;` and other zero-width characters.
- Anchor on the confirmation number and date/time pattern, not line numbers.
- Keep confirmation numbers as **text**: they can start with 0.
- Use `THEATRE_TZ`, default `America/Chicago`. One zone applies to every theatre, so a
  booking made while travelling will be off.
- Store only: confirmation number (unique key), order number, title, start time in UTC, cancelled
  flag, and the booking's email address.
- Do not store or log seats, payment details, Stubs numbers or QR codes.
- **Accept only allowed senders [changed]:** AMC, plus linked addresses for manual
  forwards. Otherwise anyone who learns the address could put text on your profile.
  A From header can be faked, so also keep the address private.

### Whose ticket it is [changed]

- Forwarded by a filter: the original recipient in `To`, or else the first address in
  `X-Forwarded-For`. Forwarded by hand: the sender.
- Compare addresses without capitals or `+tags`, and for Gmail without dots.
- Look up the Discord account when showing the status, not when saving, so linking an address
  later also covers tickets that are already stored. Alert when an address is not linked.
- Keep login, session, retries and alerts separate for each Discord account.

### Mail handling [changed]

- Create the `Processed`, `Parse-Failed` and `Ignored` folders if missing.
- Save to SQLite **first**, then move the email. A crash in between only causes a harmless
  re-read, because the insert is an upsert.
- The same confirmation number with a new time updates the showing. A re-read never
  un-cancels one.
- Not an order → `Ignored`. Order that cannot be parsed → `Parse-Failed`, plus an alert.
- Do not depend on the read/unread flag.

## Phase 3: Runtime

- `GET /3/search/movie`, prefer the release nearest the showtime, then fetch its runtime.
- Strip format suffixes such as "IMAX" for the search.
- Use the match's poster as the image, and count down to the estimated end.
- End time = listed showtime + 30 min + runtime. With no match or a runtime of 0, use
  150 min as the runtime.
- A TMDB failure must never block the status: use the fallback and retry later.
- TMDB terms: free for non-commercial use, **cache for at most 6 months**, and put its
  attribution notice and logo in the README. **[changed]**

## Phase 4: Main loop

- Poll IMAP every 5 minutes. Check the schedule every minute.
- If a showing has `start <= now < end` and is not cancelled, create the session and
  refresh it every 10 minutes.
- **Overlapping showings: the latest start wins. [changed]** Two tickets to the same
  showing cause no change.
- Stored session token rejected → create one new session. When nothing is playing and a
  session is stored, delete it; "already gone" counts as success.
- Remove showings that ended more than 7 days ago.
- IMAP, TMDB and Discord fail independently. A mail outage must not stop a known showing.
- On 429, respect `Retry-After`. Use exponential backoff with jitter for other errors.
- Set a timeout on every network call so the loop cannot hang.
- On SIGTERM, close cleanly and **leave the status up**, so an update mid-movie does not
  make it flicker. If the container never returns, it expires within 20 minutes.
- On start, resume from SQLite.

### Discord tokens [changed]

- Access tokens last about 7 days. Refresh when under 2 days remain, **even with no movie
  booked**, so a problem shows up before the next showing.
- Treat refresh tokens as single-use: save the new one before calling anything else.
  Save only if the stored token is still the old one, so a simultaneous `auth` is not
  overwritten.
- `invalid_grant` → mark authorization lost, stop retrying, alert. Do not treat timeouts or
  5xx as lost. Keep reading mail while unauthorized.

### Alerts [changed]

Docker does **not** restart or notify on "unhealthy". Send an optional Discord DM from the app's bot, or a POST to `NOTIFY_URL` (such as
an ntfy topic) that gets one message when authorization is lost, IMAP login fails, or an
order cannot be parsed. Never include the movie, order details, person or tokens.

## Phase 5: Commands

| Command                 | Effect                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `run` (default)         | Main loop                                                                            |
| `auth <email>`          | Device login; safe while `run` is active                                             |
| `list`                  | Showings with local start and end                                                    |
| `cancel <confirmation>` | Cancel a showing                                                                     |
| `clear`                 | Clear the status and hide the current showing, so the next check does not restore it |
| `test-status <title>`   | Show a test status for 5 minutes                                                     |
| `health`                | Used by `HEALTHCHECK`                                                                |

Also `people`, `unlink`, `assign`, `restore` and `test-notify`; see the README. With several accounts,
`clear` and `test-status` need an email address.

`cancel`, `restore`, `clear` and `test-status` take effect at the next one-minute check.

Cancellation emails list the refunded tickets, which are read directly (see `test/fixtures/cancellation.txt`).
Other refund and reschedule emails are applied as a best guess: match a
known order or confirmation number, and do nothing when the meaning is unclear. Revisit
`src/changes.ts` once a real example exists.

## Phase 6: Docker

- Multi-stage. Run the build stage on `$BUILDPLATFORM`; the final stage only copies files.
  With no native modules, arm64 needs no emulation. **[changed]**
- Final image: production dependencies only, `USER node`, `/data` owned by `node`.
- Put the CLI on the PATH as `amc`. `exec` ignores the image's entrypoint.
- `HEALTHCHECK` runs `amc health`: heartbeat under 3 minutes old and authorization valid.
- `.dockerignore`: `.env`, `data/`, `.git`, test fixtures.
- `compose.yaml`: published image, `restart: unless-stopped`, `init: true`,
  `env_file: .env`, named volume, log rotation, `read_only: true` with a `/tmp` tmpfs,
  `cap_drop: [ALL]`, `no-new-privileges`. No `ports`.

First start on the server:

```bash
docker compose up -d
```

```bash
docker compose exec app amc auth you@gmail.com
```

Update:

```bash
docker compose pull && docker compose up -d
```

Losing `/data` means logging in again and losing stored showings. A backup contains the
Discord token, and restoring an old one may need a new login.

Configuration, with a committed `.env.example`:

```text
DISCORD_CLIENT_ID=
DISCORD_CLIENT_SECRET=
IMAP_HOST=imap.gmail.com
IMAP_USER=
IMAP_PASSWORD=
TMDB_API_KEY=
THEATRE_TZ=America/Chicago
STATUS_START=showtime
NOTIFY_URL=
```

Validate at startup and name any missing value without printing the others.
`STATUS_START` is `showtime` or `feature` (30 minutes later).

## Phase 7: GitHub Actions

`.github/workflows/build.yml`:

- **Pull request:** lint, typecheck, test, and build the image without pushing.
- **Push to `main`:** the same checks, then push `latest` and `sha-<commit>`.
- **Tag `v*.*.*`:** the same checks, then push the version tags. Set `latest=false` in the
  metadata action's `flavor`, so a tag on an old commit cannot move `latest`.
- The publish job has `needs: check`, so a failed check blocks the push.
- Publish to `ghcr.io/<owner>/<repo>` for `linux/amd64` and `linux/arm64`. Lowercase the
  name (the metadata action does this).
- Before pushing, start the built image once and run a command in it.
- Log in with `GITHUB_TOKEN`. Permissions: `contents: read`, plus `packages: write` only on
  the publish job.
- Current major versions: `actions/checkout@v7`, `actions/setup-node@v7`,
  `docker/setup-buildx-action@v4`, `docker/login-action@v4`, `docker/metadata-action@v6`,
  `docker/build-push-action@v7`. Pin to commit SHAs; Dependabot updates them. QEMU is not
  needed to build. Use the GitHub Actions build cache.
- Dependabot for npm, Docker and GitHub Actions.

CI needs no app secrets. Discord, IMAP and TMDB values exist only in `.env` on the server.

## Privacy and secrets

- Show only "at AMC Theatres", the title, poster and time left. Never which theatre, auditorium or seat.
- The status still tells people you are out, and roughly for how long.
- `/data` and `.env` are secrets. Run `chmod 600 .env`.
- Never commit `.env` or real emails. Use redacted fixtures.

## Tests

- Parser: normal, `Fwd:`, multiple tickets, promo, malformed, disallowed sender, leading zero
- Duplicate email creates one showing; changed time updates it; cancelled stays cancelled
- Showing that crosses midnight; daylight saving changes
- Before, during and after a showing; cancelled; overlapping
- Expired session token, changed session token, `202`, `429`
- Refresh token rotation, `invalid_grant` vs. timeout, `auth` during a refresh
- Restart during a showing; `clear` is not undone by the next check
- TMDB down, no match, runtime 0

Use a fake clock and a fake Discord server.

## Done when

- A forwarded test email with a current showtime sets the status within 10 minutes of
  reaching the dedicated mailbox.
- The status survives past 20 minutes and a container restart, then clears within 2 minutes
  of the end.
- **A forced token refresh works, and the app still works after 8 days. [changed]**
- A push to `main` publishes a working image. The only manual step is the one-time package
  visibility setting.

## Decisions

- **Account:** several, each matched to an email address. Each owner approves their own link with
  `auth`, which prints the linked username to confirm it is the right one.
- **Start:** the listed showtime.
- **Repo and image:** public. Never commit names, real emails or `.env`.
- **Host:** an always-on server. The image covers amd64 and arm64.

What a different account owner means:

- The status follows the _bookings_, so it shows even if that person did not go.
  `cancel` skips a showing.
- They need activity sharing on, and must not be set to Invisible.
- `/data` holds a login to their account. They can revoke it in Discord under
  User Settings → Authorized Apps.
- If the login is lost, they must approve a new link, so set up `NOTIFY_URL`.

## Sources

- Discord OAuth2, PKCE and refresh rules: https://docs.discord.com/developers/topics/oauth2
- Discord device login: https://docs.discord.com/developers/discord-social-sdk/development-guides/account-linking-on-consoles
- Social SDK scopes: https://docs.discord.com/developers/discord-social-sdk/core-concepts/oauth2-scopes
- Social SDK Terms (not readable by me): https://support-dev.discord.com/hc/en-us/articles/30225844245271-Discord-Social-SDK-Terms
- Headless sessions (community docs): https://docs.discord.food/resources/presence
- Projects using it: https://github.com/BrookenRecord/studio-activity (includes the Discord support reply), https://github.com/zane108231/jiyustatus
- Gmail: https://support.google.com/accounts/answer/185833, https://support.google.com/mail/answer/10957, https://support.google.com/mail/answer/7126229
- TMDB: https://developer.themoviedb.org/docs/faq, https://www.themoviedb.org/api-terms-of-use
- Node SQLite: https://nodejs.org/api/sqlite.html
- GHCR: https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry
