# Changelog

Notable changes to Hachi are documented here.

## v3.16.5 - 2027-01-02

### Changed

- Updated the project version to `3.16.5`.
- Added an ephemeral confirmation step (`promptCreateTicket`, `buildCreateConfirmation`, `modmail:create-confirm`, `modmail:create-cancel`) to the Modmail **Create Ticket** button in `utils/modmail.js` and `commands/globalCommands/admin/modmail.js`, tailoring the warning text to whether ping roles are configured and short-circuiting immediately when the member already has an open ticket.
- Updated `offlineEmbed()`, `findPreviewAttachment()`, and `isSharedKickChannelThumbnailUrl()` in `modules/streamUtils.js` plus `modules/getKick.js` and `modules/getTwitch.js` so ended Twitch and Kick stream alerts preserve their last live preview image when no VoD (or only a temporary `404_processing` thumbnail) is available, and ended Kick alerts retain their message-owned `attachment://kick-preview-...` attachment instead of replacing it with Kick's shared static channel thumbnail URL.

## v3.16.4 - 2026-12-30

### Changed

- Updated the project version to `3.16.4`.
- Updated `syncMessage()`, `fetchPreviewImage()`, and `comparableImageUrl()` in `modules/streamUtils.js` so newly posted Twitch and Kick stream alerts refresh their preview image early once the platform generates a fresh frame (probing Kick by SHA-256 digest for up to 3 minutes until the image changes and refreshing Twitch once after 90 seconds of stream uptime), then refresh live preview images every 5 minutes even when viewer counts, title, and category are unchanged.
- Updated `modules/getKick.js` to fetch live Kick preview JPEGs lazily (shared across guilds per poll) and upload them as `attachment://kick-preview-<timestamp>.jpg` on initial posts, startup warmup updates, and 5-minute refreshes when the channel permits `AttachFiles` (skipping redundant fallback or unchanged-frame edits, clearing old attachments on refresh/end, and falling back to the raw URL otherwise).
- Updated `ws` to `8.23.4` (`package-lock.json`) and `vendor/tar-compat` (`tar-secure`) to `tar@8.2.3` to resolve `GHSA-8862-65x6-997w`, `GHSA-25qv-j4h4-x525`, and `GHSA-q375-c72j-q2hj`.

## v3.16.3 - 2026-12-30

### Changed

- Updated the project version to `3.16.3`.
- Enabled automatic lossless safe database migrations during startup (`database/dbInit.js`, `database/dbAudit.js`) with a `PRAGMA wal_checkpoint(TRUNCATE)` flush before creating pre-migration backups, while continuing to block destructive (`force-required`) or error-state migrations for manual review.

### Fixed

- Removed `?cacheBypass=` from Kick live stream thumbnail URLs in `modules/getKick.js` because Kick's `web.kick.com/api/v1/channels/<id>/thumbnail.jpeg` endpoint rejects unknown query parameters with HTTP 400 (`Invalid request parameters`).

## v3.16.2 - 2026-12-30

### Changed

- Updated the project version to `3.16.2`.
- Updated the `minimatch` override to `11.0.31` to resolve advisory `GHSA-p9q2-3w37-w9wr`.

### Fixed

- Added `ensureChannelPlatformUsernameColumns()` to `database/dbInit.js` so existing databases automatically add the nullable `twitchUsername` and `kickUsername` columns on `channels` at startup instead of failing Twitch/Kick stream polls with `no such column: twitchUsername`.
- Renamed `PendingSessionStore`'s internal `Map` field from `entries` to `records` and exposed Map-compatible `entries()` and `keys()` methods in `utils/pendingSessions.js`, fixing `TypeError: pendingPanels.entries is not a function` when handling reaction-role add/remove events.

## v3.16.1 - 2026-12-29

### Added

- Added `Create a Card` (RecoCards link) and `Set Upcoming Card` (Manage Server dropdown + modal flow) buttons to the Birthday Board whenever upcoming birthdays do not yet have a card attached, and renamed `Set / Update Birthday` to `Set / Update Your Birthday`.
- Added `events/guildMemberUpdate.js` and `events/userUpdate.js` plus in-place Birthday Board refresh helpers (`refreshBirthdayBoardForDisplayNameChange`, `refreshBirthdayBoardsForUserDisplayNameChange`) so nickname and global username/display-name changes automatically update active Birthday Boards.

### Changed

- Updated the project version to `3.16.1`.
- Moved `Create a Card` off `Upcoming birthday:` reminder posts onto the Birthday Board so all birthday-card actions live in one place.

### Fixed

- Replaced raw non-pinging `<@userId>` mentions with escaped server display names on the Birthday Board, `Upcoming birthday:` reminders, `/birthday list`, and un-pinged multi-server birthday announcements so Discord mobile no longer renders raw numeric user IDs or `@unknown-user`.

## v3.16.0 - 2026-12-27

### Added

