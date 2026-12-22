// /twitch command group.
// Component routing uses the persistent twitch:verify button prefix.
//
// Handles Twitch account verification and broadcaster role-sync setup. The
// command starts device-code flows, saves role mappings, posts verification
// panels, and triggers manual syncs.
const {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	ChannelType,
	InteractionContextType,
	MessageFlags,
	PermissionFlagsBits,
	SlashCommandBuilder,
} = require(`discord.js`);
const {
	Servers,
	TwitchRoleConfigs,
	TwitchRoleLinks,
	TwitchVerificationPanels,
} = require(`../../../database/dbObjects.js`);
const {
	BROADCASTER_SCOPES,
	MEMBER_SCOPES,
	canManageTwitchRoleSync,
	revokeToken,
	saveBroadcasterAuthorization,
	saveMemberLink,
	startDeviceAuthorization,
	syncGuildTwitchRoles,
	syncMemberTwitchRoles,
	validateToken,
	waitForDeviceAuthorization,
} = require(`../../../modules/twitchRoles.js`);
const { roleIsAssignable } = require(`../../../utils/reactionRoles.js`);
const {
	removeVerificationPanel,
	repairVerificationPanel,
	setVerificationPanel,
} = require(`../../../utils/twitchVerificationPanels.js`);
const { error: logError, warn } = require(`../../../utils/writeLog.js`);
const TWITCH_VERIFY_CUSTOM_ID = `twitch:verify`;
const MEMBER_VERIFY_COOLDOWN_MS = 15 * 1000;
const pendingBroadcasterConnections = new Map();
const pendingMemberVerifications = new Map();
const memberVerifyCooldowns = new Map();
const broadcasterSaveOperations = new Map();

// Formatting helpers keep the status panel focused on setup state rather than
// leaking raw database nulls or provider IDs into user-facing text.
function formatRole(id) {
	return id ? `<@&${id}>` : `Not set`;
}

function formatBroadcaster(config) {
	if (!config?.broadcasterTwitchUserId) {
		return `Not connected`;
	}

	return `${config.broadcasterDisplayName || config.broadcasterLogin || config.broadcasterTwitchUserId} (${config.broadcasterTwitchUserId})`;
}

function formatLastSync(config) {
	if (!config?.lastSyncAt) {
		return `Never`;
	}

	return `<t:${Math.floor(new Date(config.lastSyncAt).getTime() / 1000)}:R>`;
}

function buildOpenTwitchComponents(device) {
	return [
		new ActionRowBuilder().addComponents(
			new ButtonBuilder()
				.setLabel(`Open Twitch`)
				.setStyle(ButtonStyle.Link)
				.setURL(device.verification_uri),
		),
	];
}

function buildDeviceContent(title, device) {
	return `${title}
Open Twitch and approve Hachi.

Activation code: \`${device.user_code}\`

This request expires in about ${Math.floor((Number(device.expires_in) || 0) / 60)} minutes.`;
}

async function safeFollowUp(interaction, payload) {
	try {
		await interaction.followUp({
			flags: MessageFlags.Ephemeral,
			...payload,
		});
	} catch (err) {
		warn(`Failed to send Twitch role verification follow-up: ${err.message}`);
	}
}

// The device-code flow is asynchronous after Discord receives the initial reply.
// This helper waits in the background and reports completion/failure with a
// follow-up instead of holding the interaction open.
function startPollingDeviceFlow(interaction, device, scopes, handler, { signal = null } = {}) {
	return waitForDeviceAuthorization(device, scopes, { signal })
		.then(token => handler(token))
		.catch(err => {
			if (err?.name === `AbortError` || signal?.aborted) {
				return;
			}
			return safeFollowUp(interaction, {
				content: `Twitch authorization did not finish: ${err.message}`,
			});
		});
}

async function revokeSupersededTokens(token) {
	if (!token) {
		return;
	}
	await Promise.allSettled([
		revokeToken(token.access_token),
		revokeToken(token.refresh_token),
	]);
}

