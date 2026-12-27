// Smoke tests for project layout, package metadata, commands, events, and UI contracts.
const fs = require(`node:fs`);
const {
	assert,
	listFiles,
	projectRoot,
	readJson,
	relative,
	requireFresh,
	resolveProject,
	runGit,
	versionAtLeast,
	warn,
} = require(`./harness.js`);

let loadedCommands = null;

function packageNodeModulesPath(packageName) {
	return `node_modules/${packageName}`;
}

function assertLockPackage(lock, packageName) {
	const packagePath = packageNodeModulesPath(packageName);
	assert(lock.packages?.[packagePath], `package-lock.json is missing ${packagePath}.`);
}

function allLockedVersions(lock, packageName) {
	const suffix = `/node_modules/${packageName}`;
	const topLevel = packageNodeModulesPath(packageName);

	return Object.entries(lock.packages || {})
		.filter(([packagePath]) => packagePath === topLevel || packagePath.endsWith(suffix))
		.map(([packagePath, details]) => ({
			path: packagePath,
			version: details.version,
		}));
}

function validateCommandOptionJson(commandName, option, pathParts = []) {
	const optionPath = [...pathParts, option.name].filter(Boolean).join(` `);

	assert(option.name, `${commandName} has an option without a name.`);
	assert(/^[\p{Ll}\p{N}_-]{1,32}$/u.test(option.name), `${commandName} option ${optionPath} has an invalid name.`);
	assert(option.description, `${commandName} option ${optionPath} is missing a description.`);
	assert(option.description.length <= 100, `${commandName} option ${optionPath} description is longer than 100 characters.`);

	if (option.choices) {
		assert(Array.isArray(option.choices), `${commandName} option ${optionPath} choices should be an array.`);
		assert(option.choices.length <= 25, `${commandName} option ${optionPath} has more than 25 choices.`);

		for (const choice of option.choices) {
			assert(choice.name, `${commandName} option ${optionPath} has a choice without a name.`);
			assert(choice.name.length <= 100, `${commandName} option ${optionPath} choice ${choice.name} is longer than 100 characters.`);
			assert(choice.value !== undefined, `${commandName} option ${optionPath} choice ${choice.name} is missing a value.`);
		}
	}

	if (option.autocomplete) {
		assert(!option.choices?.length, `${commandName} option ${optionPath} uses autocomplete and static choices together.`);
	}

	if (option.options) {
		assert(Array.isArray(option.options), `${commandName} option ${optionPath} child options should be an array.`);
		assert(option.options.length <= 25, `${commandName} option ${optionPath} has more than 25 child options.`);

		for (const childOption of option.options) {
			validateCommandOptionJson(commandName, childOption, [...pathParts, option.name]);
		}
	}
}

function validateCommandJson(command, json) {
	assert(json.name, `${relative(command.filePath)} command JSON is missing name.`);
	assert(json.name.length <= 32, `${json.name} command name is longer than 32 characters.`);

	if (!json.type || json.type === 1) {
		assert(/^[\p{Ll}\p{N}_-]{1,32}$/u.test(json.name), `${json.name} is not a valid lowercase slash command name.`);
		assert(json.description, `${json.name} slash command is missing a description.`);
		assert(json.description.length <= 100, `${json.name} description is longer than 100 characters.`);
	}

	if (json.options) {
		assert(Array.isArray(json.options), `${json.name} options should be an array.`);
		assert(json.options.length <= 25, `${json.name} has more than 25 top-level options.`);

		for (const option of json.options) {
			validateCommandOptionJson(json.name, option);
		}
	}

	if (command.help?.entries) {
		for (const entry of command.help.entries) {
			assert(entry.command, `${json.name} has a help entry without command text.`);
			assert(entry.description, `${json.name} has a help entry without description.`);
		}
	}
}

function collectCommands() {
	const {
		getCommandData,
		getCommandFiles,
		loadCommand,
	} = requireFresh(`utils`, `commandLoader.js`);
	const commandFiles = getCommandFiles();

	assert(commandFiles.length > 0, `No command files were found.`);

	const commands = [];
	const namesByScope = new Map();

	for (const filePath of commandFiles) {
		const command = loadCommand(filePath, { fresh: true });
		const json = command.data.toJSON();
		const scopeKey = `${command.commandScope}:${json.name.toLowerCase()}`;

		assert(command.commandScope === `global` || command.commandScope === `guild`, `${relative(filePath)} has unknown command scope.`);
		assert(typeof command.execute === `function`, `${relative(filePath)} is missing execute().`);
		assert(!namesByScope.has(scopeKey), `Duplicate ${command.commandScope} command name: ${json.name}.`);

		validateCommandJson(command, json);
		namesByScope.set(scopeKey, filePath);
		commands.push({ command, filePath, json });
	}

	const globalData = getCommandData(`global`);
	const guildData = getCommandData(`guild`);
	const globalCount = commands.filter(({ command }) => command.commandScope === `global`).length;
	const guildCount = commands.filter(({ command }) => command.commandScope === `guild`).length;
	const messageContextNames = commands
		.filter(({ json }) => json.type === 3)
		.map(({ json }) => json.name)
		.sort();

	assert(globalData.length === globalCount, `Global command data count does not match loaded global command count.`);
	assert(guildData.length === guildCount, `Guild command data count does not match loaded guild command count.`);
	assert(
		messageContextNames.join(`|`) === `Convert to Reaction Roles|Edit Reaction Roles|Edit Rules`,
		`Unexpected message context command set: ${messageContextNames.join(`, `) || `none`}.`,
	);

	for (const data of globalData) {
		assert(Array.isArray(data.integration_types), `${data.name} global command is missing integration_types.`);
	}

	loadedCommands = commands;
}