- Added the `Edit Rules` message context menu (`commands/globalCommands/context/editRules.js`) and in-place modal editing in `commands/globalCommands/admin/rules.js` so server managers can edit existing rules embeds without reposting or disturbing verification reactions.
- Wired Modmail (`openSetupPanel`) into the `/setup` hub (`commands/globalCommands/setup/setup.js`), updated `/modmail stored` (`commands/globalCommands/admin/modmail.js`, `utils/modmail.js`) to retrieve stored transcripts by ticket number or interactive select menu, and added autocomplete across `/modmail stored` / `delete-stored` (up to 250 tickets), `/raid incident` / `report` / `evidence`, `/links fix remove` / `block remove` / `whitelist url`, `/security whitelist app`, and `/stream add` / `remove`.
- Added optional `twitch` and `kick` username options (backed by nullable `twitchUsername` and `kickUsername` columns in `database/models/channels.js` and `database/dbAudit.js`) to `/stream add`, re-binding provider identities cleanly when an edited entry changes platform usernames.
- Added `ButtonStyle.Link` buttons (`Watch Twitch` / `Watch Kick`, `Watch Twitch VoD` / `Watch Kick VoD`, and conditional `Join Discord`) to stream announcements and moved `Started` / `Ended` times into non-inline embed fields using localized `<t:UNIX:t>` Discord timestamps with a date-only (`M/D/YYYY`) footer.
- Added a shared 90-second disconnect grace period across Twitch and Kick polling (`modules/streamUtils.js`, `modules/getTwitch.js`, `modules/getKick.js`) so brief drops reconnect onto the existing live alert without double-pinging while preserving the original start time.

### Changed

- Updated the project version to `3.16.0`.
- Made `/birthday view` (`user`) and `/birthday list` (`month`) options optional in `commands/globalCommands/utility/birthday.js`, defaulting to the calling user and the server's current month respectively.
- Migrated pending session state in `commands/globalCommands/utility/timestamp.js` and `commands/globalCommands/admin/rules.js` to bounded `createPendingSessionStore()` stores.

### Fixed

- Fixed `/timestamp` future-year confirmation in `commands/globalCommands/utility/timestamp.js` so confirming posts the timestamp publicly via follow-up instead of leaving it inside the private confirmation reply.
- Switched Kick VoD lookups in `modules/kickVods.js` from `/api/v1/channels/<slug>` (where Kick emptied `previous_livestreams`) to `/api/v2/channels/<slug>/videos`, skipping active live entries on fallback lookups and private/deleted videos.
- Throttled viewer-count-only live stream embed edits to every 5 minutes (while still applying title, category, thumbnail, button, and offline updates immediately) and excluded departed servers (`leftAt: null`) from `loadState()` in `modules/streamUtils.js`.
- Delegated autocomplete interactions in `events/eventsInteractionCreate.js` to command-owned `autocomplete(interaction)` handlers before falling back to `utils/autocompletes.js`.

## v3.15.2 - 2026-12-26

### Changed

- Updated the project version to `3.15.2`.

### Fixed

- Applied private `permissionOverwrites` (denying `@everyone` `ViewChannel`, `SendMessages`, and `ReadMessageHistory` while allowing Hachi and configured staff roles) directly to the Modmail Tickets category during `/modmail setup` and repaired tracked open/closed ticket channel privacy.
- Filtered `@everyone` out of Modmail `pingRoleIds` and `allowedRoleIds` in `/modmail setup` and `utils/modmail.js` so `@everyone` can never override the ticket channel deny or prevent closing a ticket from revoking the opener's access.
- Used explicit `OverwriteType.Role`/`OverwriteType.Member` on Modmail overwrites, enforced `@everyone` privacy on ticket close/reopen, and denied `ReadMessageHistory` and `AttachFiles` alongside `ViewChannel` and `SendMessages` when closing a ticket.

## v3.15.1 - 2026-12-22

### Added

- Added an optional `version` option (with autocomplete) to `/announce patch-notes` so bot owners can broadcast a specific release from `docs/patch-notes.md` while preserving newer high-water marks when re-announcing older versions.

### Changed

- Updated the project version to `3.15.1`.
- Allowed internal-only releases in `scripts/validateReleaseMetadata.js` without requiring dummy entries in `docs/patch-notes.md` (while still blocking leftover `# Unreleased` sections or newer patch-note headings).
- Split `utils/raidProtection.js` into focused domain modules under `utils/raid/` (`config.js`, `audit.js`, `evidence.js`, `incidents.js`, `drill.js`) behind the existing `utils/raidProtection.js` facade.
- Split `utils/birthdays.js` into focused domain modules under `utils/birthdays/` (`parsing.js`, `cards.js`, `boards.js`, `lifecycle.js`) behind the existing `utils/birthdays.js` facade.
- Split `scripts/smokeTest.js` into domain test suites under `scripts/smoke/` (`harness.js`, `commandsAndProjectTests.js`, `databaseAndRuntimeTests.js`, `pureHelperTests.js`, `streamingTests.js`, `lifecycleAndModmailTests.js`) with a thin runner in `scripts/smokeTest.js`.

## v3.15.0 - 2026-12-22

### Added

- Added `/links whitelist` (`url`, `channel`, `user`, `role`, `list`) backed by `linkFixWhitelists` so server managers can exempt specific URLs/paths, channels, users, or roles from automatic link fixing.
- Added Server-Owner-only **Admin Policy** controls in `/raid setup` (`breakGlassRoleId`, `breakGlassUserIds`, and `staffSpamAction`, defaulting to `alert_only`) for safe containment of compromised Administrator accounts, aborting lower-role stripping when an unremovable Administrator role remains and surfacing containment failures in raid alert embeds.
- Added `events/messageBulkDelete.js`, scheduled housekeeping in `utils/crons.js` (expired server cleanup, raid evidence retention, EventSub dedup pruning), and a bounded TTL `utils/pendingSessions.js` store.
- Added focused security and reliability regression tests in `scripts/securityReliabilityTests.js`.