async function startBroadcasterConnect(interaction) {
	if (!canManageTwitchRoleSync(interaction, PermissionFlagsBits.ManageGuild)) {
		await interaction.reply({
			content: `You need Manage Server to connect the Twitch broadcaster for this server.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	await interaction.deferReply({ flags: MessageFlags.Ephemeral });

	const guildId = interaction.guild.id;
	const connectionAttemptId = interaction.id;
	// Cancel any previous polling loop for this guild before starting a new one.
	const previousAttempt = pendingBroadcasterConnections.get(guildId);
	previousAttempt?.controller?.abort();
	const controller = new globalThis.AbortController();
	pendingBroadcasterConnections.set(guildId, { controller, id: connectionAttemptId });
	let device;
	try {
		device = await startDeviceAuthorization(BROADCASTER_SCOPES);
		await interaction.editReply({
			content: buildDeviceContent(`## Connect Twitch Broadcaster`, device),
			components: buildOpenTwitchComponents(device),
		});
	} catch (err) {
		if (pendingBroadcasterConnections.get(guildId)?.id === connectionAttemptId) {
			pendingBroadcasterConnections.delete(guildId);
		}
		throw err;
	}

	void startPollingDeviceFlow(interaction, device, BROADCASTER_SCOPES, async (token) => {
		const validation = await validateToken(token.access_token);
		// Serializing saves prevents an older request from finishing after a
		// newer connection and overwriting its broadcaster credentials.
		const previousSave = broadcasterSaveOperations.get(guildId);
		if (previousSave) {
			await previousSave.catch(() => null);
		}
		if (pendingBroadcasterConnections.get(guildId)?.id !== connectionAttemptId) {
			await revokeSupersededTokens(token);
			throw new Error(`A newer Twitch broadcaster connection replaced this request.`);
		}

		// Device approval can take minutes. Refresh roles and membership from
		// Discord before persisting a broadcaster token.
		const currentGuild = await interaction.client.guilds.fetch(guildId);
		await currentGuild.roles.fetch();
		const currentMember = await currentGuild.members.fetch({ user: interaction.user.id, force: true });
		if (!currentMember.permissions.has(PermissionFlagsBits.ManageGuild) &&
			!currentMember.permissions.has(PermissionFlagsBits.Administrator)) {
			await revokeSupersededTokens(token);
			throw new Error(`You need Manage Server to finish connecting the Twitch broadcaster.`);
		}
		if (pendingBroadcasterConnections.get(guildId)?.id !== connectionAttemptId) {
			await revokeSupersededTokens(token);
			throw new Error(`A newer Twitch broadcaster connection replaced this request.`);
		}

		const saveOperation = saveBroadcasterAuthorization({
			guildId,
			requestedBy: interaction.user.id,
			token,
			validation,
		});
		broadcasterSaveOperations.set(guildId, saveOperation);
		let config;
		try {
			config = await saveOperation;
		} finally {
			if (broadcasterSaveOperations.get(guildId) === saveOperation) {
				broadcasterSaveOperations.delete(guildId);
			}
		}
		if (pendingBroadcasterConnections.get(guildId)?.id !== connectionAttemptId) {
			await revokeSupersededTokens(token);
			throw new Error(`This Twitch broadcaster connection was superseded or disconnected.`);
		}

		interaction.client.twitchRoleEventSub?.restart();

		const syncResult = await syncGuildTwitchRoles(interaction.client, guildId);
		const syncLine = syncResult.reason ?
			`Role sync skipped: ${syncResult.reason}` :
			`Role sync complete.`;

		await safeFollowUp(interaction, {
			content: `Connected Twitch broadcaster **${config.broadcasterLogin}** to this server.\n${syncLine}`,
		});
	}, { signal: controller.signal }).finally(() => {
		if (pendingBroadcasterConnections.get(guildId)?.id === connectionAttemptId) {
			pendingBroadcasterConnections.delete(guildId);
		}
	});
}