async function validateSetupHubOrdering() {
	const { ButtonStyle, PermissionFlagsBits } = require(`discord.js`);
	const setup = requireFresh(`commands`, `globalCommands`, `setup`, `setup.js`);
	let replyPayload = null;

	await setup.execute({
		id: `smoke-setup-order`,
		guild: { id: `smoke-guild` },
		memberPermissions: { has: permission => permission === PermissionFlagsBits.ManageGuild },
		user: { id: `smoke-user` },
		reply(payload) {
			replyPayload = payload;
			return Promise.resolve();
		},
	});

	const fields = replyPayload?.embeds?.[0]?.data?.fields?.map(field => field.name) || [];
	const buttons = (replyPayload?.components || []).flatMap(row => row.components.map(button => button.data));
	const expectedOrder = [
		`Hachi Updates`,
		`Stream Notifications`,
		`Birthday Posts`,
		`Security Reporting`,
		`Raid Protection`,
		`Modmail`,
	];

	assert(fields.slice(0, 6).join(`|`) === expectedOrder.join(`|`), `/setup embed fields are not in the expected order.`);
	assert(buttons.map(button => button.label).join(`|`) === expectedOrder.join(`|`), `/setup buttons are not in the expected order.`);
	assert(buttons[0]?.style === ButtonStyle.Primary, `Hachi Updates should be the primary setup button.`);
	assert(buttons.slice(1).every(button => button.style === ButtonStyle.Secondary), `Non-primary setup buttons should use secondary style.`);
	let deniedPayload = null;
	await setup.execute({
		guild: { id: `smoke-guild` },
		memberPermissions: { has: () => false },
		reply: async payload => { deniedPayload = payload; },
	});
	assert(deniedPayload?.content?.includes(`Manage Server`) && !deniedPayload.embeds,
		`/setup allowed a member without Manage Server to open the administrative hub.`);
}

async function validateTwitchVerificationPanelPrivacyCopy() {
	const { panelPayload } = requireFresh(`utils`, `twitchVerificationPanels.js`);
	const payload = panelPayload();

	assert(payload.content.includes(`-# Hachi never sees your Twitch password`), `Twitch verification panel is missing Discord subtext privacy copy.`);
	assert(payload.content.includes(`does not store OAuth tokens from this verification`), `Twitch verification panel should explain OAuth token storage behavior.`);
	assert(payload.content.includes(`VIP for the connected channel`), `Twitch verification panel should describe VIP role linking.`);
	assert(!payload.content.includes(`Moderator`), `Twitch verification panel should not advertise Moderator role linking.`);
	assert(payload.components[0].components[0].data.custom_id === `twitch:verify`, `Managed Twitch verification panel should retain its restart-safe button ID.`);
}

async function validateVipOnlyTwitchRoleSync() {
	const { PermissionFlagsBits } = require(`discord.js`);
	const {
		BROADCASTER_SCOPES,
		cleanupLegacyModeratorRoles,
	} = requireFresh(`modules`, `twitchRoles.js`);
	const removedRoles = [];
	const legacyRole = {
		comparePositionTo: () => -1,
		id: `legacy-moderator-role`,
		managed: false,
	};
	const member = {
		roles: {
			cache: new Map([[legacyRole.id, legacyRole]]),
			remove: async (roleId, reason) => removedRoles.push({ reason, roleId }),
		},
	};
	const guild = {
		id: `vip-only-guild`,
		members: {
			fetch: async () => member,
			me: {
				permissions: { has: permission => permission === PermissionFlagsBits.ManageRoles },
				roles: { highest: {} },
			},
		},
		roles: { cache: new Map([[legacyRole.id, legacyRole]]) },
	};
	const config = {
		moderatorRoleId: legacyRole.id,
		async update(values) {
			Object.assign(this, values);
		},
	};
	const result = await cleanupLegacyModeratorRoles(guild, config, [{ discordUserId: `linked-member` }]);

	assert(BROADCASTER_SCOPES.join(` `) === `channel:read:vips`, `Twitch broadcaster authorization should request only the VIP scope.`);
	assert(result.complete && removedRoles.length === 1, `Legacy Twitch Moderator roles should be removed from linked members.`);
	assert(config.moderatorRoleId === null, `Legacy Twitch Moderator mapping should clear after successful cleanup.`);
	assert(removedRoles[0].reason === `Retiring Twitch Moderator role sync`, `Legacy role cleanup should use an auditable reason.`);
}