### Changed

- Updated the project version to `3.15.0`.
- Removed the redundant `sqlite3` dependency and routed both encrypted and plaintext Sequelize runtimes plus smoke tests through `better-sqlite3-multiple-ciphers` and `database/sqlcipherSqlite3.js`.

### Security

- Enforced `Manage Roles`, hierarchy, and non-elevated permission checks when configuring or assigning raid quarantine roles and self-assignable birthday ping roles.
- Enforced 12-byte IV and 16-byte AES-256-GCM auth-tag lengths in `config/secretEncryption.js`, fixed atomic/exclusive key-file creation without chmodding arbitrary parent directories, fixed `redactSecretText` for spaced JSON and `Authorization` headers, and wired secret redaction into `utils/writeLog.js` and command deployment scripts.
- Strengthened database backup key fingerprints in `database/dbEncryption.js` to `scrypt` (preserving legacy `sha256` verification), switched SQLCipher key binding to native `db.key(Buffer)`/`db.rekey(Buffer)`, and made database replacement atomic.
- Capped concurrent `/twitch verify` device-code polling per user with cooldown/abort support, bounded raid attachment archiving (timeout, streaming size cap, incident/global disk budgets, and 30-day retention), rate-limited immediate birthday announcement triggers, and URL-encoded Twitch/Kick API parameters.

### Fixed

- Enabled SQLite WAL mode, cached the runtime database key, lowered synchronous `SqlcipherDatabase` busy timeout to avoid 5-second event-loop self-deadlocks, bound `undefined` as `null`, and unified `database/dbToolConnection.js` onto `better-sqlite3-multiple-ciphers`.
- Fixed `database/dbAudit.js` `--force` unique-index deduplication, eliminated duplicate index creation on safe migrations, preserved `UNIQUE` constraints on `channels.twitchMessageId`/`kickMessageId`, checked `PRAGMA foreign_key_check` before commit, failed loudly on startup SQLite corruption, and added missing lookup/foreign-key indexes.
- Serialized per-guild Twitch broadcaster token refreshes with `config.reload()`, fixed EventSub `session_reconnect` socket replacement and `session_keepalive` timeout handling, prevented unhandled watchdog rejections in `streamPollSupervisor.js` and `streamNameMonitor.js`, allowed hyphenated Kick slugs in `loadState()`, added bounded HTTP `429` retry handling, and capped persistent `PendingStreamVods` retry loops at 24 hours.
- Registered Discord `Events.Error`/`ShardError` listeners, enabled `Partials.GuildMember`, added Windows PM2 `shutdown_with_message` IPC handling, routed `UserSelectMenu` interactions and expired autocomplete responses cleanly, fixed `/raid drill` dry-run blue embed, fixed raid cooldown evasion during active incidents, fixed Modmail overwrite rollback snapshots and uncached opener handling, capped reaction-role panels at Discord's 20-reaction limit with custom-emoji ID fallback, skipped bare Instagram profile URLs and spoilered links during link fixing, and avoided SQLite queries on messages without URLs.

## v3.14.1 - 2026-12-17

### Fixed

- Avoided cascading interaction-response errors and separated `/announce` summary delivery from broadcast results.
- Repost eligible Instagram shares with cleaned KKInstagram URLs and silent author attribution, then delete the original message.
- Updated transitive `semver` to `7.8.6` to address a denial-of-service advisory.

## v3.14.0 - 2026-12-15

### Added

- Added durable Twitch and Kick poll heartbeats with stage, duration, stream-count, notification-count, and error data in the `streamPollHealth` table.
- Added a provider-poll watchdog that logs the stalled stage and restarts Hachi through PM2 when a poll exceeds its bounded deadline.

### Fixed

- Bounded serialized stream-identity updates so one stuck database operation cannot prevent both Twitch and Kick polls from continuing.

### Changed

- Updated the project version to `3.14.0`.
- Updated runtime and development dependencies and compatible overrides, including the SQLite cipher package and tar compatibility adapter.

## v3.13.1 - 2026-12-04

### Changed

- Updated compatible runtime and development dependencies, including `tar` 8.1.2 and a `minimatch` 11.0.10 override, and added a compatibility adapter so native builds retain the streaming API while the audit stays clean.
- Corrected package metadata to describe Hachi's current feature set, removed the obsolete Reddit keyword, and aligned the legal index and smoke-test file list with the Terms page filename.

## v3.13.0 - 2026-11-09

### Changed