async function startMemberVerification(interaction) {
	const verifyKey = `${interaction.guild.id}:${interaction.user.id}`;
	const now = Date.now();
	for (const [key, expiresAt] of memberVerifyCooldowns) {
		if (now >= expiresAt) {
			memberVerifyCooldowns.delete(key);
		}
	}

	const cooldownEndsAt = memberVerifyCooldowns.get(verifyKey) || 0;
	if (now < cooldownEndsAt) {
		const seconds = Math.max(1, Math.ceil((cooldownEndsAt - now) / 1000));
		await interaction.reply({
			content: `Please wait ${seconds} second(s) before requesting another Twitch verification code.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	memberVerifyCooldowns.set(verifyKey, now + MEMBER_VERIFY_COOLDOWN_MS);
	await interaction.deferReply({ flags: MessageFlags.Ephemeral });

	// Cancel any earlier in-flight verification poll for this member so clicking
	// repeatedly cannot stack unbounded OAuth polling loops.
	const previousAttempt = pendingMemberVerifications.get(verifyKey);
	previousAttempt?.controller?.abort();
	const controller = new globalThis.AbortController();
	const attemptId = interaction.id;
	pendingMemberVerifications.set(verifyKey, { controller, id: attemptId });

	let device;
	try {
		device = await startDeviceAuthorization(MEMBER_SCOPES);

		await interaction.editReply({
			content: buildDeviceContent(`## Verify Twitch Account`, device),
			components: buildOpenTwitchComponents(device),
		});
	} catch (err) {
		if (pendingMemberVerifications.get(verifyKey)?.id === attemptId) {
			pendingMemberVerifications.delete(verifyKey);
		}
		throw err;
	}

	void startPollingDeviceFlow(interaction, device, MEMBER_SCOPES, async (token) => {
		const validation = await validateToken(token.access_token);
		const link = await saveMemberLink({
			guildId: interaction.guild.id,
			discordUserId: interaction.user.id,
			validation,
		});

		await revokeSupersededTokens(token);

		const syncResult = await syncMemberTwitchRoles(interaction.client, interaction.guild.id, interaction.user.id);
		const syncLine = syncResult.reason ?
			`Role sync skipped: ${syncResult.reason}` :
			`Role sync complete.`;

		await safeFollowUp(interaction, {
			content: `Verified Twitch account **${link.twitchLogin}** for this server.\n${syncLine}`,
		});
	}, { signal: controller.signal }).finally(() => {
		if (pendingMemberVerifications.get(verifyKey)?.id === attemptId) {
			pendingMemberVerifications.delete(verifyKey);
		}
	});
}

async function ensureRoleIsAssignable(interaction, role, label) {
	if (!role) {
		return;
	}

	await interaction.guild.roles.fetch().catch(() => null);
	await interaction.guild.members.fetchMe().catch(() => null);

	if (!roleIsAssignable(interaction.guild, role, interaction.member)) {
		throw new Error(`${label} role ${role} is not assignable. Move Hachi above it and make sure Hachi has Manage Roles.`);
	}
}

