// Focused regression tests for security hardening, admin containment, link-fixing
// whitelists, database fingerprints, and reliability bounds.
const { Buffer } = require(`node:buffer`);
const fs = require(`node:fs`);
const os = require(`node:os`);
const path = require(`node:path`);
const { OverwriteType, PermissionFlagsBits, PermissionsBitField } = require(`discord.js`);
const {
	decryptSecretValue,
	encryptSecretValue,
	generateSecretKey,
	redactSecretText,
} = require(`../config/secretEncryption.js`);
const {
	databaseKeyFingerprint,
	databaseKeyFingerprintMatches,
} = require(`../database/dbEncryption.js`);
const {
	fixSocialUrl,
	hasHttpUrl,
	normalizeDomain,
	normalizeWhitelistUrl,
	rewriteInstagramShare,
} = require(`../utils/socialLinks.js`);
const {
	buildRaidAlertEmbed,
	isBreakGlassResponder,
	stripRemovableRolesForAdminContainment,
	validateQuarantineRole,
} = require(`../utils/raidProtection.js`);
const { getPanelRoleLimit } = require(`../utils/reactionRoles.js`);
const {
	normalizePatchNoteVersionId,
	selectPatchNotesForAnnouncement,
	splitAnnouncementText,
} = require(`../utils/announcements.js`);
const {
	buildCategoryOverwrites,
	buildTicketOverwrites,
	getRoleIds,
	memberHasConfiguredRole,
	memberIsStaff,
} = require(`../utils/modmail.js`);
const { validateReleaseMetadata } = require(`./validateReleaseMetadata.js`);
const interactionCreateEvent = require(`../events/eventsInteractionCreate.js`);
const { createPendingSessionStore } = require(`../utils/pendingSessions.js`);

function assert(condition, message) {
	if (!condition) {
		throw new Error(message);
	}
}