- Retained departed members' server-scoped birthdays for seven days, restored timely rejoins, and reconciled stored memberships in 100-ID Discord batches before purging orphaned global cards; membership and card changes now commit together, with durable board-refresh retries.
- Retried failed Twitch and Kick app-token requests independently with a durable six-attempt rolling-hour limit, refreshed rejected app tokens without a poll storm, and deferred stream polling until each provider has a token.
- Skipped unchanged stream-alert edits and identity writes, and processed replay retries in bounded background batches so slow archives do not hold live polls open.
- Updated the transitive `minimatch` development dependency to a patched release to address its glob-pattern denial-of-service advisory.
- Moved birthday departure and board-retry maintenance to minute 7 and expired Modmail cleanup to minute 17, while keeping configured feature checks on their original schedules; retried SQLite busy statements with a bounded query-level policy.
- Suppressed repeated replay lookup failures for the same stream or channel and logged provider recovery after an outage.

### Fixed

- Stopped PM2 restart loops after fatal initialization failures and moved optional Discord reconciliation behind core startup.
- Required Manage Server at runtime for administrative commands, rechecked permission after delayed Twitch broadcaster authorization, and retained Manage Roles for Twitch role mapping and sync.
- Restricted stream alert pings to the configured role and displayed `No Category` and `0` for missing provider metadata.
- Paged, bounded, compressed, and split Modmail transcripts without silently omitting messages; refreshed stored transcripts after reopening and guarded close/reopen transitions with permission and control-panel compensation.
- Deleted dependent server, stream, and birthday-card data before their parent IDs; staged raid evidence for recoverable cleanup, retained uncertain Discord message IDs, and removed unsaved replacements when persistence failed.
- Retried failed birthday-board updates and retired old board messages after saving their replacements.
- Kept rules verification records recoverable if a replacement could not be saved.
- Expanded smoke coverage for birthday reconciliation, Modmail transition failures, server evidence recovery, stream update suppression, replay limits, and durable OAuth budgets.
- Closed SQLite transaction connections after failed commits or rollbacks instead of leaving their write locks active until the bot exits.
- Drained active cron, Discord event, replay, OAuth retry, and startup reconciliation work within PM2's stop window before closing SQLite; routed `/restart` through the same shutdown path.
- Preserved error details in warning logs, routed named cron failures through structured logging, and clarified OAuth recovery, birthday posting and board retries, Modmail transcript, and server cleanup diagnostics.

## v3.12.3 - 2026-10-28

### Added

- Reused safe gaps for new streamer row IDs while preserving existing IDs and reserving orphaned provider references.
- Persisted patch-note delivery checkpoints, reconciled confirmed sends before retry, and held unverifiable sends for review.

### Changed

- Validated release metadata and ran checks before creating release tags; isolated smoke checks from local runtime data and validated cron expressions at startup.
- Sent Twitch and Kick client-credentials requests as form data and bounded provider HTTP calls.
- Reused batched Twitch user and stream data for live announcements instead of searching each resolved channel again on every poll.
- Batched Kick channel lookups by slug and live user-profile lookups by broadcaster ID, sharing results across servers and isolating invalid batches without retry storms.
- Cached Modmail entry-channel IDs for ordinary guild messages while rechecking the database before deleting entry-channel messages.
- Reused one parsed patch-note snapshot for each broadcast across servers.
- Clarified runtime comments and corrected the README's birthday reminder period to two weeks.

### Fixed

- Rechecked current permissions when administrative setup, confirmation, and modal controls are submitted, and corrected help permission filtering and Twitch listings.
- Recovered incomplete Modmail ticket creation, prevented duplicate open tickets, and retried unconfirmed channel deletion.
- Activated reaction-role panels only after all reactions were added, retained records for panels whose deletion failed, and preserved replacement panels when old-panel cleanup failed.
- Applied supplied Discord URLs when editing a stream entry, suppressed mentions in timestamp titles, and resolved explicit role mentions exactly.
- Preserved distinct raid attachment evidence, pruned expired raid state, and corrected log archive date parsing.
- Kept verified Kick live alerts when user-profile data was unavailable and logged rejected channel jobs in both stream pollers.

## v3.12.2 - 2026-10-24

### Fixed

- Updated Twitch and Kick announcements immediately on confirmed stream end, with per-message VoD retries across later streams, exact Kick start-time matching, a six-hour unavailable cutoff after a valid provider check, stable end timestamps, and retries after transient API or Discord errors.
- Updated the `undici` override to a patched 6.x release after the dependency audit reported denial-of-service advisories.

## v3.12.1 - 2026-10-21

### Fixed

- Serialized Kick and Twitch identity writes without per-channel SQLite transactions and prevented successive polls of the same provider from overlapping.
- Batched Twitch stream lookups to reduce simultaneous API requests and consolidated failed-batch logging.
- Skipped local database smoke checks while SQLite runtime sidecars are present and excluded those sidecars from Git.

## v3.12.0 - 2026-10-20

### Added

- Tracked Kick and Twitch accounts by provider ID, followed each platform's current name independently, logged each detected rename, and displayed both names under one saved entry in `/stream list`.

### Fixed

- Limited Kick polling to enabled channels, skipped replay lookups for unresolved slugs, and replaced repeated channel and VoD 404 errors with per-channel warnings.
- Excluded HachiGen's ignored runtime worker directory from repository linting.

## v3.11.0 - 2026-10-11

### Changed

- Updated the project version to `3.11.0`.
- Updated direct dependencies and compatible transitive packages, including security fixes for `brace-expansion` and `moment`.
- Raised the minimum Node.js version to `22.13.0` for updated package requirements and switched cron shutdown checks to its v4 activity property.