async function validateManagedTwitchVerificationPanelLifecycle() {
	const { PermissionFlagsBits } = require(`discord.js`);
	const { TwitchVerificationPanels } = require(resolveProject(`database`, `dbObjects.js`));
	const {
		removeVerificationPanel,
		repairVerificationPanel,
		sendVerificationPanelWarningToManager,
		setVerificationPanel,
	} = requireFresh(`utils`, `twitchVerificationPanels.js`);
	const originalFindByPk = TwitchVerificationPanels.findByPk;
	const originalUpsert = TwitchVerificationPanels.upsert;
	const lifecycle = [];
	const oldMessage = { delete: async () => lifecycle.push(`delete-old`) };
	let nextMessageId = 1;
	let panel = {
		channelId: `old-channel`,
		failureCode: null,
		guildId: `panel-guild`,
		lastRepairAt: null,
		messageId: `old-message`,
		async destroy() {
			lifecycle.push(`destroy-record`);
		},
		async update(values) {
			Object.assign(this, values);
		},
	};
	const permissions = { has: permission => [
		PermissionFlagsBits.ReadMessageHistory,
		PermissionFlagsBits.SendMessages,
		PermissionFlagsBits.ViewChannel,
	].includes(permission) };
	const channels = new Map();
	const makeChannel = (id, fetchedMessage = null) => ({
		id,
		isTextBased: () => true,
		messages: { fetch: async () => fetchedMessage },
		permissionsFor: () => permissions,
		async send(payload) {
			assert(payload.content.startsWith(`## Twitch Verification`), `Managed panel should use the canonical payload.`);
			return { id: `new-message-${nextMessageId++}` };
		},
	});
	channels.set(`old-channel`, makeChannel(`old-channel`, oldMessage));
	channels.set(`new-channel`, makeChannel(`new-channel`));
	const guild = {
		channels: { fetch: async id => channels.get(id) || null },
		id: `panel-guild`,
		members: { me: {} },
	};
	const client = { guilds: { cache: new Map([[guild.id, guild]]) } };

	try {
		TwitchVerificationPanels.findByPk = async () => panel;
		TwitchVerificationPanels.upsert = async values => {
			panel = { ...panel, ...values };
		};

		const movedMessage = await setVerificationPanel(guild, channels.get(`new-channel`));
		assert(movedMessage.id === `new-message-1`, `Moving a managed panel should create its replacement.`);
		assert(lifecycle[0] === `delete-old`, `Moving a managed panel should delete the old message only after replacement succeeds.`);
		assert(panel.channelId === `new-channel` && panel.messageId === movedMessage.id, `Moving a managed panel should store its replacement IDs.`);

		panel.update = async values => Object.assign(panel, values);
		panel.lastRepairAt = null;
		const repaired = await repairVerificationPanel(client, panel, { force: true });
		assert(repaired.repaired && panel.messageId === `new-message-2`, `Missing managed panel messages should be recreated and stored.`);

		let warningCount = 0;
		Object.assign(panel, {
			failureCode: `send-history`,
			warningCount: 0,
			warningLastSentAt: null,
			warningWindowStartedAt: null,
		});
		const managerInteraction = {
			deferred: true,
			async followUp(payload) {
				assert(payload.flags === 64, `Managed-panel warnings should be ephemeral.`);
				assert(payload.content.includes(`Send Messages, Read Message History`), `Managed-panel warnings should name missing permissions.`);
				warningCount += 1;
			},
			guildId: guild.id,
			isChatInputCommand: () => true,
			memberPermissions: { has: permission => permission === PermissionFlagsBits.ManageGuild },
		};
		const warningStart = new Date(`2026-08-16T12:00:00.000Z`);
		for (const minutes of [0, 5, 15, 30, 45]) {
			await sendVerificationPanelWarningToManager(
				managerInteraction,
				new Date(warningStart.getTime() + minutes * 60 * 1000),
			);
		}
		assert(warningCount === 3, `Managed-panel warnings should allow three reminders at least 15 minutes apart.`);
		await sendVerificationPanelWarningToManager(
			managerInteraction,
			new Date(warningStart.getTime() + 24 * 60 * 60 * 1000),
		);
		assert(warningCount === 4, `Managed-panel warning budget should refresh after 24 hours.`);

		channels.set(`new-channel`, {
			...makeChannel(`new-channel`),
			messages: { fetch: async () => { throw new Error(`temporary fetch failure`); } },
		});
		panel.destroy = async () => lifecycle.push(`destroy-record`);
		let removalFailed = false;
		try {
			await removeVerificationPanel(guild);
		} catch {
			removalFailed = true;
		}
		assert(removalFailed && panel.messageId === `new-message-2` && !lifecycle.includes(`destroy-record`),
			`A transient managed-panel fetch error retired its saved message ID.`);
		channels.set(`new-channel`, makeChannel(`new-channel`, {
			delete: async () => { throw new Error(`temporary delete failure`); },
		}));
		removalFailed = false;
		try {
			await removeVerificationPanel(guild);
		} catch {
			removalFailed = true;
		}
		assert(removalFailed && panel.messageId === `new-message-2` && !lifecycle.includes(`destroy-record`),
			`A transient managed-panel delete error retired its saved message ID.`);
		const removalMessage = { delete: async () => lifecycle.push(`delete-removed`) };
		channels.set(`new-channel`, makeChannel(`new-channel`, removalMessage));
		await removeVerificationPanel(guild);
		assert(
			lifecycle.slice(-2).join(`,`) === `delete-removed,destroy-record`,
			`Removing a managed panel should delete its message before retiring the saved ID.`,
		);
	} finally {
		TwitchVerificationPanels.findByPk = originalFindByPk;
		TwitchVerificationPanels.upsert = originalUpsert;
	}
}

