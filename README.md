# AMC tickets → Discord status

When a movie you booked at AMC is playing, this shows "Watching <movie>" on a Discord profile,
with "at AMC Theatres", the poster and the time left, then clears it. It never shows which theatre,
auditorium or seat.

AMC's order email is forwarded to a dedicated mailbox. The container reads it, looks up the
runtime and poster, and updates Discord directly. No Discord app needs to be running, and the
container opens no ports.

> Discord does not officially document the endpoint this uses, so it could stop working.

## Setup

### 1. Discord app

1. Create an app at <https://discord.com/developers/applications>.
2. Open **Discord Social SDK → Getting Started**, read the terms and submit the form truthfully.
3. On the **OAuth2** page, leave **Public Client** off. Copy the client ID and client secret.

### 2. Mailbox

1. Create a separate Gmail account. Turn on 2-Step Verification, then create an
   [app password](https://myaccount.google.com/apppasswords). Changing the account's password
   later cancels the app password.
2. In your own Gmail, open **Settings → Forwarding and POP/IMAP** and add the new address. Confirm
   it from the email that arrives in the new mailbox.
3. Create a filter with From `noreply@email.amctheatres.com` and nothing else. Choose **Forward it
   to** the new address and **Never send it to Spam**.
4. In the new mailbox, create the same filter with only **Never send it to Spam**.

### 3. TMDB

Get a free API key at <https://www.themoviedb.org/settings/api>.

### 4. Server

Put `compose.yaml` and `.env.example` in a folder. Copy the example to `.env`, fill it in, and
keep it private:

```bash
chmod 600 .env
```

```bash
docker compose up -d
```

Link the Discord account. The link lasts about 5 minutes and the **account owner** must open and
approve it. The approval screen mentions friends and invites because Discord offers no narrower
permission; this app only reads the username and sets the status.

```bash
docker compose exec app amc auth
```

Then try it, and look at the profile from another account:

```bash
docker compose exec app amc test-status "Dune: Part Two"
```

The account must share its activity and not be set to Invisible.

## Alerts by Discord DM (optional)

The app's bot can message you when the Discord login is lost, the mailbox cannot be read, or an AMC
email changed a ticket or was unclear. Docker does not tell you about any of these.

1. In the developer portal, open your app's **Bot** page. Choose **Reset Token** and copy it to
   `DISCORD_BOT_TOKEN`.
2. A bot can only message people it shares a server with. Make a private server for just you and the
   bot, then open this link with your client ID filled in. The bot needs no permissions.
   `https://discord.com/oauth2/authorize?client_id=YOUR_CLIENT_ID&scope=bot&permissions=0`
3. In Discord, turn on **User Settings → Advanced → Developer Mode**. Right-click your own name, choose
   **Copy User ID**, and put it in `NOTIFY_DISCORD_USER_ID`. This is whoever should get the alerts, not
   necessarily the linked account.
4. Apply the settings and send a test:

```bash
docker compose up -d
```

```bash
docker compose exec app amc test-notify
```

Alerts never include the movie or order. For another service, such as ntfy, set `NOTIFY_URL`.

## Commands

Run these as `docker compose exec app amc <command>`.

| Command                 | Effect                                             |
| ----------------------- | -------------------------------------------------- |
| `list`                  | Show stored tickets and their estimated end        |
| `cancel <confirmation>` | Never show this ticket, for example after a refund |
| `clear`                 | Clear the status and skip the current movie        |
| `test-status <title>`   | Show a test status for 5 minutes                   |
| `auth`                  | Link a Discord account, or link it again           |
| `test-notify`           | Send yourself a test alert                         |
| `health`                | Check the main loop and the Discord login          |

Changes take effect within about a minute.

## Good to know

- The end is an estimate: showtime + 30 minutes of trailers + the runtime, or 150 minutes when TMDB
  has no runtime.
- `THEATRE_TZ` applies to every theatre, so a movie booked in another time zone will be off.
- The status follows the ticket, whether or not anyone went.
- Refund and cancellation emails cancel the matching ticket, and reschedule emails move it. **This is a
  best guess**, because no real example was available. If an email is unclear, such as a partial
  refund, nothing changes. Check with `list`, and fix mistakes with `cancel` or `restore`.
- Emails that are unclear or cannot be read go to `Parse-Failed` and trigger an alert. Mail that is not
  about an order is left alone.
- Discord crops images to a square, so posters are fitted into one by the free public service
  [wsrv.nl](https://wsrv.nl). It only sees the poster's public address.
- Run only one copy.
- The data volume and `.env` are secrets. The account owner can unlink the app at any time in Discord
  under **User Settings → Authorized Apps**.

## Update

```bash
docker compose pull && docker compose up -d
```

## Development

Needs Node 24 or later.

```bash
npm ci && npm run lint && npm run typecheck && npm test
```

Pushes to `main` publish `latest`; tags such as `v1.2.3` publish version tags. The first published
image is private until you change the package's visibility on GitHub.

Never commit real emails or `.env`. The files in `test/fixtures` are invented.

## Credits

<a href="https://www.themoviedb.org"><img src="https://www.themoviedb.org/assets/v4/logos/v2/blue_short-8e7b30f73a4020692ccca9c88bafe5dcb6f8a62a4c6bc55cd9ba82bb2cd95f6c.svg" alt="TMDB" width="160"></a>

This product uses the TMDB API but is not endorsed or certified by TMDB. It uses TMDB and the TMDB
APIs but is not endorsed, certified, or otherwise approved by TMDB.