async function runSecurityReliabilityTests(test) {
	await test(`AES-256-GCM rejects truncated auth tags and redacts JSON/Bearer secrets`, () => {
		const key = generateSecretKey();
		const encrypted = encryptSecretValue(`TOKEN`, `secret-bot-token-value`, key);
		const parts = encrypted.split(`:`);
		const truncatedTag = Buffer.from(parts[5], `base64url`).subarray(0, 4).toString(`base64url`);
		const tampered = [...parts.slice(0, 5), truncatedTag, parts[6]].join(`:`);

		let rejected = false;
		try {
			decryptSecretValue(`TOKEN`, tampered, key);
		} catch {
			rejected = true;
		}
		assert(rejected, `decryptSecretValue accepted a truncated GCM authentication tag.`);

		const sampleJson = JSON.stringify({
			Authorization: `Bearer supersecrettoken1234567890`,
			clientSecret: `my-client-secret`,
			token: `my-bot-token`,
		}, null, 2);
		const redacted = redactSecretText(sampleJson);
		assert(!redacted.includes(`supersecrettoken1234567890`), `redactSecretText leaked Bearer token.`);
		assert(!redacted.includes(`my-client-secret`), `redactSecretText leaked spaced JSON clientSecret.`);
		assert(!redacted.includes(`my-bot-token`), `redactSecretText leaked spaced JSON token.`);
	});

	await test(`database key fingerprints use scrypt and match legacy sha256 sidecars`, () => {
		const key = `smoke-passphrase-key-123`;
		const fingerprint = databaseKeyFingerprint(key);
		assert(fingerprint.startsWith(`scrypt:`), `New database key fingerprints should use scrypt.`);
		assert(databaseKeyFingerprintMatches(key, fingerprint), `scrypt fingerprint should match its own key.`);
		assert(!databaseKeyFingerprintMatches(`wrong-key`, fingerprint), `scrypt fingerprint should reject a different key.`);

		const crypto = require(`node:crypto`);
		const legacy = `sha256:${crypto.createHash(`sha256`).update(`hachi-db-key-v1`).update(`\0`).update(key).digest(`hex`)}`;
		assert(databaseKeyFingerprintMatches(key, legacy), `Legacy sha256 HachiGen backup metadata should remain recognized.`);
	});

	await test(`raid quarantine role validation blocks elevated roles and respects break-glass policy`, async () => {
		const makeRole = ({ id, managed = false, name, perms = [], position = 1 }) => ({
			comparePositionTo: other => position - (other?.position || 0),
			id,
			managed,
			name,
			permissions: new PermissionsBitField(perms),
			position,
		});
		const botRole = makeRole({ id: `bot`, managed: true, name: `Hachi`, perms: [PermissionFlagsBits.ManageRoles], position: 10 });
		const adminRole = makeRole({ id: `admin`, name: `Admin`, perms: [PermissionFlagsBits.Administrator], position: 5 });
		const safeRole = makeRole({ id: `quarantine`, name: `Quarantine`, perms: [], position: 2 });
		const guild = {
			id: `guild-1`,
			ownerId: `owner-1`,
			members: {
				me: {
					id: `bot-user`,
					permissions: new PermissionsBitField([PermissionFlagsBits.ManageRoles]),
					roles: { highest: botRole },
				},
			},
			roles: {
				cache: new Map([[adminRole.id, adminRole], [safeRole.id, safeRole]]),
			},
		};
		const manageGuildOnlyActor = {
			id: `mod-1`,
			permissions: new PermissionsBitField([PermissionFlagsBits.ManageGuild]),
			roles: { cache: new Map(), highest: makeRole({ id: `mod-role`, name: `Mod`, position: 6 }) },
		};
		const manageRolesActor = {
			id: `mod-2`,
			permissions: new PermissionsBitField([PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ManageRoles]),
			roles: { cache: new Map([[`bg-role`, {}]]), highest: makeRole({ id: `mod-role-2`, name: `Mod`, position: 6 }) },
		};

		const adminResult = await validateQuarantineRole(guild, adminRole, { actorMember: manageRolesActor });
		assert(!adminResult.ok, `Quarantine role validation must reject roles with Administrator.`);

		const missingPermResult = await validateQuarantineRole(guild, safeRole, { actorMember: manageGuildOnlyActor });
		assert(!missingPermResult.ok, `ManageGuild-only member should not select a quarantine role without ManageRoles.`);

		const safeResult = await validateQuarantineRole(guild, safeRole, { actorMember: manageRolesActor });
		assert(safeResult.ok, `Safe quarantine role below actor and bot should be accepted.`);

		const config = { breakGlassRoleId: `bg-role`, breakGlassUserIds: JSON.stringify([`123456789012345678`, `not-a-snowflake`]) };
		assert(isBreakGlassResponder(guild, { id: `owner-1`, roles: { cache: new Map() } }, config), `Server owner should qualify as break-glass responder.`);
		assert(isBreakGlassResponder(guild, manageRolesActor, config), `Break-glass role holder should qualify.`);
		assert(isBreakGlassResponder(guild, { id: `123456789012345678`, roles: { cache: new Map() } }, config), `Valid break-glass snowflake user ID should qualify.`);
		assert(!isBreakGlassResponder(guild, { id: `not-a-snowflake`, roles: { cache: new Map() } }, config), `Non-snowflake break-glass IDs should be ignored.`);
		assert(!isBreakGlassResponder(guild, manageGuildOnlyActor, config), `Unlisted member should not qualify as break-glass responder.`);

		// Verify admin role-stripping aborts before removing lower roles when an
		// unremovable Administrator role is above Hachi, and succeeds when all
		// Administrator roles are below Hachi.
		const highAdminRole = makeRole({ id: `high-admin`, name: `HighAdmin`, perms: [PermissionFlagsBits.Administrator], position: 20 });
		const lowerRole = makeRole({ id: `member-role`, name: `Member`, perms: [], position: 3 });
		let removedWhenBlocked = false;
		const blockedAdminMember = {
			roles: {
				cache: new Map([[highAdminRole.id, highAdminRole], [lowerRole.id, lowerRole]]),
				remove: async () => {
					removedWhenBlocked = true;
				},
			},
		};
		const blockedStrip = await stripRemovableRolesForAdminContainment(
			guild,
			blockedAdminMember,
			{ quarantineRoleId: safeRole.id },
			guild.members.me,
			`test`,
		);
		assert(!removedWhenBlocked, `Lower roles must not be stripped when an unremovable Administrator role remains.`);
		assert(blockedStrip.strippedRoles.length === 0, `No roles should be reported stripped when containment is blocked.`);
		assert(blockedStrip.remainingAdminRoles.length === 1 && blockedStrip.remainingAdminRoles[0].name === `HighAdmin`, `Unremovable admin role should be reported.`);

		let removedRoles = [];
		const containableAdminMember = {
			roles: {
				cache: new Map([[adminRole.id, adminRole], [lowerRole.id, lowerRole], [safeRole.id, safeRole]]),
				remove: async roles => {
					removedRoles = roles.map(role => role.id);
				},
			},
		};
		const containedStrip = await stripRemovableRolesForAdminContainment(
			guild,
			containableAdminMember,
			{ quarantineRoleId: safeRole.id },
			guild.members.me,
			`test`,
		);
		assert(containedStrip.remainingAdminRoles.length === 0, `Containable admin should have no remaining admin roles.`);
		assert(
			removedRoles.includes(adminRole.id) && removedRoles.includes(lowerRole.id) && !removedRoles.includes(safeRole.id),
			`Containable admin should strip removable roles without removing quarantine.`,
		);

		// Verify live raid alert embeds surface containment warnings while drills omit them.
		const alertWithWarnings = buildRaidAlertEmbed(
			{ id: 42, triggerType: `message_spam` },
			{ actionDelete: true, actionQuarantine: true, actionTimeout: true, timeoutMinutes: 60 },
			{
				actionErrors: [`Timeout failed: Missing Permissions`, `Administrator role(s) above Hachi or managed could not be stripped: HighAdmin.`],
				actionFailures: 2,
				attachmentCount: 0,
				messageCount: 5,
				uniqueContentCount: 1,
			},
		).toJSON();
		const warningField = alertWithWarnings.fields.find(field => field.name === `Containment Warnings`);
		assert(Boolean(warningField) && warningField.value.includes(`Timeout failed: Missing Permissions`), `Alert embed should include Containment Warnings when actions fail.`);

		const drillAlert = buildRaidAlertEmbed(
			{ id: `DRILL-1`, triggerType: `message_spam` },
			{ actionDelete: true, actionQuarantine: true, actionTimeout: false, timeoutMinutes: 60 },
			{ actionErrors: [`ignored`], actionFailures: 1, attachmentCount: 0, messageCount: 5, uniqueContentCount: 1 },
			{ drill: true },
		).toJSON();
		assert(!drillAlert.fields.some(field => field.name === `Containment Warnings`), `Drill alert embeds should not include Containment Warnings.`);
	});

	await test(`link fixing skips Instagram profile links, respects whitelists and spoilers, and normalizes domains`, () => {
		const rules = [{ sourceDomain: `instagram.com`, targetDomain: `www.kkinstagram.com` }];

		assert(normalizeDomain(`example.com..`) === `example.com`, `normalizeDomain should strip multiple trailing dots.`);
		assert(!hasHttpUrl(`just chatting without links`), `hasHttpUrl should skip plain text without URLs.`);
		assert(hasHttpUrl(`check https://instagram.com/reel/abc123`), `hasHttpUrl should detect URLs.`);

		assert(
			fixSocialUrl(`https://www.instagram.com/fearlesskenji/`, rules) === null,
			`Bare Instagram profile links should not be rewritten to KKInstagram.`,
		);
		assert(
			fixSocialUrl(`https://www.instagram.com/reel/ABC123/?igsh=xyz`, rules)?.url === `https://www.kkinstagram.com/reel/ABC123/`,
			`Instagram reel URLs should still be rewritten when not whitelisted.`,
		);
		assert(
			fixSocialUrl(`https://www.instagram.com/reel/ABC123/?igsh=xyz`, rules, {
				whitelistUrls: [normalizeWhitelistUrl(`https://instagram.com/reel/ABC123`).normalized],
			}) === null,
			`Whitelisted reel URLs should be skipped.`,
		);
		assert(
			rewriteInstagramShare(`||https://www.instagram.com/reel/ABC123/||`, rules) === null,
			`Spoilered Instagram URLs should not be unspoilered.`,
		);
	});

	await test(`reaction-role panel limit, announcement splitting, and session store bounds hold`, () => {
		assert(getPanelRoleLimit() === 20, `Reaction-role per-message limit must match Discord's 20-reaction cap.`);

		const chunks = splitAnnouncementText(`a`.repeat(2050), 2000);
		assert(chunks.every(chunk => chunk.length <= 2000), `splitAnnouncementText exceeded the requested character limit.`);

		const store = createPendingSessionStore({ maxEntries: 10, ttlMs: 60_000 });
		for (let i = 0; i < 15; i += 1) {
			store.set(`k-${i}`, { i });
		}
		assert(store.size === 10 && !store.has(`k-0`) && store.has(`k-14`), `PendingSessionStore should evict oldest entries beyond maxEntries.`);
		store.clear();
	});

	await test(`patch-note version targeting and internal-only release metadata validation work`, () => {
		const releases = [
			{ id: `v3.15.0`, heading: `v3.15.0 - 2026-12-22`, body: `Big release` },
			{ id: `v3.14.1`, heading: `v3.14.1 - 2026-12-17`, body: `Patch` },
		];
		assert(normalizePatchNoteVersionId(`3.15.0`) === `v3.15.0`, `Should add leading v to bare semver.`);
		assert(normalizePatchNoteVersionId(`hachi-v3.15.0`) === `v3.15.0`, `Should strip hachi- tag prefix.`);

		assert(
			selectPatchNotesForAnnouncement(releases, `v3.15.1`, { version: `3.15.0` }).map(note => note.id).join(`,`) === `v3.15.0`,
			`Explicit version should select the requested release even when lastSentId differs.`,
		);
		assert(
			selectPatchNotesForAnnouncement(releases, `v3.15.0`, { version: `v3.15.0` }).length === 0,
			`Explicit version should skip when already delivered unless force is set.`,
		);
		assert(
			selectPatchNotesForAnnouncement(releases, `v3.15.0`, { force: true, version: `v3.15.0` }).map(note => note.id).join(`,`) === `v3.15.0`,
			`Explicit version with force should re-deliver.`,
		);
		assert(
			selectPatchNotesForAnnouncement(releases, `v3.14.1`, { version: `v9.9.9` }).length === 0,
			`Unknown explicit version should return no releases.`,
		);

		const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `hachi-release-meta-`));
		try {
			fs.mkdirSync(path.join(tempRoot, `docs`), { recursive: true });
			fs.writeFileSync(path.join(tempRoot, `package.json`), JSON.stringify({ version: `3.15.1` }));
			fs.writeFileSync(path.join(tempRoot, `package-lock.json`), JSON.stringify({ version: `3.15.1`, packages: { '': { version: `3.15.1` } } }));
			fs.writeFileSync(path.join(tempRoot, `CHANGELOG.md`), `## v3.15.1 - 2026-12-22\n\n- Refactor.\n`);
			fs.writeFileSync(path.join(tempRoot, `docs`, `patch-notes.md`), `# v3.15.0 - 2026-12-22\n\n- Feature.\n`);

			assert(validateReleaseMetadata(`hachi-v3.15.1`, tempRoot).version === `3.15.1`, `Internal-only release should pass when docs/patch-notes.md stays at prior user-facing version.`);

			fs.writeFileSync(path.join(tempRoot, `docs`, `patch-notes.md`), `# Unreleased\n\n- Draft.\n\n# v3.15.0 - 2026-12-22\n`);
			let rejectedUnreleased = false;
			try {
				validateReleaseMetadata(`hachi-v3.15.1`, tempRoot);
			} catch {
				rejectedUnreleased = true;
			}
			assert(rejectedUnreleased, `validateReleaseMetadata must reject unpromoted # Unreleased sections in docs/patch-notes.md.`);
		} finally {
			fs.rmSync(tempRoot, { force: true, recursive: true });
		}
	});

	await test(`Modmail category and ticket overwrites keep @everyone denied and exclude @everyone from staff roles`, () => {
		const guildId = `guild-modmail-1`;
		const botId = `bot-user-1`;
		const openerId = `opener-user-1`;
		const staffRoleId = `staff-role-1`;
		const guild = {
			id: guildId,
			members: { me: { id: botId } },
			roles: { everyone: { id: guildId } },
		};
		const config = {
			allowedRoleIdsJson: JSON.stringify([guildId, staffRoleId]),
			guildId,
			pingRoleIdsJson: JSON.stringify([guildId]),
		};

		const roles = getRoleIds(config, guildId);
		assert(!roles.effectiveRoleIds.includes(guildId), `getRoleIds must never include @everyone in effective Modmail roles.`);
		assert(roles.effectiveRoleIds.length === 1 && roles.effectiveRoleIds[0] === staffRoleId, `getRoleIds should retain valid staff roles.`);

		const regularMember = {
			guild: { id: guildId },
			permissions: new PermissionsBitField([]),
			roles: { cache: new Map([[guildId, { id: guildId }]]) },
		};
		assert(!memberHasConfiguredRole(regularMember, config), `@everyone must not count as a configured Modmail role.`);
		assert(!memberIsStaff(regularMember, config), `@everyone must not grant Modmail staff access.`);

		const categoryOverwrites = buildCategoryOverwrites(guild, config);
		const categoryEveryone = categoryOverwrites.filter(entry => entry.id === guildId);
		assert(
			categoryEveryone.length === 1 &&
			categoryEveryone[0].type === OverwriteType.Role &&
			categoryEveryone[0].deny?.includes(PermissionFlagsBits.ViewChannel) &&
			!categoryEveryone[0].allow,
			`Modmail category overwrites must deny ViewChannel to @everyone without duplicate allow entries.`,
		);

		const ticketOverwrites = buildTicketOverwrites(guild, openerId, config);
		const ticketEveryone = ticketOverwrites.filter(entry => entry.id === guildId);
		assert(
			ticketEveryone.length === 1 &&
			ticketEveryone[0].type === OverwriteType.Role &&
			ticketEveryone[0].deny?.includes(PermissionFlagsBits.ViewChannel) &&
			!ticketEveryone[0].allow,
			`Modmail ticket overwrites must deny ViewChannel to @everyone without duplicate allow entries.`,
		);
		assert(
			ticketOverwrites.some(entry => entry.id === openerId && entry.type === OverwriteType.Member && entry.allow?.includes(PermissionFlagsBits.ViewChannel)),
			`Modmail ticket overwrites must allow ViewChannel for the opener.`,
		);
		assert(
			ticketOverwrites.some(entry => entry.id === staffRoleId && entry.type === OverwriteType.Role && entry.allow?.includes(PermissionFlagsBits.ViewChannel)),
			`Modmail ticket overwrites must allow ViewChannel for configured staff roles.`,
		);
	});

	await test(`interaction router delegates command-level autocomplete handlers and falls back to shared choices`, async () => {
		let delegatedChoices = null;
		const customAutocompleteInteraction = {
			client: {
				commands: new Map([[`announce`, {
					async autocomplete(interaction) {
						await interaction.respond([{ name: `v3.15.2 - 2026-12-26`, value: `v3.15.2` }]);
					},
				}]]),
			},
			commandName: `announce`,
			isAutocomplete: () => true,
			respond: async choices => {
				delegatedChoices = choices;
			},
		};
		await interactionCreateEvent.execute(customAutocompleteInteraction);
		assert(
			Array.isArray(delegatedChoices) && delegatedChoices.length === 1 && delegatedChoices[0].value === `v3.15.2`,
			`InteractionCreate should delegate to command.autocomplete when defined.`,
		);

		let fallbackChoices = null;
		const sharedAutocompleteInteraction = {
			client: { commands: new Map() },
			commandName: `birthday`,
			isAutocomplete: () => true,
			options: { getFocused: () => ({ name: `month`, value: `dec` }) },
			respond: async choices => {
				fallbackChoices = choices;
			},
		};
		await interactionCreateEvent.execute(sharedAutocompleteInteraction);
		assert(
			Array.isArray(fallbackChoices) && fallbackChoices.some(choice => choice.value === `December`),
			`InteractionCreate should fall back to shared autocompletes when command.autocomplete is absent.`,
		);
	});

	await test(`command UX improvements cover autocomplete, optional birthday defaults, timestamp follow-up, and Edit Rules`, async () => {
		const {
			BirthdayConfigs,
			BirthdayUsers,
			CommandMonitorWhitelists,
			LinkBlockRules,
			LinkFixRules,
			LinkFixWhitelists,
			RaidIncidents,
			ReactionRoleMessages,
		} = require(`../database/dbObjects.js`);
		const freshRequire = relativePath => {
			const resolved = require.resolve(relativePath);
			delete require.cache[resolved];
			return require(resolved);
		};
		const linksCommand = freshRequire(`../commands/globalCommands/admin/links.js`);
		const securityCommand = freshRequire(`../commands/globalCommands/admin/security.js`);
		const raidCommand = freshRequire(`../commands/globalCommands/admin/raid.js`);
		const birthdayCommand = freshRequire(`../commands/globalCommands/utility/birthday.js`);
		const timestampCommand = freshRequire(`../commands/globalCommands/utility/timestamp.js`);
		const rulesCommand = freshRequire(`../commands/globalCommands/admin/rules.js`);
		const editRulesCommand = freshRequire(`../commands/globalCommands/context/editRules.js`);

		const originals = {
			birthdayConfigFindOne: BirthdayConfigs.findOne,
			birthdayUsersFindAll: BirthdayUsers.findAll,
			birthdayUsersFindOne: BirthdayUsers.findOne,
			commandWhitelistFindAll: CommandMonitorWhitelists.findAll,
			linkBlockFindAll: LinkBlockRules.findAll,
			linkFixFindAll: LinkFixRules.findAll,
			linkWhitelistFindAll: LinkFixWhitelists.findAll,
			raidIncidentsFindAll: RaidIncidents.findAll,
			reactionRoleFindOne: ReactionRoleMessages.findOne,
		};

		try {
			LinkFixRules.findAll = async () => [{ sourceDomain: `instagram.com`, targetDomain: `www.kkinstagram.com` }];
			LinkBlockRules.findAll = async () => [{ domain: `spam.example`, isGenerated: false }];
			LinkFixWhitelists.findAll = async () => [{ target: `instagram.com/streamer` }];
			CommandMonitorWhitelists.findAll = async () => [{ label: `Wordle`, targetId: `123456789012345678` }];
			RaidIncidents.findAll = async () => [{ id: 14, triggerType: `manual_quarantine`, startedAt: new Date(`2026-12-26T00:00:00Z`) }];
			BirthdayConfigs.findOne = async () => ({ timezone: `UTC` });
			BirthdayUsers.findOne = async () => ({ day: 25, month: 12, userId: `self-user` });
			BirthdayUsers.findAll = async () => [];
			ReactionRoleMessages.findOne = async () => null;

			const managePerms = { has: flag => flag === PermissionFlagsBits.ManageGuild };
			let choices = null;
			await linksCommand.autocomplete({
				guildId: `g1`,
				memberPermissions: managePerms,
				options: {
					getFocused: () => ({ name: `source`, value: `insta` }),
					getSubcommand: () => `remove`,
					getSubcommandGroup: () => `fix`,
				},
				respond: async result => { choices = result; },
			});
			assert(choices?.length === 1 && choices[0].value === `instagram.com`, `/links fix remove autocomplete failed.`);

			await linksCommand.autocomplete({
				guildId: `g1`,
				memberPermissions: managePerms,
				options: {
					getFocused: () => ({ name: `domain`, value: `spam` }),
					getSubcommand: () => `remove`,
					getSubcommandGroup: () => `block`,
				},
				respond: async result => { choices = result; },
			});
			assert(choices?.length === 1 && choices[0].value === `spam.example`, `/links block remove autocomplete failed.`);

			await linksCommand.autocomplete({
				guildId: `g1`,
				memberPermissions: managePerms,
				options: {
					getFocused: () => ({ name: `url`, value: `streamer` }),
					getSubcommand: () => `url`,
					getSubcommandGroup: () => `whitelist`,
				},
				respond: async result => { choices = result; },
			});
			assert(choices?.length === 1 && choices[0].value === `instagram.com/streamer`, `/links whitelist url autocomplete failed.`);

			await securityCommand.autocomplete({
				guildId: `g1`,
				memberPermissions: managePerms,
				options: { getFocused: () => ({ name: `application_id`, value: `wordle` }) },
				respond: async result => { choices = result; },
			});
			assert(choices?.length === 1 && choices[0].value === `123456789012345678`, `/security whitelist app autocomplete failed.`);

			await raidCommand.autocomplete({
				guildId: `g1`,
				memberPermissions: managePerms,
				options: { getFocused: () => ({ name: `id`, value: `14` }) },
				respond: async result => { choices = result; },
			});
			assert(choices?.length === 1 && choices[0].value === 14 && choices[0].name.includes(`Manual Quarantine`) &&
				choices[0].name.includes(`2026-12-26`), `/raid incident autocomplete failed.`);

			let birthdayReply = null;
			await birthdayCommand.execute({
				guild: { id: `g1` },
				options: {
					getSubcommand: () => `view`,
					getSubcommandGroup: () => null,
					getUser: () => null,
				},
				reply: async payload => { birthdayReply = payload; },
				user: { id: `self-user` },
			});
			assert(birthdayReply?.content?.includes(`Your birthday is December 25`), `/birthday view should default to the calling user.`);

			let birthdayListReply = null;
			await birthdayCommand.execute({
				deferReply: async () => null,
				editReply: async payload => { birthdayListReply = payload; },
				guild: { id: `g1` },
				options: {
					getString: () => null,
					getSubcommand: () => `list`,
					getSubcommandGroup: () => null,
				},
			});
			assert(birthdayListReply?.content?.startsWith(`No birthdays are set for `), `/birthday list should default to the current month.`);

			// Confirming a past-date /timestamp should update the private confirmation and post publicly via followUp.
			let confirmReply = null;
			await timestampCommand.execute({
				guild: { id: `g1` },
				id: `ts-confirm-1`,
				options: {
					getString: name => ({ date: `1/1`, time: `12:00am`, timezone: `UTC`, title: `New Year` }[name]),
				},
				reply: async payload => { confirmReply = payload; },
				user: { id: `u1` },
			});
			assert(confirmReply?.components?.length === 1, `/timestamp should prompt for confirmation on a past date this year.`);
			let updatedPrompt = null;
			let publicFollowUp = null;
			await timestampCommand.handleComponent({
				customId: `timestamp:ts-confirm-1:confirm`,
				followUp: async payload => { publicFollowUp = payload; },
				guild: { id: `g1` },
				update: async payload => { updatedPrompt = payload; },
				user: { id: `u1` },
			});
			assert(updatedPrompt?.content === `Timestamp posted.` && !publicFollowUp?.flags &&
				publicFollowUp?.content?.includes(`**New Year**`),
			`Confirmed /timestamp should post publicly via followUp rather than staying ephemeral.`);

			// Edit Rules context menu should open a modal and edit the rules embed in place while preserving verification.
			let shownModal = null;
			const editedPayloads = [];
			const rulesMessage = {
				author: { id: `bot-1` },
				channelId: `rules-chan`,
				components: [],
				edit: async payload => { editedPayloads.push(payload); },
				embeds: [
					{ color: 0x5865f2, description: `Old rule 1`, title: `Server Rules` },
					{ color: 0x57f287, description: `React to verify`, title: `Server Access` },
				],
				id: `rules-msg-1`,
			};
			await editRulesCommand.execute({
				client: { commands: new Map([[`rules`, rulesCommand]]), user: { id: `bot-1` } },
				guild: { id: `g1` },
				id: `edit-rules-1`,
				memberPermissions: managePerms,
				showModal: async modal => { shownModal = modal.toJSON(); },
				targetMessage: rulesMessage,
				user: { id: `mod-1` },
			});
			assert(shownModal?.custom_id === `rules:edit-rules-1:edit` && shownModal.components.length === 3,
				`Edit Rules context menu did not open the 3-field edit modal.`);

			let modalEditReply = null;
			await rulesCommand.handleModalSubmit({
				customId: `rules:edit-rules-1:edit`,
				deferReply: async () => null,
				editReply: async payload => { modalEditReply = payload; },
				fields: {
					getTextInputValue: key => ({ body: `Updated rule 1`, color: `#ff00aa`, title: `Updated Rules` }[key]),
				},
				guild: {
					channels: {
						fetch: async () => ({
							id: `rules-chan`,
							messages: { fetch: async () => rulesMessage },
							send: async () => null,
							toString: () => `<#rules-chan>`,
						}),
					},
					id: `g1`,
				},
				memberPermissions: managePerms,
				user: { id: `mod-1` },
			});
			assert(editedPayloads.length === 1 && editedPayloads[0].embeds.length === 2 &&
				editedPayloads[0].embeds[0].toJSON().title === `Updated Rules` &&
				editedPayloads[0].embeds[0].toJSON().description === `Updated rule 1` &&
				editedPayloads[0].embeds[0].toJSON().color === 0xff00aa &&
				editedPayloads[0].embeds[1].toJSON().title === `Server Access` &&
				modalEditReply?.content?.includes(`#ff00aa`),
			`Edit Rules modal did not update the rules embed in place while preserving the verification embed.`);
		} finally {
			BirthdayConfigs.findOne = originals.birthdayConfigFindOne;
			BirthdayUsers.findAll = originals.birthdayUsersFindAll;
			BirthdayUsers.findOne = originals.birthdayUsersFindOne;
			CommandMonitorWhitelists.findAll = originals.commandWhitelistFindAll;
			LinkBlockRules.findAll = originals.linkBlockFindAll;
			LinkFixRules.findAll = originals.linkFixFindAll;
			LinkFixWhitelists.findAll = originals.linkWhitelistFindAll;
			RaidIncidents.findAll = originals.raidIncidentsFindAll;
			ReactionRoleMessages.findOne = originals.reactionRoleFindOne;
		}
	});

	await test(`birthday board Set Upcoming Card flow, display names, and name-change refresh handlers work`, async () => {
		const {
			BirthdayCards,
			BirthdayConfigs,
			BirthdayUsers,
		} = require(`../database/dbObjects.js`);
		const freshRequire = relativePath => {
			const resolved = require.resolve(relativePath);
			delete require.cache[resolved];
			return require(resolved);
		};
		const { buildUpcomingReminderContent } = freshRequire(`../utils/birthdays/parsing.js`);
		const birthdayCommand = freshRequire(`../commands/globalCommands/utility/birthday.js`);
		const guildMemberUpdate = freshRequire(`../events/guildMemberUpdate.js`);
		const userUpdate = freshRequire(`../events/userUpdate.js`);

		const reminderText = buildUpcomingReminderContent(
			{ weekRoleId: null },
			[{ day: 10, daysAway: 14, month: 1, userId: `u-1` }],
			new Map([[`u-1`, `Learning_to_adult`]]),
		);
		assert(reminderText.includes(`Learning\\_to\\_adult`) && !reminderText.includes(`<@u-1>`),
			`Upcoming birthday reminder should display escaped server names instead of raw user mentions.`);

		const originals = {
			cardFindAll: BirthdayCards.findAll,
			configFindAll: BirthdayConfigs.findAll,
			configFindByPk: BirthdayConfigs.findByPk,
			configFindOne: BirthdayConfigs.findOne,
			userFindAll: BirthdayUsers.findAll,
			userFindOne: BirthdayUsers.findOne,
		};

		try {
			const now = new Date();
			const soon = new Date(now.getTime() + 5 * 24 * 60 * 60 * 1000);
			const upcomingMonth = soon.getUTCMonth() + 1;
			const upcomingDay = soon.getUTCDate();

			BirthdayConfigs.findOne = async () => ({ guildId: `g1`, timezone: `UTC` });
			BirthdayUsers.findAll = async () => [
				{ day: upcomingDay, guildId: `g1`, leftAt: null, month: upcomingMonth, userId: `member-1` },
			];
			BirthdayCards.findAll = async () => [];

			const fakeGuild = {
				id: `g1`,
				members: {
					cache: new Map([[`member-1`, { displayName: `Learningtoadult95`, id: `member-1`, user: { id: `member-1`, username: `learning` } }]]),
					fetch: async () => null,
				},
			};

			// Non-managers are blocked from Set Upcoming Card.
			let deniedReply = null;
			await birthdayCommand.handleComponent({
				customId: `birthday:panel:setCard`,
				guild: fakeGuild,
				memberPermissions: { has: () => false },
				reply: async payload => { deniedReply = payload; },
				user: { id: `regular-user` },
			});
			assert(deniedReply?.content?.includes(`Manage Server`),
				`Set Upcoming Card must require Manage Server.`);

			// Managers receive the uncarded upcoming picker, and picking opens the card modal.
			let pickerReply = null;
			await birthdayCommand.handleComponent({
				customId: `birthday:panel:setCard`,
				guild: fakeGuild,
				memberPermissions: { has: flag => flag === PermissionFlagsBits.ManageGuild },
				reply: async payload => { pickerReply = payload; },
				user: { id: `manager-1` },
			});
			assert(pickerReply?.components?.[0]?.toJSON?.()?.components?.[0]?.custom_id === `birthday:panel:setCardSelect`,
				`Set Upcoming Card did not open the upcoming birthday select menu for managers.`);

			let cardModal = null;
			await birthdayCommand.handleComponent({
				customId: `birthday:panel:setCardSelect`,
				guild: fakeGuild,
				memberPermissions: { has: flag => flag === PermissionFlagsBits.ManageGuild },
				showModal: async modal => { cardModal = modal.toJSON(); },
				user: { id: `manager-1` },
				values: [`member-1`],
			});
			assert(cardModal?.custom_id === `birthday:panel:setCardModal:member-1` &&
				cardModal.title.includes(`Learningtoadult95`),
			`Selecting an upcoming birthday did not open the Set Card modal for that member.`);

			// GuildMemberUpdate / UserUpdate skip unchanged names with zero DB calls.
			let dbTouched = false;
			BirthdayConfigs.findByPk = async () => {
				dbTouched = true;
				return null;
			};
			BirthdayUsers.findAll = async () => {
				dbTouched = true;
				return [];
			};
			await guildMemberUpdate.execute(
				{ displayName: `Same`, partial: false },
				{ client: {}, displayName: `Same`, guild: { id: `g1` }, id: `member-1` },
			);
			await userUpdate.execute(
				{ globalName: `Same`, partial: false, username: `same` },
				{ client: {}, globalName: `Same`, id: `member-1`, username: `same` },
			);
			assert(!dbTouched, `Unchanged display-name/username updates should not query the database.`);

			// Changed displayName on a board-visible member edits the existing board in place.
			const boardEdits = [];
			const boardConfig = {
				boardChannelId: `board-chan`,
				boardMessageId: `board-msg`,
				boardOnlyWhenUpcoming: false,
				channelId: `board-chan`,
				dayRoleId: null,
				guildId: `g1`,
				timezone: `UTC`,
			};
			BirthdayConfigs.findByPk = async () => boardConfig;
			BirthdayConfigs.findAll = async () => [boardConfig];
			BirthdayUsers.findOne = async () => ({ day: upcomingDay, guildId: `g1`, leftAt: null, month: upcomingMonth, userId: `member-1` });
			BirthdayUsers.findAll = async () => [{ day: upcomingDay, guildId: `g1`, leftAt: null, month: upcomingMonth, userId: `member-1` }];
			const boardChannel = {
				messages: {
					fetch: async () => ({
						edit: async payload => { boardEdits.push(payload); },
						id: `board-msg`,
					}),
				},
				send: async () => { throw new Error(`Display-name refresh should edit in place.`); },
			};
			const refreshClient = {
				guilds: {
					cache: new Map([[`g1`, {
						channels: { cache: new Map([[`board-chan`, boardChannel]]) },
						id: `g1`,
						members: {
							cache: new Map([[`member-1`, { displayName: `RenamedMember`, id: `member-1`, user: { username: `renamed` } }]]),
							fetch: async () => null,
						},
						name: `Test Guild`,
					}]]),
				},
			};
			await guildMemberUpdate.execute(
				{ displayName: `OldName`, partial: false },
				{ client: refreshClient, displayName: `RenamedMember`, guild: { id: `g1` }, id: `member-1` },
			);
			assert(boardEdits.length === 1 &&
				boardEdits[0].embeds[0].toJSON().fields[1].value.includes(`RenamedMember`),
			`GuildMemberUpdate did not refresh the Birthday Board in place with the new display name.`);
			await userUpdate.execute(
				{ globalName: `OldName`, partial: false, username: `old` },
				{ client: refreshClient, globalName: `RenamedMember`, id: `member-1`, username: `renamed` },
			);
			assert(boardEdits.length === 2,
				`UserUpdate did not refresh the Birthday Board in place after a global name change.`);
		} finally {
			BirthdayCards.findAll = originals.cardFindAll;
			BirthdayConfigs.findAll = originals.configFindAll;
			BirthdayConfigs.findByPk = originals.configFindByPk;
			BirthdayConfigs.findOne = originals.configFindOne;
			BirthdayUsers.findAll = originals.userFindAll;
			BirthdayUsers.findOne = originals.userFindOne;
		}
	});

	await test(`startup migration adds missing channel username columns and PendingSessionStore exposes entries()`, async () => {
		const Sequelize = require(`sequelize`);
		const { ensureChannelPlatformUsernameColumns } = require(`../database/dbInit.js`);
		const store = createPendingSessionStore({ maxEntries: 10, ttlMs: 60_000 });
		store.set(`setup-1`, { setupMessageId: `msg-1` });
		const entries = [...store.entries()];
		assert(entries.length === 1 && entries[0][0] === `setup-1` && entries[0][1].setupMessageId === `msg-1`,
			`PendingSessionStore.entries() should return an iterable of [key, value] pairs.`);
		assert([...store.keys()].join(`,`) === `setup-1`, `PendingSessionStore.keys() should return active keys.`);
		store.clear();

		// Ensure reaction-role setup reaction scanning never throws on PendingSessionStore.
		const reactionCommandPath = require.resolve(`../commands/globalCommands/utility/reaction.js`);
		delete require.cache[reactionCommandPath];
		const reactionCommand = require(reactionCommandPath);
		const handled = await reactionCommand.handleSetupReaction(
			{ message: { guild: { id: `g1` }, id: `unrelated-msg` }, partial: false },
			{ bot: false, id: `user-1` },
			`add`,
		);
		assert(handled === false, `handleSetupReaction should safely return false for non-setup messages.`);

		// Verify startup migration adds twitchUsername and kickUsername on a legacy channels table.
		const dialectModule = require(`../database/sqlcipherSqlite3.js`);
		const tempDbDir = fs.mkdtempSync(path.join(os.tmpdir(), `hachi-channel-cols-`));
		const db = new Sequelize(`database`, ``, ``, {
			dialect: `sqlite`,
			dialectModule,
			logging: false,
			storage: path.join(tempDbDir, `legacy.sqlite`),
		});
		try {
			await db.query(`CREATE TABLE "channels" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "channelName" VARCHAR(255) NOT NULL, "guildId" VARCHAR(255) NOT NULL)`);
			await db.query(`INSERT INTO "channels" ("channelName", "guildId") VALUES ('legacy_streamer', 'guild-1')`);
			await ensureChannelPlatformUsernameColumns(db);
			const columns = await db.getQueryInterface().describeTable(`channels`);
			assert(columns.twitchUsername && columns.kickUsername,
				`ensureChannelPlatformUsernameColumns did not add twitchUsername and kickUsername.`);
			const [rows] = await db.query(`SELECT channelName, twitchUsername, kickUsername FROM "channels"`);
			assert(rows.length === 1 && rows[0].channelName === `legacy_streamer` &&
				rows[0].twitchUsername === null && rows[0].kickUsername === null,
			`ensureChannelPlatformUsernameColumns did not preserve existing channel rows.`);
		} finally {
			await db.close().catch(() => null);
			fs.rmSync(tempDbDir, { force: true, recursive: true });
		}
	});

	await test(`startup audit automatically applies lossless safe migrations with backup and skips destructive ones`, async () => {
		const Sequelize = require(`sequelize`);
		const { auditDatabaseStartup } = require(`../database/dbAudit.js`);
		const dialectModule = require(`../database/sqlcipherSqlite3.js`);
		const tempDbDir = fs.mkdtempSync(path.join(os.tmpdir(), `hachi-auto-migrate-`));
		const dbPath = path.join(tempDbDir, `startup.sqlite`);
		const db = new Sequelize(`database`, ``, ``, {
			dialect: `sqlite`,
			dialectModule,
			logging: false,
			storage: dbPath,
		});
		try {
			// Seed a legacy database with a servers row and an older channels table missing twitchUsername/kickUsername.
			await db.query(`CREATE TABLE "servers" ("guildId" VARCHAR(255) PRIMARY KEY)`);
			await db.query(`INSERT INTO "servers" ("guildId") VALUES ('guild-1')`);
			await db.query(
				`CREATE TABLE "channels" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, ` +
				`"channelName" VARCHAR(255) NOT NULL, "isSelf" TINYINT(1) NOT NULL DEFAULT 0, ` +
				`"twitchNotif" TINYINT(1) NOT NULL DEFAULT 1, "kickNotif" TINYINT(1) NOT NULL DEFAULT 0, ` +
				`"guildId" VARCHAR(255) NOT NULL)`,
			);
			await db.query(`INSERT INTO "channels" ("channelName", "guildId") VALUES ('streamer_one', 'guild-1')`);
			await db.close();

			const result = await auditDatabaseStartup({ autoMigrateSafe: true, dbPath });
			assert(result.ok && result.status === `ok` && result.backupPath && fs.existsSync(result.backupPath),
				`auditDatabaseStartup({ autoMigrateSafe: true }) did not apply safe migrations with a backup.`);

			// Verify existing row survived and new nullable columns were added.
			const verifyDb = new Sequelize(`database`, ``, ``, {
				dialect: `sqlite`,
				dialectModule,
				logging: false,
				storage: dbPath,
			});
			try {
				const [rows] = await verifyDb.query(`SELECT channelName, twitchUsername, kickUsername FROM "channels"`);
				assert(rows.length === 1 && rows[0].channelName === `streamer_one` &&
					rows[0].twitchUsername === null && rows[0].kickUsername === null,
				`Automatic safe startup migration lost channel data or missed new columns.`);

				// Simulate legacy duplicate open Modmail tickets from before the partial
				// unique index existed; automatic startup migration must refuse to touch them.
				await verifyDb.query(`DROP INDEX IF EXISTS "modmailTicketsOneOpenPerUser"`);
				await verifyDb.query(`INSERT INTO "modmailTickets" ("guildId", "ticketNumber", "openerId", "status", "openedAt") VALUES ('guild-1', 1, 'user-1', 'open', '2026-01-01T00:00:00Z')`);
				await verifyDb.query(`INSERT INTO "modmailTickets" ("guildId", "ticketNumber", "openerId", "status", "openedAt") VALUES ('guild-1', 2, 'user-1', 'open', '2026-01-02T00:00:00Z')`);
			} finally {
				await verifyDb.close().catch(() => null);
			}

			const blockedResult = await auditDatabaseStartup({ autoMigrateSafe: true, dbPath });
			assert(blockedResult.status === `error` && !blockedResult.backupPath,
				`auditDatabaseStartup({ autoMigrateSafe: true }) should not auto-migrate when errorIssues exist.`);
		} finally {
			await db.close().catch(() => null);
			fs.rmSync(tempDbDir, { force: true, recursive: true });
		}
	});
}

module.exports = { runSecurityReliabilityTests };