async function validateAnnouncementChannelIdNormalization() {
	const announcements = requireFresh(`utils`, `announcements.js`);
	const { AnnouncementDeliveryProgress, Servers, sequelize } = require(resolveProject(`database`, `dbObjects.js`));
	const originalFindByPk = Servers.findByPk;
	const originalFindOne = Servers.findOne;
	const originalCreate = Servers.create;
	const originalDestroyProgress = AnnouncementDeliveryProgress.destroy;
	const originalTransaction = sequelize.transaction;
	const writes = [];
	const mutationOrder = [];

	try {
		sequelize.transaction = async (options, callback) => callback({});
		AnnouncementDeliveryProgress.destroy = async () => {
			mutationOrder.push(`checkpoint-deleted`);
			return 0;
		};
		Servers.findByPk = async guildId => {
			assert(typeof guildId === `string`, `Announcement guild lookup received a non-string guild ID.`);
			return null;
		};
		Servers.create = async values => {
			mutationOrder.push(`server-created`);
			writes.push(values);
			assert(typeof values.guildId === `string`, `Announcement settings create received a non-string guild ID.`);
			assert(typeof values.hachiAnnouncementChannelId === `string`, `Announcement settings create received a non-string channel ID.`);
			return values;
		};
		Servers.findOne = async options => {
			assert(typeof options.where.guildId === `string`, `Announcement settings read received a non-string guild ID.`);
			return {
				guildId: options.where.guildId,
				hachiAnnouncementChannelId: writes.at(-1)?.hachiAnnouncementChannelId || null,
				hachiAnnouncementLastId: null,
			};
		};

		const settings = await announcements.saveAnnouncementChannel(
			{ id: `smoke-guild-id` },
			{ id: `smoke-channel-id` },
		);

		assert(settings.guildId === `smoke-guild-id`, `Announcement settings did not normalize object-shaped guild ID.`);
		assert(settings.hachiAnnouncementChannelId === `smoke-channel-id`, `Announcement settings did not normalize object-shaped channel ID.`);
		assert(mutationOrder.join(`,`) === `checkpoint-deleted,server-created`,
			`Announcement channel ID changed before its delivery checkpoint was retired.`);
		assert(announcements.normalizeAnnouncementId(123456789n) === `123456789`, `Announcement ID normalization did not handle bigint IDs.`);
	} finally {
		Servers.findByPk = originalFindByPk;
		Servers.findOne = originalFindOne;
		Servers.create = originalCreate;
		AnnouncementDeliveryProgress.destroy = originalDestroyProgress;
		sequelize.transaction = originalTransaction;
	}
}

async function validateManagerAnnouncementWarnings() {
	const announcements = requireFresh(`utils`, `announcements.js`);
	const { PermissionFlagsBits } = require(`discord.js`);
	const { Servers } = require(resolveProject(`database`, `dbObjects.js`));
	const originalFindByPk = Servers.findByPk;
	let managerWarnings = 0;
	const server = {
		hachiAnnouncementChannelId: `updates-channel`,
		hachiAnnouncementWarningCount: 0,
		hachiAnnouncementWarningKey: `updates-channel:send`,
		hachiAnnouncementWarningLastSentAt: null,
		hachiAnnouncementWarningWindowStartedAt: null,
		async update(values) {
			Object.assign(this, values);
		},
	};

	try {
		Servers.findByPk = async guildId => {
			assert(guildId === `warning-guild`, `Manager warning looked up the wrong server.`);
			return server;
		};
		const managerInteraction = {
			deferred: true,
			async followUp(payload) {
				assert(payload.flags === 64, `Manager warning should be ephemeral.`);
				assert(payload.content.startsWith(`## Hachi updates need attention:`), `Manager warning should start with the attention header.`);
				assert(payload.content.includes(`**Missing permissions:** Send Messages`), `Manager warning should name missing permissions.`);
				managerWarnings += 1;
			},
			guildId: `warning-guild`,
			isChatInputCommand: () => true,
			memberPermissions: { has: permission => permission === PermissionFlagsBits.ManageGuild },
		};
		const warningStart = new Date(`2026-08-11T12:00:00.000Z`);

		await announcements.sendAnnouncementWarningToManager(managerInteraction, warningStart);
		await announcements.sendAnnouncementWarningToManager(managerInteraction, new Date(warningStart.getTime() + 5 * 60 * 1000));
		await announcements.sendAnnouncementWarningToManager(managerInteraction, new Date(warningStart.getTime() + 15 * 60 * 1000));
		await announcements.sendAnnouncementWarningToManager(managerInteraction, new Date(warningStart.getTime() + 30 * 60 * 1000));
		await announcements.sendAnnouncementWarningToManager(managerInteraction, new Date(warningStart.getTime() + 45 * 60 * 1000));
		assert(managerWarnings === 3, `Manager warnings should allow three reminders with at least 15 minutes between them.`);
		await announcements.sendAnnouncementWarningToManager(managerInteraction, new Date(warningStart.getTime() + 24 * 60 * 60 * 1000));
		assert(managerWarnings === 4, `Manager warning budget should refresh after 24 hours.`);

		const channelWithViewOnly = {
			isTextBased: () => true,
			permissionsFor: () => ({ has: permission => permission === PermissionFlagsBits.ViewChannel }),
			send: () => null,
		};
		const access = await announcements.checkAnnouncementChannelAccess({ members: { me: {} } }, channelWithViewOnly);
		assert(access.code === `send`, `Announcement access checks should identify a missing Send Messages permission.`);
	} finally {
		Servers.findByPk = originalFindByPk;
	}
}