## v3.10.1 - 2026-09-29

### Changed

- Updated the project version to `3.10.1`.
- Updated upcoming-only birthday boards to post daily during the two-week birthday window and once the day after, while keeping card-triggered refreshes separate from scheduled posts.
- Updated the transitive `undici` dependency to `6.28.1` to address a WebSocket denial-of-service advisory.

## v3.10.0 - 2026-09-22

### Added

- Added global birthday cards per member/year with deterministic notification-server selection, fallback and late-card delivery, and automatic ownership transfer when Hachi departs the owning server.

### Changed

- Updated the project version to `3.10.0`.
- Updated birthday boards, signing selectors, and day-of announcements to reuse global cards while keeping birthday enrollment and announcement history server-specific; boards show the signing button only when an upcoming card exists.
- Removed duplicate birthday reminder assertions introduced when merging `main`, restoring CI syntax, lint, and smoke checks.

## v3.9.0 - 2026-09-11

### Added

- Added per-birthday reminder tracking so every unannounced birthday inside the two-week window receives one upcoming reminder, including immediate reminders for birthdays added one or two days beforehand.

### Changed

- Updated the project version to `3.9.0`.
- Updated birthday setup and related user-facing text to use `Day of Birthday` wording.
- Updated upcoming birthday reminders to use a two-week window, post with or without a configured reminder role, and link directly to the RecoCards birthday-card creator.
- Added immediate birthday announcements when members save today's birthday after the configured posting hour.
- Updated the transitive `@humanfs/node` development dependency to `0.16.8` to address its recursive-copy symlink traversal advisory.
- Added a release-preparation check that refuses to run on `main` and executes the required verification suite from a release branch.
- Updated the birthday reminder smoke test to validate the rendered card button instead of matching a URL substring in source text.

## v3.8.0 - 2026-08-29

### Added

- Added an opt-in Day of Birthday Role toggle to birthday boards when that role is configured.
- Added an optional `npm run pm2:start` convenience script for globally installed PM2 environments.
- Added a birthday setup toggle for daily boards or a single maintained board only while birthdays are upcoming.

### Changed

- Updated the project version to `3.8.0`.
- Added saved-card status labels to upcoming birthday board entries for easier scanning.
- Reworded Birthday Board role-toggle feedback to use natural birthday-ping language.

## v3.7.0 - 2026-08-16

### Added

- Updated the project version to `3.7.0`.
- Added canonical managed Twitch verification panels with create/move, refresh, removal, startup reconciliation, deletion repair, health status, and rate-limited manager warnings.
- Added persisted, rate-limited Hachi Updates delivery warnings for members with Manage Server permission.

### Changed

- Limited Twitch role linking to VIP status across OAuth scopes, EventSub, reconciliation, commands, status, help, and verification panels, with retryable cleanup for Discord Moderator roles previously managed by Hachi.
- Updated `/announce patch-notes` ephemeral summaries to condense successful deliveries while retaining every failed or skipped server by name and ID across Discord-safe follow-up messages.
- Replaced silent Hachi Updates delivery failures with headed, permission-gated ephemeral manager reminders, limited to three per server per 24-hour window with at least 15 minutes between reminders.
- Preserved deleted Hachi Updates channel selections so managers receive an actionable reminder instead of the server being silently unsubscribed.

## v3.6.0 - 2026-08-11 - Special Delivery!

### Added

- Updated the project version to `3.6.0`.
- Added `/modmail setup`, `/modmail status`, stored-ticket listing, and stored-transcript deletion.
- Added a Hachi-managed `#modmail` entry channel with a persistent ticket button, enforced no-chat/no-reaction permissions, automatic panel repair, and cleanup of every non-panel message.
- Added incrementing private `ticket-0001` channels with separately configured ping and access roles; ping roles automatically receive access.
- Added staff-only close confirmation, opener access removal, reopen/delete/transcript/store controls, and restart-safe deletion 15 days after closure.
- Added configurable stored-ticket quotas and durable plain-text ticket transcripts.

### Fixed

- Replaced partial URL assertions in social-link smoke coverage with exact output validation so security scanning can verify complete destinations.

### Changed

- Removed labels and masked Markdown destinations from automatic fixed-link replies so they contain only fully visible replacement URLs.

## v3.5.0 - 2026-08-03

### Added

- Updated the project version to `3.5.0`.
- Added `/links fix add/remove/enable/disable/status` for guild-configured embed-provider domain mappings, with Instagram and TikTok shown as first-time recommendations.
- Added `/links block add/remove/enable/disable/status`, backed by a Hachi-managed Discord AutoMod rule with private rejection messaging.
- Added guild-scoped link configuration, fix-rule, and block-rule database tables.
- Added affiliate-aware blocking for configured link-fixing mappings plus Facebook/Facecot, Instagram/KKInstagram, and TikTok/KKTikTok domains.
- Added smoke coverage for the allowed message context commands, IP-literal rejection, link-only domain matching, hostname spoofing, and affiliate expansion.

### Changed