async function setRoleMappings(interaction) {
	if (!canManageTwitchRoleSync(interaction, PermissionFlagsBits.ManageGuild) ||
		!canManageTwitchRoleSync(interaction, PermissionFlagsBits.ManageRoles)) {
		await interaction.reply({
			content: `You need both Manage Server and Manage Roles to configure Twitch role mappings.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	const vipRole = interaction.options.getRole(`vip`);
	if (!vipRole) {
		await interaction.reply({
			content: `Choose at least one Discord role to map.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	await interaction.deferReply({ flags: MessageFlags.Ephemeral });

	const existing = await TwitchRoleConfigs.findByPk(interaction.guild.id);
	const nextVipRoleId = vipRole?.id || existing?.vipRoleId || null;

	try {
		await ensureRoleIsAssignable(interaction, vipRole, `VIP`);
	} catch (err) {
		await interaction.editReply({ content: err.message });
		return;
	}

	await Servers.upsert({ guildId: interaction.guild.id });
	await TwitchRoleConfigs.upsert({
		guildId: interaction.guild.id,
		vipRoleId: nextVipRoleId,
	});

	interaction.client.twitchRoleEventSub?.restart();
	const syncResult = await syncGuildTwitchRoles(interaction.client, interaction.guild.id);
	const cleanupWarning = syncResult.legacyModeratorCleanupPending ?
		`\nThe former Moderator role mapping could not be fully cleaned up yet; check Hachi's role hierarchy and run /twitch sync again.` :
		``;

	await interaction.editReply(`Twitch VIP role mapping saved.\nVIP: ${formatRole(nextVipRoleId)}${cleanupWarning}`);
}

async function syncNow(interaction) {
	if (!canManageTwitchRoleSync(interaction, PermissionFlagsBits.ManageGuild) ||
		!canManageTwitchRoleSync(interaction, PermissionFlagsBits.ManageRoles)) {
		await interaction.reply({
			content: `You need both Manage Server and Manage Roles to sync Twitch roles.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	await interaction.deferReply({ flags: MessageFlags.Ephemeral });

	const result = await syncGuildTwitchRoles(interaction.client, interaction.guild.id);

	if (result.reason) {
		await interaction.editReply(`Twitch role sync skipped: ${result.reason}`);
		return;
	}

	await interaction.editReply(`Role sync complete.`);
}

async function postVerificationPanel(interaction) {
	if (!canManageTwitchRoleSync(interaction, PermissionFlagsBits.ManageGuild)) {
		await interaction.reply({
			content: `You need Manage Server to manage the Twitch verification panel.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	await interaction.deferReply({ flags: MessageFlags.Ephemeral });

	const action = interaction.options.getString?.(`action`) || `set`;
	if (action === `remove`) {
		const removed = await removeVerificationPanel(interaction.guild);
		await interaction.editReply(removed ? `Managed Twitch verification panel removed.` : `No managed Twitch verification panel is configured.`);
		return;
	}
	if (action === `refresh`) {
		const result = await repairVerificationPanel(interaction.client, interaction.guild.id, { force: true });
		await interaction.editReply(result.ok ? `Twitch verification panel refreshed.` : `Twitch verification panel could not be refreshed: ${result.reason}`);
		return;
	}
	const channel = interaction.options.getChannel?.(`channel`) || interaction.channel;
	await setVerificationPanel(interaction.guild, channel);
	await interaction.editReply(`Managed Twitch verification panel is now in <#${channel.id}>.`);
}

async function showStatus(interaction) {
	const [config, linkCount] = await Promise.all([
		TwitchRoleConfigs.findByPk(interaction.guild.id),
		TwitchRoleLinks.count({ where: { guildId: interaction.guild.id } }),
	]);
	const panel = await TwitchVerificationPanels.findByPk(interaction.guild.id);
	const panelStatus = panel ? `<#${panel.channelId}> — ${panel.failureCode ? `Needs attention (${panel.failureCode})` : `Healthy`}` : `Not configured`;

	await interaction.reply({
		content: `## Twitch Role Sync
- Broadcaster: ${formatBroadcaster(config)}
- VIP role: ${formatRole(config?.vipRoleId)}
- Verification panel: ${panelStatus}
- Verified users: ${linkCount}
- Last sync: ${formatLastSync(config)}`,
		flags: MessageFlags.Ephemeral,
	});
}

async function disconnectBroadcaster(interaction) {
	if (!canManageTwitchRoleSync(interaction, PermissionFlagsBits.ManageGuild)) {
		await interaction.reply({
			content: `You need Manage Server to disconnect Twitch role sync.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}
	await interaction.deferReply({ flags: MessageFlags.Ephemeral });
	// Disconnect also cancels an unfinished device-code connection.
	const pendingAttempt = pendingBroadcasterConnections.get(interaction.guild.id);
	pendingAttempt?.controller?.abort();
	const cancelledPendingConnection = pendingBroadcasterConnections.delete(interaction.guild.id);
	const activeSave = broadcasterSaveOperations.get(interaction.guild.id);
	if (activeSave) {
		await activeSave.catch(() => null);
	}

	const config = await TwitchRoleConfigs.findByPk(interaction.guild.id);

	if (!config?.broadcasterTwitchUserId) {
		await interaction.editReply({
			content: cancelledPendingConnection ?
				`Pending Twitch broadcaster connection cancelled.` :
				`No Twitch broadcaster is connected for this server.`,
		});
		return;
	}

	await Promise.allSettled([
		revokeToken(config.accessToken),
		revokeToken(config.refreshToken),
	]);

	await config.update({
		broadcasterTwitchUserId: null,
		broadcasterLogin: null,
		broadcasterDisplayName: null,
		accessToken: null,
		refreshToken: null,
		tokenExpiresAt: null,
		scopes: null,
		connectedBy: null,
		connectedAt: null,
		lastSyncAt: null,
	});

	interaction.client.twitchRoleEventSub?.restart();

	await interaction.editReply({
		content: `Twitch broadcaster disconnected. Existing verified user links and role mappings were kept.`,
	});
}

module.exports = {
	data: new SlashCommandBuilder()
		.setName(`twitch`)
		.setDescription(`Sync Twitch VIP status to a Discord role.`)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`connect`)
				.setDescription(`Connect this server's Twitch broadcaster.`),
		)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`roles`)
				.setDescription(`Map Twitch VIP status to a Discord role.`)
				.addRoleOption(option =>
					option
						.setName(`vip`)
						.setDescription(`Discord role for Twitch VIPs.`)
						.setRequired(true),
				),
		)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`verify`)
				.setDescription(`Verify your Twitch account for VIP role sync.`),
		)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`panel`)
				.setDescription(`Create, move, refresh, or remove the managed verification panel.`)
				.addChannelOption(option => option
					.setName(`channel`)
					.setDescription(`Channel for the managed panel; defaults to this channel.`)
					.addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
				.addStringOption(option => option
					.setName(`action`)
					.setDescription(`Manage the existing panel.`)
					.addChoices(
						{ name: `Create or move`, value: `set` },
						{ name: `Refresh`, value: `refresh` },
						{ name: `Remove`, value: `remove` },
					)),
		)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`sync`)
				.setDescription(`Reconcile linked users against the Twitch VIP list now.`),
		)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`status`)
				.setDescription(`Show Twitch role sync setup for this server.`),
		)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`disconnect`)
				.setDescription(`Disconnect the Twitch broadcaster for this server.`),
		)
		.setContexts(InteractionContextType.Guild),

	help: {
		category: `streams`,
		entries: [
			{
				command: `/twitch verify/status`,
				description: `verify your Twitch account or view role sync status.`,
			},
			{
				command: `/twitch connect/panel/disconnect`,
				description: `manage the Twitch broadcaster and verification panel.`,
				permissions: [PermissionFlagsBits.ManageGuild],
			},
			{
				command: `/twitch roles/sync`,
				description: `configure and sync Twitch VIP roles.`,
				permissions: [PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ManageRoles],
			},
		],
	},

	async execute(interaction) {
		const subcommand = interaction.options.getSubcommand();

		try {
			if (subcommand === `connect`) {
				await startBroadcasterConnect(interaction);
			} else if (subcommand === `roles`) {
				await setRoleMappings(interaction);
			} else if (subcommand === `verify`) {
				await startMemberVerification(interaction);
			} else if (subcommand === `panel`) {
				await postVerificationPanel(interaction);
			} else if (subcommand === `sync`) {
				await syncNow(interaction);
			} else if (subcommand === `status`) {
				await showStatus(interaction);
			} else if (subcommand === `disconnect`) {
				await disconnectBroadcaster(interaction);
			}
		} catch (err) {
			logError(`Failed to execute twitch ${subcommand}:`, err);

			if (interaction.replied || interaction.deferred) {
				await interaction.followUp({
					content: `Failed to run Twitch role command: ${err.message}`,
					flags: MessageFlags.Ephemeral,
				});
			} else {
				await interaction.reply({
					content: `Failed to run Twitch role command: ${err.message}`,
					flags: MessageFlags.Ephemeral,
				});
			}
		}
	},

	async handleComponent(interaction) {
		if (interaction.customId !== TWITCH_VERIFY_CUSTOM_ID) {
			return;
		}
		const [, action] = interaction.customId.split(`:`);

		if (action === `verify`) {
			await startMemberVerification(interaction);
		}
	},
};