async function validateExpiredInteractionHandling() {
	const logger = require(resolveProject(`utils`, `writeLog.js`));
	const { isInteractionResponseClosedError, isUnknownInteractionError } = requireFresh(`utils`, `interactionErrors.js`);
	const originalWarn = logger.warn;
	const originalError = logger.error;
	const warnings = [];
	const errors = [];

	const expiredInteraction = Object.assign(new Error(`Unknown interaction`), { code: 10062 });

	function createInteraction(commandName, execute, replyError = null) {
		const replies = [];

		return {
			interaction: {
				id: `${commandName}-interaction`,
				commandName,
				client: { commands: new Map([[commandName, { execute }]]) },
				deferred: false,
				isAutocomplete: () => false,
				isButton: () => false,
				isChannelSelectMenu: () => false,
				isChatInputCommand: () => true,
				isMessageContextMenuCommand: () => false,
				isModalSubmit: () => false,
				isRoleSelectMenu: () => false,
				isStringSelectMenu: () => false,
				replied: false,
				async reply() {
					replies.push(`reply`);
					if (replyError) {
						throw replyError;
					}
				},
				async followUp() {
					replies.push(`followUp`);
				},
			},
			replies,
		};
	}

	try {
		logger.warn = message => warnings.push(String(message));
		logger.error = message => errors.push(String(message));
		assert(isUnknownInteractionError(expiredInteraction) &&
			isInteractionResponseClosedError(expiredInteraction) &&
			isInteractionResponseClosedError({ code: 40060 }),
		`Interaction expiry errors were not classified as unrecoverable responses.`);

		const event = requireFresh(`events`, `eventsInteractionCreate.js`);
		const expiredCommand = createInteraction(`announce`, async () => {
			throw expiredInteraction;
		});
		await event.execute(expiredCommand.interaction);
		assert(errors.length === 0 && expiredCommand.replies.length === 0 &&
			warnings.some(message => message.includes(`expired before Hachi could respond`)),
		`An expired interaction still produced an error or a second response attempt.`);

		const failedReply = createInteraction(`announce`, async () => {
			throw new Error(`broadcast failed`);
		}, expiredInteraction);
		await event.execute(failedReply.interaction);
		assert(errors.length === 1 && errors[0] === `Error executing announce` &&
			failedReply.replies.join(`,`) === `reply` &&
			warnings.some(message => message.includes(`no longer available`)),
		`A failed error response to an expired interaction produced cascading error logs.`);

		const announce = requireFresh(`commands`, `globalCommands`, `admin`, `announce.js`);
		const deliveredMessages = [];
		await announce.deliverResultMessages({
			async editReply(payload) {
				deliveredMessages.push(payload.content);
			},
			async followUp(payload) {
				assert(payload.flags === 64, `Follow-up result messages should stay ephemeral.`);
				deliveredMessages.push(payload.content);
			},
		}, [`first`, `second`]);
		assert(deliveredMessages.join(`,`) === `first,second`,
			`Announcement result summaries did not use editReply and followUp.`);

		const expiredResultInteraction = {
			async editReply() {
				throw expiredInteraction;
			},
			async followUp() {
				assert(false, `Expired announcement results should not attempt follow-ups.`);
			},
		};
		const warningCountBeforeResults = warnings.length;
		const errorCountBeforeResults = errors.length;
		await announce.deliverResultMessages(expiredResultInteraction, [`summary`]);
		assert(errors.length === errorCountBeforeResults &&
			warnings.slice(warningCountBeforeResults).some(message => message.includes(`Patch-note broadcast completed`)),
		`An expired announce interaction was reported as a broadcast failure.`);
	} finally {
		logger.warn = originalWarn;
		logger.error = originalError;
	}
}

async function validateRaidAuditExplicitAllowFiltering() {
	const { ChannelType, PermissionFlagsBits, PermissionsBitField } = require(`discord.js`);
	const raidProtection = requireFresh(`utils`, `raidProtection.js`);
	const allPermissions = Object.values(PermissionFlagsBits);
	const usableChannelPermissions = new PermissionsBitField([
		PermissionFlagsBits.ViewChannel,
		PermissionFlagsBits.SendMessages,
		PermissionFlagsBits.EmbedLinks,
		PermissionFlagsBits.ManageRoles,
	]);

	function makeRole({ id, managed = false, name, permissions = [], position = 1, tags = {} }) {
		return {
			id,
			managed,
			name,
			permissions: new PermissionsBitField(permissions),
			position,
			tags,
			comparePositionTo(otherRole) {
				return this.position - (otherRole?.position || 0);
			},
		};
	}

	function makeOverwrite(id, allow = [], deny = []) {
		return {
			allow: new PermissionsBitField(allow),
			deny: new PermissionsBitField(deny),
			id,
		};
	}

	const roles = new Map();
	const guild = {
		id: `smoke-guild`,
		members: {
			cache: new Map(),
			fetchMe: () => Promise.resolve(guild.members.me),
			me: null,
		},
		roles: {
			cache: roles,
			fetch: () => Promise.resolve(roles),
		},
		channels: {
			cache: new Map(),
			fetch: channelId => Promise.resolve(channelId ? guild.channels.cache.get(channelId) : guild.channels.cache),
		},
	};
	const everyoneRole = makeRole({ id: guild.id, name: `@everyone`, position: 0 });
	const quarantineRole = makeRole({ id: `quarantine`, name: `Quarantine`, position: 1 });
	const memberRole = makeRole({
		id: `member`,
		name: `Member`,
		permissions: [PermissionFlagsBits.Connect],
		position: 2,
	});
	const officerRole = makeRole({ id: `officers`, name: `Officers`, position: 3 });
	const hachiRole = makeRole({
		id: `hachi`,
		managed: true,
		name: `Hachi`,
		permissions: [PermissionFlagsBits.ManageRoles],
		position: 10,
		tags: { botId: `hachi-bot` },
	});

	for (const role of [everyoneRole, quarantineRole, memberRole, officerRole, hachiRole]) {
		roles.set(role.id, role);
	}

	guild.members.me = {
		id: `hachi-bot`,
		permissions: new PermissionsBitField([
			PermissionFlagsBits.ManageRoles,
			PermissionFlagsBits.ManageMessages,
			PermissionFlagsBits.ModerateMembers,
		]),
		roles: {
			cache: new Map([[hachiRole.id, hachiRole]]),
			highest: hachiRole,
		},
	};

	function makeChannel({ id, name, overwrites, type = ChannelType.GuildText }) {
		return {
			guild,
			id,
			name,
			parentId: null,
			permissionOverwrites: { cache: new Map(overwrites.map(overwrite => [overwrite.id, overwrite])) },
			permissionsFor: () => usableChannelPermissions,
			permissionsLocked: true,
			send: () => Promise.resolve(),
			type,
		};
	}

	const quarantineDeny = makeOverwrite(quarantineRole.id, [], allPermissions);
	const partialQuarantineDeny = makeOverwrite(quarantineRole.id, [], [PermissionFlagsBits.ViewChannel]);
	const channels = [
		makeChannel({
			id: `alert`,
			name: `raid-alerts`,
			overwrites: [quarantineDeny],
		}),
		makeChannel({
			id: `report`,
			name: `raid-reports`,
			overwrites: [quarantineDeny],
		}),
		makeChannel({
			id: `voice`,
			name: `voice-lobby`,
			overwrites: [
				quarantineDeny,
				makeOverwrite(hachiRole.id, [PermissionFlagsBits.ManageRoles]),
				makeOverwrite(memberRole.id, [PermissionFlagsBits.Connect]),
			],
			type: ChannelType.GuildVoice,
		}),
		makeChannel({
			id: `staff`,
			name: `staff-chat`,
			overwrites: [
				quarantineDeny,
				makeOverwrite(officerRole.id, [PermissionFlagsBits.SendMessages]),
			],
		}),
		makeChannel({
			id: `limited`,
			name: `limited-chat`,
			overwrites: [partialQuarantineDeny],
		}),
	];

	for (const channel of channels) {
		guild.channels.cache.set(channel.id, channel);
	}

	const audit = await raidProtection.auditRaidConfiguration(guild, {
		...raidProtection.getDefaultRaidConfig(guild.id),
		alertChannelId: `alert`,
		enabled: true,
		quarantineRoleId: quarantineRole.id,
		reportChannelId: `report`,
	});
	const warningText = audit.warnings
		.map(issue => `${issue.message} ${issue.detail || ``}`)
		.join(`\n`);

	assert(warningText.includes(`Explicit channel/category allow permissions: Send Messages (1).`), `Raid audit should report risky channel overwrite allows.`);
	assert(warningText.includes(`\`Officers\` (1)`), `Raid audit should report the role with the risky overwrite.`);
	assert(warningText.includes(`cannot apply full quarantine denies`), `Raid audit should report broad Manage Roles without explicit Manage Permissions as limited for full-deny sync.`);
	assert(warningText.includes(`grant Hachi Administrator`), `Raid audit should mention Administrator as the easiest full-deny sync option.`);
	assert(warningText.includes(`Manage Permissions allows for Hachi on affected categories/channels`), `Raid audit should mention category/channel Manage Permissions exceptions.`);
	assert(warningText.includes(`limited-chat`), `Raid audit should include a sample location for full-deny sync limits.`);
	assert(!warningText.includes(`\`Hachi\``), `Raid audit should not warn against Hachi's own role overwrites.`);
	assert(!warningText.includes(`Connect`), `Raid audit should not report ordinary voice Connect access as a risky explicit allow.`);
}