- Updated vulnerable transitive dependencies by overriding `brace-expansion` to `5.0.9` and `undici` to `6.28.0`.
- Moved automatic link-fixing configuration out of `/setup` and into `/links`.
- Replaced hardcoded social providers with administrator-managed mappings that preserve paths while removing query strings and fragments.
- Removed Facebook from built-in link fixing and added a privacy warning when an administrator explicitly maps a Facebook domain.
- Restricted link mappings to domain names rather than IP addresses and tightened AutoMod patterns so ordinary words and phrases cannot trigger link blocking.

### Removed

- Removed the `Fix Social Links` message context command and its profile-install registration; automatic server link fixing remains available.
- Removed the lingering `Shorten Amazon Links` command implementation and Amazon-link helper so the only message context commands are `Convert to Reaction Roles` and `Edit Reaction Roles`.

## v3.4.2 - 2026-07-24

### Changed

- Updated the project version to `3.4.2`.
- Narrowed social-link fixing to Instagram, TikTok, and Facebook so Hachi only rewrites platforms with a useful Discord embed improvement.
- Added embed-friendly rewriting for supported Facebook posts, videos, reels, shares, photos, watch links, permalinks, and group posts while preserving required content identifiers.

## v3.4.1 - 2026-07-24

### Added

- Added smoke coverage to confirm split patch-note announcements do not add page labels.

### Changed

- Updated the project version to `3.4.1`.
- Updated ESLint to `10.8.0` and made `@eslint/js` explicit so the dependency tree no longer pulls the vulnerable `brace-expansion` range.
- Limited upstream stream-provider HTTP error bodies in logs so proxy error pages no longer flood PM2 output.
- Removed `Part X/Y` labels from split `/announce patch-notes` messages.
- Removed the extra `View Mine` and `Remove Mine` buttons from the birthday board.
- Removed birthday-board card-status labels from listed birthday entries.
- Renamed social-link reply labels to platform-only text such as `Instagram link`.

### Removed

- Removed `/birthday card list` from the birthday command group.
- Removed the `Shorten Amazon Links` message context command and Amazon-link helper.

### Fixed

- Preserved encryption decrypt failures as error causes and cleaned up the database audit CLI result initialization for ESLint 10 compatibility.

## v3.4.0 - 2026-07-24

### Added

- Added a profile-installable `Shorten Amazon Links` message context menu for canonical, tracking-free regional product links.
- Added opt-in automatic social-link fixing with non-pinging masked-link replies, canonical duplicate removal, and platform-aware tracking cleanup.
- Added a profile-installable `Fix Social Links` message context menu backed by the same shared provider registry.
- Added a birthday board panel with member buttons for setting, viewing, removing, and signing upcoming birthday cards.
- Added staff-managed `/birthday card set/remove/list` commands for storing RecoCards board links for each member's next birthday.
- Added birthday card signing-link and derived delivery-link storage plus birthday board refresh metadata to the database schema.
- Updated vulnerable transitive/runtime packages by raising `tar`, `js-yaml`, `@eslint/eslintrc`, and `brace-expansion` resolutions.
- Updated the project version to `3.4.0`.

### Changed

- Expanded `/birthday setup` with separate board and ping channel settings for the week before and day of a birthday while preserving the legacy birthday channel as a fallback.
- Updated birthday cron processing to refresh the birthday board daily and show birthdays in the next two weeks.
- Kept the `Create a card` shortcut button on week-before birthday reminders while requiring staff to attach finished card links with `/birthday card set`.
- Refreshed the birthday board immediately after staff add or remove a birthday card link.
- Added saved RecoCards delivery links directly to birthday announcements.
- Derived birthday-card delivery links automatically from saved RecoCards board links.
- Restricted week-before birthday reminders so they ping only the configured reminder role, not the birthday members being listed.
- Updated patch-note announcements to send every unsent release newer than the stored last-sent version, oldest-to-newest, before recording the newest sent ID.
- Added sanitized Twitch EventSub WebSocket URL rejection reasons so reconnect warnings explain the failed trust check without logging sensitive query strings.

### Fixed

- Fixed `/raid sync` result embeds so large channel error lists are summarized within Discord's embed field limits instead of failing with a generic aggregate validation error.

## v3.3.3 - 2026-07-16

### Added

- Added smoke coverage to confirm Hachi patch-note documents and Discord announcements stay Hachi-only.

### Changed

- Updated the project version to `3.3.3`.
- Moved HachiGen source, CI, smoke tests, and release automation into the separate HachiGen repository.

### Fixed

- Hardened Twitch role EventSub reconnect handling by validating WebSocket reconnect URLs against Twitch's expected EventSub endpoint before opening sockets.
- Fixed `/raid audit` explicit-allow warnings so Hachi's own overwrites and ordinary voice Connect access are not reported as quarantine risks.
- Fixed `/raid audit` and `/raid sync` readiness checks to distinguish basic overwrite edit access from Discord's stricter requirements for applying full quarantine channel denies, including explicit Administrator or category/channel Manage Permissions remediation guidance.
- Kept `/announce patch-notes` focused on Hachi release notes instead of including HachiGen manager updates in Discord posts.
- Simplified `/announce patch-notes` formatting to use a single `## Hachi v...` heading without a redundant nested Hachi section.

## v3.3.2 - 2026-07-14

### Changed

- Updated the project version to `3.3.2`.
- Updated HachiGen package metadata to version `1.0.1`.

### Fixed

