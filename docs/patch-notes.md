Hachi Patch Notes

These notes are written for server owners and moderators. They include changes
that affect setup, security, day-to-day use, or visible bot behavior. For the
full developer history, see [CHANGELOG.md](https://github.com/FearlessKenji/Hachi/blob/main/CHANGELOG.md).

# v3.16.5 - 2027-01-02

### Modmail

- Clicking **Create Ticket** on the `#modmail` panel now asks for confirmation privately before opening a ticket (letting members know whether opening the ticket will ping the mod team based on the server's configured ping roles), while still linking directly to their existing channel if they already have an open ticket.

### Stream Notifications

- Ended Kick stream alerts now keep each stream's own last live preview screenshot instead of replacing it with Kick's shared static channel thumbnail (which caused multiple ended Kick embeds to display the same cached image). Both Twitch and Kick ended alerts also preserve their last live preview image when no VoD is available.

# v3.16.4 - 2026-12-30

### Stream Notifications

- Live Twitch and Kick stream alerts now update their stream preview image early right after a stream starts (so a newly started stream's first live frame replaces any cached or placeholder preview quickly) and then refresh it every 5 minutes even when the viewer count, title, and category stay unchanged. Kick alerts upload fresh preview frames directly (when Hachi has **Attach Files** permission in the announcement channel, falling back to Kick's image link otherwise) and clear the temporary preview attachment once the stream ends.

# v3.16.3 - 2026-12-30

### Stream Notifications

- Fixed Kick live stream preview images failing to load on stream announcements.

# v3.16.2 - 2026-12-30

### Fixes

- Fixed Twitch and Kick stream notifications failing after updating to v3.16.0 on existing servers until a manual database migration was run.
- Fixed reaction-role add and remove events failing when members reacted to messages.

# v3.16.1 - 2026-12-29

### Birthdays

- The Birthday Board, upcoming birthday reminders, and `/birthday list` now display members' server names instead of non-pinging mentions, fixing raw `<@userId>` IDs and `@unknown-user` on Discord mobile. Active Birthday Boards also update automatically in place when a listed member changes their server nickname or Discord username/display name.
- Moved the **Create a Card** button off upcoming birthday reminder pings onto the Birthday Board and added a **Set Upcoming Card** button (Manage Server) so creating and attaching birthday cards both happen directly from the board whenever an upcoming birthday doesn't have a card yet.
- Renamed **Set / Update Birthday** on the Birthday Board to **Set / Update Your Birthday**.

# v3.16.0 - 2026-12-27

### Stream Notifications

- `/stream add` now accepts optional `twitch` and `kick` usernames when a streamer uses different handles across platforms (re-linking automatically if you update a username while editing), and both `/stream add` and `/stream remove` now offer autocomplete for saved entries (including renamed handles).
- Stream alerts now use link buttons (`Watch Twitch` / `Watch Kick`, `Watch Twitch VoD` / `Watch Kick VoD`, and `Join Discord` when a Discord invite is set) and show `Started` / `Ended` as localized Discord timestamps in the embed with the date in the footer.
- Added a 90-second disconnect grace period on both Twitch and Kick so brief drops reconnect cleanly on the existing live alert instead of marking the stream ended and sending a duplicate ping.
- Fixed Kick VoD link retrieval after streams end so ended Kick announcements update with the replay button and thumbnail again.
- Viewer-count-only edits on live stream alerts are now throttled to every 5 minutes while title, category, button, and stream-ended updates remain immediate.

### Modmail & Setup

- Added **Modmail** to the `/setup` hub so server managers can configure Modmail alongside the other setup panels.
- `/modmail stored` now lets server managers look up and privately download stored ticket transcripts directly by ticket number (with autocomplete for up to 250 stored tickets on `/modmail stored` and `/modmail delete-stored`) or by selecting a ticket from the dropdown menu.

### Commands & Quality of Life

- Added the right-click **Edit Rules** message context menu (Manage Server) to edit existing Hachi rules embeds in place (title, body, and color) without reposting or disturbing verification reactions.
- Added autocomplete to `/raid incident`, `/raid report`, and `/raid evidence` (recent incident IDs), `/links fix remove`, `/links block remove`, and `/links whitelist url`, and `/security whitelist app` (saved application labels and IDs).
- `/birthday view` now defaults to your own birthday when no user is specified, and `/birthday list` defaults to the current month when no month is specified.
- Confirming a past-date `/timestamp` for next year now posts the timestamp publicly instead of leaving it inside the private confirmation reply.

# v3.15.2 - 2026-12-26

### Modmail

- The Modmail Tickets category is now kept private to Hachi and configured Modmail staff roles (`@everyone` cannot view it or ticket channels), and `@everyone` can no longer be selected as a Modmail access or ping role.
- Closing a Modmail ticket now removes the opener's ability to view, read history, send messages, or attach files until the ticket is reopened, and ensures `@everyone` remains denied access; re-running `/modmail setup` repairs privacy on existing open and closed ticket channels.

# v3.15.0 - 2026-12-22

### Link Fixing

- Added `/links whitelist` (Manage Server) so server staff can exempt specific URLs/paths, channels, users, or roles from automatic link fixing.
- Automatic link fixing now leaves spoilered links (`||...||`) untouched, and Instagram-to-KKInstagram rewriting skips bare profile links (`instagram.com/<username>`) by default while continuing to fix posts, reels, stories, and share links.

### Raid Protection

- Quarantine roles can no longer be set to roles with elevated or `Administrator` permissions, and selecting or manually assigning quarantine requires `Manage Roles` and standard role hierarchy.
- Server owners can now configure **Admin Policy** in `/raid setup`, including optional per-server break-glass responders (role and/or up to 10 users) authorized to quarantine compromised Administrators by stripping removable roles below Hachi (leaving roles untouched if an unremovable Administrator role remains), and an automated staff-spam policy that defaults to **Alert only**.
- Raid alert embeds now include a **Containment Warnings** section when automated actions fail (such as role-hierarchy blocks or unremovable Administrator roles) so moderators know manual action is needed.
- `/raid drill` now posts the blue **Raid Drill Alert** dry-run embed instead of the red live-incident alert.
- Additional spam messages and joins arriving during an active incident cooldown window are now handled as part of the active incident instead of being skipped.

### Birthdays & Reaction Roles

- Configuring or toggling the self-assignable Day of Birthday role now requires `Manage Roles` (for setup), role hierarchy, and a role without elevated permissions; rapid birthday remove/set changes are rate-limited to prevent role-ping spam.
- Multi-message reaction-role panels now split at 20 roles per message to match Discord's per-message reaction limit, and renamed custom emojis keep working on existing panels.

### Reliability

- Hyphenated Kick channel names are now preserved across stream lookups, Twitch EventSub recovers cleanly from session reconnects and missed keepalives, bulk-deleted managed panels are repaired or cleaned up automatically, and failed Modmail close/reopen updates restore prior channel permissions safely.

# v3.14.1 - 2026-12-17

### Announcements

- If Discord expires the `/announce` interaction after a patch-note broadcast completes, the private summary can be lost while the broadcast stays delivered.

### Link Fixing

- With Instagram-to-KKInstagram link fixing enabled, Hachi reposts eligible messages with their accompanying text and credits the sender without pinging them. Hachi needs permission to delete the original and leaves messages with attachments intact.

# v3.14.0 - 2026-12-15

### Reliability

- Twitch and Kick polling now records durable health information and detects stalled polls. A stalled poll logs its active stage and exits so PM2 can restart a managed Hachi; a stuck stream-identity update no longer holds both provider polls indefinitely.

# v3.13.1 - 2026-12-04

### Security

- Updated runtime and development dependencies to remove all current moderate-or-higher npm audit advisories. No setup changes are required.

# v3.13.0 - 2026-11-09

### Reliability

- If a database transaction cannot commit or roll back, Hachi closes its connection instead of leaving the database locked until restart.
- PM2 stops and `/restart` now allow active bot work a brief period to finish before the database closes.

### Birthdays

- When Hachi observes a member leave, their birthday is removed from that server's posts and board while the record is kept for seven days. Rejoining within that period restores it. Hachi retries unavailable membership checks and board updates; an existing board stays visible until its replacement is posted.
- Hourly retries for pending birthday boards and departed-member cleanup now run seven minutes past the hour.

### Server Setup

- Administrative commands require Manage Server when used, including after Discord command-permission overrides. Twitch VIP mapping and manual sync also require Manage Roles. A Twitch broadcaster connection checks Manage Server again when device approval finishes.
- A failed startup initialization stops Hachi instead of repeatedly restarting with the supplied PM2 configuration. Failed Twitch and Kick app-token requests get up to five follow-up attempts per provider in a rolling hour, even across restarts. A rejected app token triggers a bounded refresh.

### Stream Notifications

- Live alerts ping only the configured notification role. If a stream lacks category or viewer data, the alert shows `No Category` and `0` viewers. Unchanged alerts are no longer edited on every poll; changed titles, categories, and viewer counts still update.
- Slow replay lookups no longer hold up checks for new live alerts.

### Modmail

- Longer ticket transcripts include the full available message history and can download as numbered text files. Reopened stored tickets include later messages when closed again. Transcripts include attachment links and visible embed and sticker details; Hachi gives a clear error when a ticket exceeds the export limits.
- Hachi reports failed close and reopen attempts and tries to restore the ticket's prior state and access.
- Expired ticket cleanup now runs 17 minutes past the hour.

### Twitch Verification

- A failed panel deletion keeps its saved panel available for retry, and temporary Discord fetch failures no longer create a duplicate panel.

# v3.12.3 - 2026-10-28

### Stream Notifications

- New streamer entries fill safe gaps in row IDs without renumbering saved entries. Adding an existing streamer with a new Discord URL updates that link.
- Twitch live alerts can post when channel search is unavailable if user and stream lookups succeed. Kick live alerts can post without profile details when the channel lookup verifies the live stream.

### Server Setup

- Administrative controls for Modmail, raid protection, rules, security, streams, birthdays, reaction roles, and `/setup` now recheck current permissions before applying configuration changes.
- Invalid schedule expressions now identify the affected setting during startup.

### Reaction Roles

- New reaction-role panels become active only after every reaction is added. When an edited panel's old messages cannot be removed, Hachi keeps the replacement and warns when manual cleanup may be needed.
- When converting a message to reaction roles, an explicit role mention now matches only that role.

### Help

- `/help` now shows commands only when the member has all permissions they require and lists Twitch actions under their applicable permissions. Public help will not post if its creator no longer has a qualifying moderation permission when pressing **Post Help**.

### Modmail

- Members cannot open a second Modmail ticket while one is already open in that server. Retrying after ten minutes can recover an interrupted ticket setup; failed ticket-channel deletions are retried.

### Patch Notes

- Interrupted patch-note deliveries resume from saved progress when Discord confirms the last message. Uncertain sends wait for review instead of risking a duplicate.

### Raid Protection

- Incident reports keep separate attachment records when different uploads have the same filename and size.

### Logs

- Log archives dated 30 or more days ago are now removed during cleanup.

### Timestamps

- Titles in `/timestamp` cannot ping members or roles.

# v3.12.2 - 2026-10-24

### Stream Notifications

- Twitch and Kick announcements now show that a stream has ended when Hachi detects it offline. The embed says `Fetching VoD...` while Hachi retries, including after a new stream starts. It shows `Watch VoD` when it finds a replay, or `No VoD available` after six hours and a successful check finds none.

# v3.12.1 - 2026-10-21

### Stream Notifications

- Scheduled stream checks no longer overlap with the previous check for the same platform, reducing database lock errors when many accounts are monitored.
- Twitch stream checks now request channels in batches, reducing API requests and logging a failed batch once.

# v3.12.0 - 2026-10-20

### Stream Notifications

- After Hachi records an account's Kick or Twitch ID, it follows that account's new name on that platform and logs when it detects a rename, including the account details. `/stream list` shows each enabled platform's latest resolved name under the same saved entry.
- Hachi now polls only entries with Kick notifications enabled. Stale Kick slugs no longer cause repeated 404 errors during channel or replay lookups.

# v3.11.0 - 2026-10-11

### Server requirements

- Hachi now requires Node.js 22.13.0 or newer.

# v3.10.1 - 2026-09-29

### Birthdays

- Servers using “Upcoming birthdays only” now receive a fresh Birthday Board each day from two weeks before a birthday through the day after it.

# v3.10.0 - 2026-09-22

### Birthdays

- A birthday card is now shared across Hachi servers where the member has saved
  their birthday, so communities can contribute to one card. The earliest
  scheduled server notifies the member; later servers show the birthday mention
  and card without sending another member notification. If delivery fails,
  Hachi tries the next eligible server. Birthday Boards show
  `Sign Upcoming Card` only while an upcoming card is available.
- Only the server that currently owns a global card can replace or remove it.
  Ownership transfers to the next eligible server if Hachi leaves the owning
  server or that server no longer participates in the member's birthday.

# v3.9.0 - 2026-09-11

### Birthdays

- Birthday setup now uses `Upcoming Birthday Reminder Channel`, `Upcoming
  Birthday Reminder Role`, `Day of Birthday Ping Channel`, and `Day of Birthday
  Role` labels.
- Every unannounced birthday within two weeks receives one upcoming reminder.
  The reminder is posted even without a configured reminder role; that role
  only controls its optional mention. A `Create a Card` button opens the
  RecoCards birthday-card creator directly.
- Birthdays added one or two days beforehand receive the upcoming reminder
  immediately. A birthday added on the day itself after the configured posting
  hour receives the birthday announcement immediately.

# v3.8.0 - 2026-08-29

### Birthdays

- Upcoming Birthday Board entries show `(has card)` or `(no card set)` beside
  each member. Today's birthday entries do not show a card status.
- When a Day of Birthday Role is configured, the Birthday Board shows a
  `Toggle Birthday Pings` button. Clicking it adds the role; clicking it again
  removes the role.
- Birthday setup now includes a `Birthday Board Posting` setting. `Daily`
  continues posting a new board each day. `Upcoming birthdays only` shows one
  board when a birthday is within two weeks, updates that message instead of
  reposting it, and removes it when no birthdays are within the two-week window.

# v3.7.0 - 2026-08-16

### Twitch Role Linking

- Twitch role linking now manages VIP status only. Hachi no longer requests
  Moderator access or subscribes to Moderator updates. Previously linked
  accounts remain linked.
- Hachi removes Discord Moderator roles that it previously managed before
  clearing the old mapping. If Discord's role hierarchy prevents cleanup, Hachi
  keeps the mapping so an administrator can fix permissions and retry
  `/twitch sync`.
- `/twitch panel` now creates a canonical managed verification panel. Hachi
  refreshes its wording on startup, recreates it when its message is deleted,
  and supports moving, refreshing, or removing it with the `channel` and
  `action` options. `/twitch status` reports its health, and managers receive
  private guidance when Hachi loses channel access.

### Patch Notes

- `/announce patch-notes` now identifies every server by name and ID when
  delivery fails or is skipped across private follow-up messages. Successful
  deliveries are condensed into the total so long summaries remain within
  Discord's limits.
- When patch notes cannot reach the configured Hachi Updates channel, Hachi now
  privately reminds members with **Manage Server** permission during later
  command use. Reminders identify unavailable channels or missing permissions
  under a **Hachi updates need attention:** heading and are limited to three per
  server each day, at least 15 minutes apart.

# v3.6.0 - 2026-08-11 - Special Delivery!

### Modmail

- Server managers can run `/modmail setup` to create a ready-to-use `#modmail`
  entrance and a private category for support tickets.
- Members open tickets with the **📩 Create Ticket** button. Hachi numbers each
  private channel in order, beginning with `ticket-0001`.
- Servers can choose several roles to notify and additional roles that may read
  and answer tickets. Roles selected for notifications receive access
  automatically.
- Only the Modmail panel belongs in `#modmail`: members cannot chat, react, or
  start threads there, and Hachi clears away other messages.
- Ticket openers cannot close their own requests. A staff member must confirm
  closure, after which the opener loses access unless they also belong to the
  configured support team.
- Closed tickets can be reopened, deleted, downloaded as a transcript, or stored
  for later reference. Ordinary closed channels are removed after 15 days;
  storing one keeps it available and counts toward the server's chosen limit.

### Link Fixing

- Fixed-link replies now contain only the full replacement URLs, without labels
  or masked Markdown destinations.

# v3.5.0 - 2026-08-03

### Security

- Updated vulnerable networking and pattern-expansion dependencies.

### Link Management

- Administrators can manage automatic replacements with `/links fix add`,
  `/links fix remove`, `/links fix enable`, `/links fix disable`, and
  `/links fix status`.
- Instagram and TikTok replacements are suggested when no mappings exist, but
  servers can configure other source and replacement domains.
- Facebook is no longer built in because Facebook share links may reveal the
  sharer's profile identity. Hachi warns administrators who add one manually.
- Administrators can block domains with `/links block`. Hachi creates its own
  Discord AutoMod rule, prevents matching messages from appearing, and privately
  tells the sender that the link is not allowed.
- Blocking Facebook, Instagram, or TikTok also blocks its known embed-provider
  counterpart. Removing either member of the pair removes the whole pair.
- Custom source and replacement domains configured with `/links fix add` are
  also treated as affiliates by link blocking.
- Link blocking recognizes actual URL and domain tokens without matching ordinary
  words, partial hostnames, email addresses, or similarly named domains.
- Link-fixing mappings reject IP addresses and require plain domain names.

### Commands

- Removed the `Fix Social Links` and `Shorten Amazon Links` message context menus. Automatic link fixing is configured with `/links fix`.
- Hachi's only message context menus are now `Convert to Reaction Roles` and `Edit Reaction Roles`.

# v3.4.2 - 2026-07-24

### Smart Links

- Social-link fixing now focuses on Instagram, TikTok, and Facebook.
- Common Facebook posts, videos, reels, shares, photos, watch links,
  permalinks, and group posts now receive cleaned, embed-friendly links.
- Platforms that did not improve Discord previews are no longer rewritten.

# v3.4.1 - 2026-07-24

### Smart Links

- Removed the `Shorten Amazon Links` message context menu.
- Social-link replies now use platform-only labels such as `Instagram link`.

### Birthdays

- Birthday Board now only shows the `Set / Update Birthday` and `Sign Upcoming
  Card` buttons.
- Birthday Board entries now show only the date and member, without card-status
  labels.
- `/birthday card list` has been removed. Staff can still manage card links with
  `/birthday card set` and `/birthday card remove`.

### Patch Notes

- `/announce patch-notes` no longer adds `Part X/Y` labels when a release note
  is split across multiple Discord messages.

### Reliability

- Stream-provider outages now produce concise log entries instead of filling
  Hachi's logs with entire proxy error pages.

# v3.4.0 - 2026-07-24

### Smart Links

- A new profile-installable `Shorten Amazon Links` message context menu turns
  recognized product URLs into short, tracking-free regional Amazon links.
- Server administrators can enable automatic social-link fixing from `/setup`.
- Hachi replies without pinging and combines up to five cleaned, embed-friendly
  links from a message into one masked-link reply.
- The profile-installable `Fix Social Links` message context menu provides the
  same cleanup on demand, even when automatic fixing is disabled.

### Birthdays

- Birthday setup now supports separate channels for the birthday board,
  week-before pings, and pings on birthdays.
- Birthday boards can show today's birthdays and upcoming birthdays in the next
  two weeks.
- Members can set, view, or remove their birthday from the birthday board
  buttons.
- Staff can save RecoCards board links with `/birthday card set`, remove them
  with `/birthday card remove`, and review upcoming cards with `/birthday card
  list`.
- Week-before birthday reminders include a `Create a card` button for quickly
  opening RecoCards. Staff still attach the finished card link with `/birthday
  card set`.
- Week-before birthday reminders ping only the configured reminder role, not the
  birthday members being listed.
- Birthday cards only need the RecoCards board link. Hachi automatically derives
  the delivery link for birthday announcements.
- When staff add or remove a birthday card, Hachi refreshes the birthday board
  right away when a board channel is configured.
- Upcoming card links are available through an ephemeral selector so a birthday
  person's own card stays hidden until their birthday.

### Reliability

- Dependency security updates cleared the current `npm audit --audit-level=moderate`
  report.
- `/announce patch-notes` now catches up on every unsent release newer than the
  server's last sent patch-note version, sending older missed releases before
  the newest one.
- Twitch EventSub reconnect warnings now include a safe reason when Hachi rejects
  an unexpected reconnect URL.
- `/raid sync` now summarizes long channel error lists instead of failing with a
  generic Discord embed error.

# v3.3.3 - 2026-07-16

### Reliability

- Twitch role EventSub reconnects now validate Twitch WebSocket URLs before
  opening a replacement connection.
- `/raid audit` now avoids noisy explicit-allow warnings for Hachi's own role
  and normal voice Connect access.
- `/raid audit` and `/raid sync` now better explain when full quarantine sync
  needs either Administrator or category/channel Manage Permissions exceptions.
- `/announce patch-notes` stays focused on Hachi's server-facing patch notes,
  without adding HachiGen manager release notes to Discord update posts.
- Patch-note announcement posts now use one `## Hachi v...` heading instead of
  repeating a separate Hachi section heading.

# v3.3.2 - 2026-07-14

### Reliability

- Encrypted database writes now handle bot state updates correctly, including
  Kick live-notification status changes.
- Kick notifications now keep retrying for a replay link after a stream ends
  instead of giving up after one blocked or delayed VoD lookup.

### Security and Privacy

- Twitch verification now includes a privacy note clarifying that Hachi never
  sees Twitch passwords or stores OAuth tokens from member verification.

# v3.3.1 - 2026-07-12

### Setup

- Hachi Updates is now the first button in `/setup`, making patch-note channel
  setup easier to find.
- Fixed Hachi Updates channel selection so saving an announcement channel no
  longer fails with a database binding error.

### Reliability

- Kick stream notifications now stop retrying the VoD lookup when Kick blocks
  the replay endpoint after a stream ends.
- If a Kick notification already has a valid VoD link, Hachi now clears the
  stale live state without making another blocked lookup.

# v3.3.0 - 2026-07-12

### Security and Setup

- Hachi now expects its database to be encrypted at rest. HachiGen can generate
  the database key, verify encrypted database access, convert an existing plain
  database, rotate the key, and export a key backup.
- Hachi now expects `.env` values to be stored encrypted. HachiGen saves Discord,
  Twitch, and Kick configuration values as encrypted entries and only decrypts
  them at runtime.
- Secret copy buttons are available in HachiGen for cases where a value needs to
  be reused outside the bot. Copied secrets are temporary and are never printed
  in logs.

### Configuration

- Config files now support multiple bot owner IDs and multiple guild IDs
  through `botOwners` and `guildIds` arrays.
- Older `botOwner` and `guildId` config files still work, but new saves from
  HachiGen write the plural array format.
- Guild command deployment now deploys to every configured guild ID.

### Hachi Updates

- Servers can now choose a Hachi Updates channel from `/setup`.
- Hachi patch notes are manual and user-facing. They come from this file instead
  of the full developer changelog.
- Bot owners can manually send the latest patch notes to opted-in servers with
  `/announce patch-notes`.

### Reliability

- Hachi now remembers when it leaves a server and keeps that server's data for a
  short cleanup window instead of deleting it immediately.
- Startup reconciliation repairs missing server rows and clears the left-server
  marker when Hachi rejoins before cleanup.