function assertComponentHandlersAreRoutable() {
	assert(loadedCommands, `Commands must be loaded before component handler checks run.`);

	for (const { command, filePath, json } of loadedCommands) {
		if (typeof command.handleComponent !== `function`) {
			continue;
		}

		const source = fs.readFileSync(filePath, `utf8`);
		const prefixPatterns = [
			`\`${json.name}:`,
			`'${json.name}:`,
			`"${json.name}:`,
		];

		assert(
			prefixPatterns.some(pattern => source.includes(pattern)),
			`${relative(filePath)} has handleComponent() but no obvious ${json.name}: customId prefix.`,
		);
	}
}

function assertHelpCatalogBuilds() {
	assert(loadedCommands, `Commands must be loaded before help catalog checks run.`);

	const { buildHelpCatalog, filterCatalogForMember } = requireFresh(`utils`, `helpCatalog.js`);
	const { getConfiguredGuildIds } = requireFresh(`utils`, `configValues.js`);
	const { PermissionsBitField } = require(`discord.js`);
	const commandMap = new Map();
	const guildIds = getConfiguredGuildIds(readJson(`config`, `config.json`));

	for (const { command, json } of loadedCommands) {
		commandMap.set(json.name, command);
	}

	const catalog = buildHelpCatalog(commandMap, { guildId: guildIds[0] || null });

	assert(catalog.length > 0, `Help catalog was empty.`);
	assert(catalog.some(category => category.id === `streams`), `Help catalog is missing streams category.`);
	assert(catalog.some(category => category.id === `raid`), `Help catalog is missing raid category.`);

	const filtered = filterCatalogForMember(catalog, new PermissionsBitField(PermissionsBitField.Flags.Administrator));
	assert(filtered.length === catalog.length, `Administrator help catalog should include all categories.`);
}