- Fixed HachiGen encrypted database sanitation so rollback/finally cleanup can run after SQLCipher maintenance actions.
- Fixed encrypted SQLite runtime binding so Sequelize boolean/Date writes work with SQLCipher-backed databases.
- Fixed Kick offline notification retries so Hachi keeps looking for a VoD link after a blocked or delayed replay lookup instead of giving up after one miss.
- HachiGen sidebar navigation now remains responsive while manager actions are running.
- HachiGen state refreshes no longer flood the event log with routine Git metadata probes.
- HachiGen now writes persistent daily manager logs under the app data folder, including raw, structured, pretty structured, and crash logs with automatic archive cleanup.
- HachiGen's visible Logs panel now hides raw shell commands and Git plumbing while preserving the sanitized transcript in AppData logs.
- HachiGen shell stderr output is labeled as a notice instead of an error unless a real manager error is recorded.

### Added

- Added a focused HachiGen application menu with File, View, Window, and Help actions, including a Help check that compares the current Hachi version with the repo version.
- Added separate release tracks: Hachi releases use `hachi-vX.X.X`, while HachiGen releases use `hachigen-vX.X.X`.
- Added a HachiGen update panel for checking, opening, and installing `HachiGen.exe` from the latest HachiGen release separately from Hachi bot Git updates.
- Added a Twitch verification privacy note clarifying that Hachi never sees Twitch passwords or stores OAuth tokens from member verification.

## v3.3.1 - 2026-07-12

### Changed

- Moved `/setup` Hachi Updates to the first setup button and made it the primary setup entry point.
- Updated HachiGen package metadata to version `1.0.0`.
- Updated the project version to `3.3.1`.

### Fixed

- Fixed HachiGen renderer-side errors so they are written to the HachiGen event log while still showing popup feedback.
- Fixed `/setup` Hachi Updates channel selection by normalizing Discord guild/channel IDs before writing announcement settings to SQLite.
- Fixed Kick VoD polling so Kick security-policy blocks do not leave ended streams marked live and do not spam repeated errors.
- Hachi now clears stale Kick live state when an existing notification already contains a valid Kick VoD link.

## v3.3.0 - 2026-07-12

### Added

- Added mandatory encrypted database support through SQLCipher-compatible `better-sqlite3-multiple-ciphers`.
- Added HachiGen database protection controls for key generation, verification, conversion, key rotation, encrypted backups, backup metadata, and key backup export.
- Added encrypted `.env` secret storage with per-value encryption, automatic HachiGen conversion, runtime decryption, redacted reads, and short-lived copy-secret support.
- Added a manual Hachi patch-note announcement framework backed by user-facing `docs/patch-notes.md`.
- Added `/setup` Hachi Updates channel selection so servers can opt in to manually sent Hachi patch notes.
- Added owner-only `/announce patch-notes` for manually broadcasting the latest user-facing patch notes to opted-in servers.
- Added `botOwners` and `guildIds` array support in `config/config.json`, while retaining compatibility with old `botOwner` and `guildId` config files.
- Added multi-guild command deployment support for every configured guild ID.
- Added `leftAt` tracking for servers Hachi leaves so server data is retained briefly instead of being removed immediately.
- Added a seven-day cleanup window for left servers, including guild-scoped database rows and archived raid evidence under `data/evidence/<guildId>/`.
- Startup reconciliation now marks active server rows as left when Hachi is no longer in those guilds, covering missed leave events while offline.
- Added broad inline code comments and `docs/developer-guide.md` to make the project easier to inspect file-by-file.

### Changed

- Hachi now requires encrypted database and encrypted `.env` secret configuration before startup.
- HachiGen now saves Setup config with plural owner/guild arrays and reads older singular config files for compatibility.
- HachiGen update, remote, database, and runtime logs now use more readable normalized messages for routine actions.
- Updated the project version to `3.3.0`.

### Fixed

- Added startup server-row reconciliation so Hachi creates missing `servers` table rows for guilds it is already in, recovering from missed join events or local/production database swaps.
- Rejoining a server now clears its `leftAt` marker before the cleanup window can remove its data.
- Fixed database protection status wording so encrypted databases that open with the configured key are shown as encrypted, while unreadable files are treated as invalid format.
- Fixed database key path display normalization in HachiGen.

### Security

- Database files are encrypted at rest by default and plaintext databases are converted or rejected.
- Stored `.env` values are encrypted individually instead of being saved as plaintext.
- Decrypted secrets are kept out of HachiGen reads and logs, with controlled copy-to-clipboard behavior.

## v3.2.0 - 2026-07-08

### Added

- Added a Remote tab to HachiGen for connecting to a production Hachi server over SSH.
- Added saved remote connection settings for host, username, SSH key, port mode, remote path, and PM2 process name.
- Added SSH key selection through a file picker with private-key validation.
- Added a default SSH port option with custom-port support for forwarded or nonstandard SSH setups.
- Added Local Development / Remote Server runtime switching in HachiGen.
- Added remote support for HachiGen dashboard runtime controls, setup configuration, update checks, command deployment, database tools, PM2 status, and logs.
- Added remote database viewing, backup, audit, migration, sanitation, and status support.
- Added automatic HachiGen releases when `main` receives a `package.json` version bump.

### Changed

