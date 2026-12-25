# AMC tickets → Discord status

When a movie you booked at AMC is playing, this shows "Watching <movie>" on your Discord profile,
with "at AMC Theatres", the poster and the time left, then clears it. It never shows which theatre,
auditorium or seat. Several people can share one copy: each email address is matched to its own
Discord account.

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

Everyone who takes part does steps 2 and 3 in the mailbox that AMC writes to, all forwarding to the
same new address.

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

Link a Discord account to the email address that AMC writes to. The link lasts about 5 minutes and the
**account owner** must open and
approve it. The approval screen mentions friends and invites because Discord offers no narrower
permission; this app only reads the username and sets the status.

```bash
docker compose exec app amc auth you@gmail.com
```

Run it again for each other person, with their address. Dots in Gmail addresses, capitals and
anything after a `+` do not matter. One Discord account can have several addresses.

Then try it, and look at the profile from another account:

```bash
docker compose exec app amc test-status you@gmail.com "Dune: Part Two"
```

The account must share its activity and not be set to Invisible.

## Alerts by Discord DM (optional)

The app's bot can message you when the Discord login is lost, the mailbox cannot be read, or an AMC
email was unclear or was for someone who is not linked. Docker does not tell you about any of these.
It does not message you when an email cancels or moves a ticket; run `list` to see that.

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

Alerts never include the movie, order or person. For another service, such as ntfy, set `NOTIFY_URL`.

## Bot command

Once the bot is set up for alerts, type `/bookings` in a server it is in, or in a direct message to it.
It lists everyone's upcoming movies with their times, posters and whose they are. Only linked people,
and whoever gets the alerts, can use it, and only the person who asks sees the reply. The bot cannot
read messages. If the command does not appear, restart Discord.

## Commands

Run these as `docker compose exec app amc <command>`.

| Command                         | Effect                                                          |
| ------------------------------- | --------------------------------------------------------------- |
| `people`                        | Show who is linked                                              |
| `auth <email>`                  | Link an address to a Discord account, or link it again          |
| `unlink <email>`                | Remove an address. The last one also deletes that Discord login |
| `list`                          | Show stored tickets, their estimated end and whose they are     |
| `assign <confirmation> <email>` | Move a ticket to another person                                 |
| `cancel <confirmation>`         | Never show this ticket, for example after a refund              |
| `restore <confirmation>`        | Undo a cancellation                                             |
| `clear [email]`                 | Clear the status and skip the current movie                     |
| `test-status [email] <title>`   | Show a test status for 5 minutes                                |
| `test-notify`                   | Send yourself a test alert                                      |
| `health`                        | Check the main loop and the Discord logins                      |

`clear` and `test-status` need the email only when several accounts are linked. Changes take effect
within about a minute.

## Good to know

- A ticket belongs to the address AMC sent it to, or to whoever forwarded it by hand. Only linked
  people can forward by hand.
- A ticket for an address that is not linked is stored but not shown, and triggers an alert. It shows
  up once you run `auth` for that address, or `assign` the ticket.
- If one person books for a group, only the account linked to that person's address shows it.
- The end is an estimate: showtime + 30 minutes of trailers + the runtime, or 150 minutes when TMDB
  has no runtime.
- `THEATRE_TZ` applies to every theatre, so a movie booked in another time zone will be off.
- The status follows the ticket, whether or not anyone went.
- Refund and cancellation emails cancel the tickets they list, in whatever order the emails arrive. If
  only some seats of a ticket are refunded, it is still cancelled; use `restore` if you are still going.
- Reschedule emails move the ticket. **This is a best guess**, because no real example was available. If
  an email is unclear, nothing changes. Check with `list`, and fix mistakes with `cancel` or `restore`.
- Emails are recognized by their content, not just their subject, so A-List Entourage reservations count.
- Emails that are unclear or cannot be read go to `Parse-Failed` and trigger an alert. So does an email
  that names a stored ticket without saying anything the app understands.
- Other mail from AMC or a linked address goes to `Ignored`. Mail from anyone else is left alone.
- Discord crops images to a square, so posters are fitted into one by the free public service
  [wsrv.nl](https://wsrv.nl). It only sees the poster's public address.
- Run only one copy.
- The data volume and `.env` are secrets. Each account owner can unlink the app at any time in Discord
  under **User Settings → Authorized Apps**.

## Update

```bash
docker compose pull && docker compose up -d
```

Versions before several accounts were supported did not know whose login they held. After updating
from one, run `auth <email>` again, and `assign` any stored tickets.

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