function validateHachiCommandSurfaces() {
	assert(loadedCommands, `Commands must be loaded before command surface checks run.`);

	const { buildHelpCatalog } = requireFresh(`utils`, `helpCatalog.js`);
	const commandMap = new Map();

	for (const { command, filePath, json } of loadedCommands) {
		commandMap.set(json.name, command);

		assert(command.execute.constructor.name === `AsyncFunction`, `${relative(filePath)} execute() should be async.`);

		for (const optionalHandler of [`autocomplete`, `handleComponent`, `handleModalSubmit`]) {
			if (command[optionalHandler] !== undefined) {
				assert(typeof command[optionalHandler] === `function`, `${relative(filePath)} ${optionalHandler} should be a function when exported.`);
				assert(command[optionalHandler].constructor.name === `AsyncFunction`, `${relative(filePath)} ${optionalHandler} should be async.`);
			}
		}

		if (!command.help?.hidden) {
			assert(command.help, `${relative(filePath)} should provide help metadata or explicitly hide itself.`);
			assert(command.help.category || command.commandScope === `guild`, `${relative(filePath)} help metadata is missing a category.`);
		}
	}

	const catalog = buildHelpCatalog(commandMap, { guildId: null });
	const catalogEntries = catalog.flatMap(category => category.entries.map(entry => entry.command));

	for (const { command, filePath, json } of loadedCommands) {
		if (command.commandScope !== `global` || command.help?.hidden) {
			continue;
		}

		const commandPrefix = json.type && json.type !== 1 ? json.name : `/${json.name}`;

		assert(
			catalogEntries.some(entry => entry === commandPrefix || entry.startsWith(`${commandPrefix} `)),
			`${relative(filePath)} is not represented in the help catalog.`,
		);
	}

	const raidCommand = commandMap.get(`raid`);
	const longSyncErrors = Array.from({ length: 40 }, (_, index) =>
		`category raid-sync-${index}: full quarantine sync needs Administrator or an explicit Manage Permissions allow.`,
	);
	const syncErrorField = raidCommand.formatSyncErrorField(longSyncErrors);

	assert(syncErrorField.length <= 1024, `Raid sync error embed field should stay within Discord's field limit.`);
	assert(syncErrorField.includes(`...and`), `Raid sync error embed field should summarize omitted errors.`);
}

function validateEventFiles() {
	const eventFiles = listFiles(resolveProject(`events`), filePath => filePath.endsWith(`.js`));

	assert(eventFiles.length > 0, `No event files were found.`);

	const eventNames = new Set();

	for (const filePath of eventFiles) {
		const event = requireFresh(relative(filePath));

		assert(event.name, `${relative(filePath)} is missing event name.`);
		assert(typeof event.execute === `function`, `${relative(filePath)} is missing execute().`);
		assert(event.execute.constructor.name === `AsyncFunction`, `${relative(filePath)} execute() should be async.`);

		if (event.once !== undefined) {
			assert(typeof event.once === `boolean`, `${relative(filePath)} once should be a boolean when provided.`);
		}

		if (relative(filePath) === `events/ready.js`) {
			assert(typeof event.reconcileServerRows === `function`, `events/ready.js is missing server-row reconciliation.`);
		}

		assert(!eventNames.has(event.name), `Duplicate event handler name: ${event.name}.`);
		eventNames.add(event.name);
	}
}

function validatePackageMetadata() {
	const pkg = readJson(`package.json`);
	const lock = readJson(`package-lock.json`);
	const rootPackage = lock.packages?.[``];

	assert(pkg.name === `Hachi`, `package.json name should be Hachi.`);
	assert(pkg.version === lock.version, `package.json and package-lock.json versions do not match.`);
	assert(rootPackage?.version === pkg.version, `package-lock root package version does not match package.json.`);
	assert(pkg.type === `commonjs`, `package type should be commonjs.`);
	assert(fs.existsSync(resolveProject(pkg.main)), `package main file does not exist: ${pkg.main}.`);
	assert(pkg.scripts?.check === `node scripts/syntaxCheck.js`, `package.json is missing the check script.`);
	assert(pkg.scripts?.smoke === `node scripts/smokeTest.js`, `package.json is missing the smoke script.`);
	assert(versionAtLeast(process.version, pkg.engines.node), `Node ${process.version} does not satisfy ${pkg.engines.node}.`);

	for (const packageName of Object.keys(pkg.dependencies || {})) {
		assertLockPackage(lock, packageName);
	}

	for (const packageName of Object.keys(pkg.devDependencies || {})) {
		assertLockPackage(lock, packageName);
	}

	for (const { path: packagePath, version } of allLockedVersions(lock, `undici`)) {
		assert(versionAtLeast(version, `6.27.0`), `${packagePath} is locked to vulnerable undici ${version}.`);
	}

	for (const { path: packagePath, version } of allLockedVersions(lock, `js-yaml`)) {
		assert(versionAtLeast(version, `4.2.0`), `${packagePath} is locked to vulnerable js-yaml ${version}.`);
	}
}