- Normalized remote paths so entries like `bots/Hachi` resolve as `~/bots/Hachi`.
- Updated HachiGen remote command logging so routine SSH/Git/database checks use readable status messages instead of full command transcripts.
- Updated automatic releases to create the current version tag when it is missing, even if the workflow was added after the version bump.
- Redacted SSH command details and key paths when remote shell commands are logged.
- Updated the project version to `3.2.0`.

### Notes

- Direct remote database restore from a local backup remains disabled to avoid accidental production data replacement.
- HachiGen remembers the selected runtime target until it is changed again.

## v3.1.0 - 2026-07-07

### Added

- Added `/setup` as a setup hub with buttons for Stream Notifications, Security Reporting, Raid Protection, and related setup flows.
- Moved stream notification setup to `/stream setup`.
- Added application command monitoring configuration under `/security setup`.
- Added raid protection configuration under `/raid setup`.
- Added `/help` with ephemeral replies, permission-aware command filtering, and `/help public:true` for moderator/admin public help posts through a category picker.
- Added optional public application command monitoring with embed reports sent to the configured reporting channel.
- Added command monitoring report details for triggering user, responding application, command name, command type when detectable, install context, source channel, interaction ID, and jump links.
- Added clearer console output, structured logs, and pretty-readable logs for command-monitoring investigations.
- Added command monitoring whitelists for trusted applications and channels:
  - `/security whitelist app action:Add application_id:<id> name:<optional>`
  - `/security whitelist app action:Remove application_id:<id>`
  - `/security whitelist channel action:Add channel:<channel>`
  - `/security whitelist channel action:Remove channel:<channel>`
  - `/security whitelist list`
- Added `/raid setup` for raid protection settings, including quarantine role, moderator alert role, alert channel, report channel, message/app spam thresholds, join spike thresholds, quarantine action, timeout action, spam deletion action, and timeout duration.
- Added `/raid drill` to simulate raid behavior without assigning roles, timing users out, deleting messages, pinging roles, or editing permissions.
- Added `/raid audit` to check raid readiness, quarantine reliability, role hierarchy, and suggested configuration improvements without forcing changes.
- Added `/raid sync` for intentionally applying quarantine permission denies across channels/categories.
- Added manual `/raid quarantine` and `/raid release`.
- Added raid incident review commands:
  - `/raid incidents`
  - `/raid incident`
  - `/raid report`
  - `/raid evidence`
- Added raid incident storage for affected users, actions taken, action failures, captured message evidence, attachment metadata, and archived files when available.
- Added raid reports posted to the configured report/mod channel.
- Added rolling recent-message evidence capture so Hachi does not permanently store every message.
- Added attachment archiving under `data/evidence/` when raid evidence is saved.
- Added duplicate spam collapsing in reports while preserving stored evidence.
- Added Twitch VIP and Moderator role syncing to Discord roles.
- Added `/twitch` commands for broadcaster connection, role mapping, member verification, verification panels, manual sync, status checks, and disconnecting Twitch role sync.
- Added Twitch Device Code Flow support so Twitch role sync does not require a domain, callback URL, tunnel, or hosted backend.
- Added Twitch EventSub WebSocket support for near-real-time VIP and Moderator role updates.
- Added recurring full Twitch role reconciliation as a backup to EventSub updates.
- Added Twitch role sync database tables for broadcaster configs, verified member links, and EventSub message deduplication.
- Added birthday setup improvements and broader setup workflow refinements.

### Changed

- Renamed the project from KenjiBot to Hachi.
- Updated README and privacy-policy documentation for Twitch role sync, raid protection, setup flows, and current configuration behavior.
- Improved startup behavior so Twitch EventSub pauses quietly when no broadcaster role mappings are configured.
- Command monitoring whitelists suppress monitoring reports only; raid spam detection can still see whitelisted app/channel messages.
- Command monitoring logs message content internally for investigation, but monitoring embeds do not display message content.

### Security

- Added dependency overrides for patched `js-yaml` and `undici` versions.

### Notes

- Command monitoring only detects public command responses Discord emits as messages.
- Ephemeral responses cannot be seen by Hachi.
- Commands blocked by `Use External Apps` usually become ephemeral and cannot be monitored.
- Third-party command names may show as unavailable depending on what Discord exposes.

## v3.0.0 - 2026-05-07

### Added

- Added Kick live notification support.
- Added Kick API authentication and stream/VOD lookup modules.
- Expanded stream notification setup to support both Twitch and Kick providers.

## v2.1.0 - 2024-04-01

### Added

- Added database-backed storage.
- Added Sequelize models for server and channel configuration.
- Added database initialization and migration support.

### Changed

- Moved persistent bot data out of JSON files and into the database.

## v2.0.0 - 2024-03-17

### Added

- Added Discord slash command support.
- Added command deployment tooling for global and guild commands.

### Changed

- Reworked command handling around Discord interactions.

## v1.0.3 - 2024-03-03

### Fixed

- Improved early runtime behavior and PM2 launch handling.

## v1.0.2 - 2024-03-02

### Changed

- Updated package metadata and early configuration handling.

## v1.0.0 - 2024-03-08

### Added

- Added initial Twitch live alert functionality.
- Added JSON-based storage for bot data.
- Added basic text commands.