function validateProjectFiles() {
	const requiredFiles = [
		`CHANGELOG.md`,
		`.github/workflows/ci.yml`,
		`.github/workflows/release-hachi.yml`,
		`README.md`,
		`blank.env`,
		`config/blank.json`,
		`config/configCheck.js`,
		`database/dbAudit.js`,
		`database/dbInit.js`,
		`database/models/streamPollHealth.js`,
		`docs/_config.yml`,
		`docs/patch-notes.md`,
		`scripts/releaseCheck.js`,
		`scripts/validateReleaseMetadata.js`,
		`docs/privacy-policy.md`,
		`docs/terms-of-service.md`,
		`events/guildDelete.js`,
		`events/ready.js`,
		`index.js`,
		`modules/streamPollSupervisor.js`,
		`scripts/syntaxCheck.js`,
	];

	for (const file of requiredFiles) {
		assert(fs.existsSync(resolveProject(file)), `Missing required project file: ${file}.`);
	}

	assert(fs.existsSync(resolveProject(`commands`, `globalCommands`)), `Missing global command directory.`);
	assert(fs.existsSync(resolveProject(`commands`, `guildCommands`)), `Missing guild command directory.`);
	assert(fs.existsSync(resolveProject(`commands`, `globalCommands`, `utility`, `twitch.js`)), `Missing /twitch command file.`);
	assert(!fs.existsSync(resolveProject(`commands`, `globalCommands`, `utility`, `twitchroles.js`)), `Old twitchroles command file still exists.`);

	const docsIndex = fs.readFileSync(resolveProject(`docs`, `index.md`), `utf8`);
	const patchNotes = fs.readFileSync(resolveProject(`docs`, `patch-notes.md`), `utf8`);
	const releaseCheck = fs.readFileSync(resolveProject(`scripts`, `releaseCheck.js`), `utf8`);
	const pagesConfig = fs.readFileSync(resolveProject(`docs`, `_config.yml`), `utf8`);
	const ciWorkflow = fs.readFileSync(resolveProject(`.github`, `workflows`, `ci.yml`), `utf8`);
	const hachiReleaseWorkflow = fs.readFileSync(resolveProject(`.github`, `workflows`, `release-hachi.yml`), `utf8`);
	const currentReleaseTag = `hachi-v${readJson(`package.json`).version}`;
	requireFresh(`scripts`, `validateReleaseMetadata.js`).validateReleaseMetadata(currentReleaseTag, projectRoot);
	assert(readJson(`package.json`).scripts?.[`release:check`] === `node scripts/releaseCheck.js`, `package.json should expose the release preparation check.`);
	assert(releaseCheck.includes("branch === `main`"), `Release preparation should refuse to run on main.`);
	assert(!/^## Hachi$/mu.test(patchNotes), `docs/patch-notes.md should not embed redundant Hachi product sections.`);
	assert(!/^## HachiGen$/mu.test(patchNotes), `docs/patch-notes.md should not embed HachiGen release sections.`);
	assert(docsIndex.includes(`https://github.com/FearlessKenji/Hachi/blob/main/CHANGELOG.md`), `docs/index.md should link to the root changelog.`);
	assert(docsIndex.includes(`patch-notes.html`), `docs/index.md should link to user-facing patch notes.`);
	assert(pagesConfig.includes(`theme: jekyll-theme-midnight`), `docs/_config.yml should use the Midnight GitHub Pages theme.`);
	assert(hachiReleaseWorkflow.includes(`branches:`) && hachiReleaseWorkflow.includes(`main`), `Hachi release workflow should run when main changes.`);
	assert(ciWorkflow.includes(`name: check`) && ciWorkflow.includes(`npm run check`), `Hachi CI should run the syntax check job.`);
	assert(hachiReleaseWorkflow.includes(`"hachi-v*"`) &&
		hachiReleaseWorkflow.includes(`node scripts/validateReleaseMetadata.js $tag`),
	`Hachi release workflow should validate hachi-v* tags against package metadata.`);
	assert(hachiReleaseWorkflow.includes(`release_title=Hachi v$version`), `Hachi release workflow should title releases as Hachi vX.X.X.`);
	assert(!hachiReleaseWorkflow.includes(`HachiGen.exe`), `Hachi release workflow should not upload HachiGen.exe.`);
}

function validateBlankConfig() {
	const { CronTime } = require(`cron`);
	const blankConfig = readJson(`config`, `blank.json`);
	const requiredFields = [
		`botOwners`,
		`guildIds`,
		`twitchCron`,
		`kickCron`,
		`birthdayCron`,
		`statusCron`,
		`authCron`,
	];

	for (const field of requiredFields) {
		assert(blankConfig[field], `config/blank.json is missing ${field}.`);
	}

	assert(Array.isArray(blankConfig.botOwners), `config/blank.json botOwners should be an array.`);
	assert(Array.isArray(blankConfig.guildIds), `config/blank.json guildIds should be an array.`);

	for (const cronField of requiredFields.filter(field => field.endsWith(`Cron`))) {
		new CronTime(blankConfig[cronField]);
	}
}

function validateRuntimeDependencies() {
	const dependencies = [
		`better-sqlite3-multiple-ciphers`,
		`cron`,
		`discord.js`,
		`dotenv`,
		`he`,
		`luxon`,
		`sequelize`,
		`tar`,
		`ws`,
	];

	for (const dependency of dependencies) {
		require(dependency);
	}
}

function validateGitHygiene() {
	const nodeModulesResult = runGit([`ls-files`, `node_modules`]);

	if (nodeModulesResult.error) {
		warn(`git is unavailable; skipped tracked generated-file checks.`);
		return;
	}

	assert(nodeModulesResult.status === 0, `git ls-files failed: ${nodeModulesResult.stderr}`);
	assert(nodeModulesResult.stdout.trim() === ``, `node_modules files are tracked by git.`);

	const hachiGenResult = runGit([`ls-files`, `HachiGen.exe`]);

	assert(hachiGenResult.status === 0, `git ls-files failed: ${hachiGenResult.stderr}`);

	if (hachiGenResult.stdout.trim() !== ``) {
		const hachiGenStatus = runGit([`status`, `--short`, `--`, `HachiGen.exe`]);

		assert(hachiGenStatus.status === 0, `git status failed: ${hachiGenStatus.stderr}`);
		assert(
			hachiGenStatus.stdout.trim().startsWith(`D`),
			`HachiGen.exe should be a release artifact, not a tracked repository file.`,
		);
	}
}

module.exports = {
	assertComponentHandlersAreRoutable,
	assertHelpCatalogBuilds,
	collectCommands,
	validateAnnouncementChannelIdNormalization,
	validateBlankConfig,
	validateEventFiles,
	validateExpiredInteractionHandling,
	validateGitHygiene,
	validateHachiCommandSurfaces,
	validateManagedTwitchVerificationPanelLifecycle,
	validateManagerAnnouncementWarnings,
	validatePackageMetadata,
	validateProjectFiles,
	validateRaidAuditExplicitAllowFiltering,
	validateRuntimeDependencies,
	validateSetupHubOrdering,
	validateTwitchVerificationPanelPrivacyCopy,
	validateVipOnlyTwitchRoleSync,
};
