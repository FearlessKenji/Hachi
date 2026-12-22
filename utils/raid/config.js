// Raid-protection constants, configuration persistence, and role/policy helpers.
const {
	ChannelType,
	EmbedBuilder,
	PermissionFlagsBits,
} = require(`discord.js`);
const crypto = require(`node:crypto`);
const path = require(`node:path`);
// Read dbObjects dynamically so test fixtures that reload the registry share the live models.
function getDbObjects() {
	return require(`../../database/dbObjects.js`);
}

const RAID_COLOR = 0xed4245;
const RAID_DRILL_COLOR = 0x5865f2;
const RAID_OK_COLOR = 0x57f287;
const RAID_WARN_COLOR = 0xffb020;
const DEFAULT_MESSAGE_SPAM_COUNT = 5;
const DEFAULT_MESSAGE_SPAM_SECONDS = 5;
const DEFAULT_JOIN_SPIKE_COUNT = 5;
const DEFAULT_JOIN_SPIKE_SECONDS = 5;
const DEFAULT_TIMEOUT_MINUTES = 60;
const CONFIG_CACHE_MS = 10 * 1000;
const TRIGGER_COOLDOWN_MS = 30 * 1000;
const MAX_BUFFER_SECONDS = 30;
const RAID_STATE_PRUNE_INTERVAL_MS = 60 * 1000;
const MAX_ARCHIVE_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const ARCHIVE_FETCH_TIMEOUT_MS = 15 * 1000;
const MAX_INCIDENT_ARCHIVE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_EVIDENCE_BYTES = 500 * 1024 * 1024;
const EVIDENCE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BREAK_GLASS_USERS = 10;
const STAFF_SPAM_ACTIONS = Object.freeze({
	ALERT_ONLY: `alert_only`,
	CONTAIN: `contain`,
});
const MAX_FIELD_VALUE_LENGTH = 1024;
const MAX_EVIDENCE_MESSAGES = 25;
const MAX_EVIDENCE_FILES_PER_MESSAGE = 10;
const EVIDENCE_CONTENT_CHUNK_LENGTH = 1000;
const EVIDENCE_CONTENT_CHUNK_COUNT = 3;
const evidenceRoot = path.join(__dirname, `../../data/evidence`);
const configCache = new Map();
const RAID_CONFIG_FIELDS = [
	`enabled`,
	`quarantineRoleId`,
	`alertChannelId`,
	`reportChannelId`,
	`moderatorRoleId`,
	`messageSpamCount`,
	`messageSpamSeconds`,
	`joinSpikeCount`,
	`joinSpikeSeconds`,
	`actionQuarantine`,
	`actionTimeout`,
	`actionDelete`,
	`timeoutMinutes`,
	`breakGlassRoleId`,
	`breakGlassUserIds`,
	`staffSpamAction`,
];

const MODERATED_CHANNEL_TYPES = new Set([
	ChannelType.GuildCategory,
	ChannelType.GuildText,
	ChannelType.GuildAnnouncement,
	ChannelType.GuildForum,
	ChannelType.GuildMedia,
	ChannelType.GuildVoice,
	ChannelType.GuildStageVoice,
]);
const CHANNEL_PERMISSION_KIND_ALL = [`text`, `voice`, `stage`];
const QUARANTINE_CHANNEL_DENY_PERMISSIONS = [
	[`CreateInstantInvite`, `Create Instant Invite`, CHANNEL_PERMISSION_KIND_ALL],
	[`ManageChannels`, `Manage Channels`, CHANNEL_PERMISSION_KIND_ALL],
	[`AddReactions`, `Add Reactions`, CHANNEL_PERMISSION_KIND_ALL],
	[`PrioritySpeaker`, `Priority Speaker`, [`voice`, `stage`]],
	[`Stream`, `Video`, [`voice`, `stage`]],
	[`ViewChannel`, `View Channel`, CHANNEL_PERMISSION_KIND_ALL],
	[`SendMessages`, `Send Messages`, CHANNEL_PERMISSION_KIND_ALL],
	[`SendTTSMessages`, `Send TTS Messages`, CHANNEL_PERMISSION_KIND_ALL],
	[`ManageMessages`, `Manage Messages`, CHANNEL_PERMISSION_KIND_ALL],
	[`EmbedLinks`, `Embed Links`, CHANNEL_PERMISSION_KIND_ALL],
	[`AttachFiles`, `Attach Files`, CHANNEL_PERMISSION_KIND_ALL],
	[`ReadMessageHistory`, `Read Message History`, CHANNEL_PERMISSION_KIND_ALL],
	[`MentionEveryone`, `Mention Everyone`, CHANNEL_PERMISSION_KIND_ALL],
	[`UseExternalEmojis`, `Use External Emojis`, CHANNEL_PERMISSION_KIND_ALL],
	[`Connect`, `Connect`, [`voice`, `stage`]],
	[`Speak`, `Speak`, [`voice`]],
	[`MuteMembers`, `Mute Members`, [`voice`, `stage`]],
	[`DeafenMembers`, `Deafen Members`, [`voice`]],
	[`MoveMembers`, `Move Members`, [`voice`, `stage`]],
	[`UseVAD`, `Use Voice Activity`, [`voice`]],
	[`ManageRoles`, `Manage Permissions`, CHANNEL_PERMISSION_KIND_ALL],
	[`ManageWebhooks`, `Manage Webhooks`, CHANNEL_PERMISSION_KIND_ALL],
	[`UseApplicationCommands`, `Use Application Commands`, CHANNEL_PERMISSION_KIND_ALL],
	[`RequestToSpeak`, `Request to Speak`, [`stage`]],
	[`ManageEvents`, `Manage Events`, [`voice`, `stage`]],
	[`ManageThreads`, `Manage Threads`, [`text`]],
	[`CreatePublicThreads`, `Create Public Threads`, [`text`]],
	[`CreatePrivateThreads`, `Create Private Threads`, [`text`]],
	[`UseExternalStickers`, `Use External Stickers`, CHANNEL_PERMISSION_KIND_ALL],
	[`SendMessagesInThreads`, `Send Messages in Threads`, [`text`]],
	[`UseEmbeddedActivities`, `Use Activities`, [`text`, `voice`]],
	[`UseSoundboard`, `Use Soundboard`, [`voice`]],
	[`CreateEvents`, `Create Events`, [`voice`, `stage`]],
	[`UseExternalSounds`, `Use External Sounds`, [`voice`]],
	[`SendVoiceMessages`, `Send Voice Messages`, CHANNEL_PERMISSION_KIND_ALL],
	[`SetVoiceChannelStatus`, `Set Voice Channel Status`, [`voice`]],
	[`SendPolls`, `Send Polls`, CHANNEL_PERMISSION_KIND_ALL],
	[`UseExternalApps`, `Use External Apps`, CHANNEL_PERMISSION_KIND_ALL],
	[`PinMessages`, `Pin Messages`, [`text`]],
	[`BypassSlowmode`, `Bypass Slowmode`, CHANNEL_PERMISSION_KIND_ALL],
].map(([name, label, kinds]) => ({
	flag: PermissionFlagsBits[name],
	kinds: new Set(kinds),
	label,
	name,
})).filter(permission => permission.flag !== undefined);
const ELEVATED_ROLE_PERMISSIONS = [
	{ flag: PermissionFlagsBits.Administrator, label: `Administrator` },
	{ flag: PermissionFlagsBits.ManageGuild, label: `Manage Server` },
	{ flag: PermissionFlagsBits.ManageRoles, label: `Manage Roles` },
	{ flag: PermissionFlagsBits.ManageChannels, label: `Manage Channels` },
	{ flag: PermissionFlagsBits.ManageMessages, label: `Manage Messages` },
	{ flag: PermissionFlagsBits.ModerateMembers, label: `Timeout Members` },
	{ flag: PermissionFlagsBits.KickMembers, label: `Kick Members` },
	{ flag: PermissionFlagsBits.BanMembers, label: `Ban Members` },
];
const QUARANTINE_RISK_PERMISSIONS = [
	...ELEVATED_ROLE_PERMISSIONS,
	{ flag: PermissionFlagsBits.ManageWebhooks, label: `Manage Webhooks` },
	{ flag: PermissionFlagsBits.MentionEveryone, label: `Mention Everyone` },
];
const QUARANTINE_CONFLICT_ALLOW_PERMISSIONS = [
	[`SendMessages`, `Send Messages`],
	[`SendMessagesInThreads`, `Send Messages in Threads`],
	[`SendTTSMessages`, `Send TTS Messages`],
	[`SendVoiceMessages`, `Send Voice Messages`],
	[`SendPolls`, `Send Polls`],
	[`CreatePublicThreads`, `Create Public Threads`],
	[`CreatePrivateThreads`, `Create Private Threads`],
	[`AddReactions`, `Add Reactions`],
	[`UseApplicationCommands`, `Use Application Commands`],
	[`UseExternalApps`, `Use External Apps`],
	[`ManageMessages`, `Manage Messages`],
	[`ManageThreads`, `Manage Threads`],
	[`ManageWebhooks`, `Manage Webhooks`],
	[`ManageChannels`, `Manage Channels`],
	[`ManageRoles`, `Manage Roles`],
	[`PinMessages`, `Pin Messages`],
	[`MentionEveryone`, `Mention Everyone`],
	[`AttachFiles`, `Attach Files`],
	[`Speak`, `Speak`],
	[`Stream`, `Video`],
	[`RequestToSpeak`, `Request to Speak`],
	[`PrioritySpeaker`, `Priority Speaker`],
	[`UseVAD`, `Use Voice Activity`],
	[`UseSoundboard`, `Use Soundboard`],
	[`UseExternalSounds`, `Use External Sounds`],
	[`MuteMembers`, `Mute Members`],
	[`DeafenMembers`, `Deafen Members`],
	[`MoveMembers`, `Move Members`],
].map(([name, label]) => ({
	flag: PermissionFlagsBits[name],
	label,
})).filter(permission => permission.flag !== undefined);

function getDefaultRaidConfig(guildId) {
	return {
		guildId,
		enabled: false,
		quarantineRoleId: null,
		alertChannelId: null,
		reportChannelId: null,
		moderatorRoleId: null,
		messageSpamCount: DEFAULT_MESSAGE_SPAM_COUNT,
		messageSpamSeconds: DEFAULT_MESSAGE_SPAM_SECONDS,
		joinSpikeCount: DEFAULT_JOIN_SPIKE_COUNT,
		joinSpikeSeconds: DEFAULT_JOIN_SPIKE_SECONDS,
		actionQuarantine: true,
		actionTimeout: false,
		actionDelete: true,
		timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
		breakGlassRoleId: null,
		breakGlassUserIds: null,
		staffSpamAction: STAFF_SPAM_ACTIONS.ALERT_ONLY,
	};
}

function parseBreakGlassUserIds(value) {
	if (!value) {
		return [];
	}

	const rawList = Array.isArray(value) ? value : parseJson(value, []);
	if (!Array.isArray(rawList)) {
		return [];
	}

	const unique = new Set();
	for (const entry of rawList) {
		const id = String(entry || ``).trim();
		if (/^\d{17,20}$/u.test(id)) {
			unique.add(id);
		}
		if (unique.size >= MAX_BREAK_GLASS_USERS) {
			break;
		}
	}

	return [...unique];
}

function serializeBreakGlassUserIds(userIds) {
	const cleaned = parseBreakGlassUserIds(userIds);
	return cleaned.length ? JSON.stringify(cleaned) : null;
}

function normalizeStaffSpamAction(value) {
	return value === STAFF_SPAM_ACTIONS.CONTAIN ?
		STAFF_SPAM_ACTIONS.CONTAIN :
		STAFF_SPAM_ACTIONS.ALERT_ONLY;
}

function formatStaffSpamAction(value) {
	return normalizeStaffSpamAction(value) === STAFF_SPAM_ACTIONS.CONTAIN ?
		`Contain & strip roles` :
		`Alert only`;
}

function normalizeBoolean(value) {
	return value === true || value === 1 || value === `1`;
}

function normalizeConfig(config, guildId = null) {
	const defaults = getDefaultRaidConfig(config?.guildId || guildId);
	const merged = {
		...defaults,
		...(config || {}),
	};

	return {
		...merged,
		enabled: normalizeBoolean(merged.enabled),
		actionQuarantine: normalizeBoolean(merged.actionQuarantine),
		actionTimeout: normalizeBoolean(merged.actionTimeout),
		actionDelete: normalizeBoolean(merged.actionDelete),
		messageSpamCount: Number(merged.messageSpamCount) || DEFAULT_MESSAGE_SPAM_COUNT,
		messageSpamSeconds: Number(merged.messageSpamSeconds) || DEFAULT_MESSAGE_SPAM_SECONDS,
		joinSpikeCount: Number(merged.joinSpikeCount) || DEFAULT_JOIN_SPIKE_COUNT,
		joinSpikeSeconds: Number(merged.joinSpikeSeconds) || DEFAULT_JOIN_SPIKE_SECONDS,
		timeoutMinutes: Number(merged.timeoutMinutes) || DEFAULT_TIMEOUT_MINUTES,
		breakGlassRoleId: merged.breakGlassRoleId || null,
		breakGlassUserIds: serializeBreakGlassUserIds(merged.breakGlassUserIds),
		staffSpamAction: normalizeStaffSpamAction(merged.staffSpamAction),
	};
}

function clearRaidConfigCache(guildId) {
	configCache.delete(guildId);
}

async function getRaidConfig(guildId, { create = false, cached = false } = {}) {
	if (cached) {
		const cachedEntry = configCache.get(guildId);

		if (cachedEntry && Date.now() - cachedEntry.cachedAt < CONFIG_CACHE_MS) {
			return cachedEntry.config;
		}
	}

	let config = await getDbObjects().RaidConfigs.findOne({
		raw: true,
		where: { guildId },
	});

	if (!config && create) {
		await getDbObjects().Servers.upsert({ guildId });
		config = (await getDbObjects().RaidConfigs.create(getDefaultRaidConfig(guildId))).get({ plain: true });
	}

	const normalized = normalizeConfig(config, guildId);

	if (cached) {
		configCache.set(guildId, {
			cachedAt: Date.now(),
			config: normalized,
		});
	}

	return normalized;
}

async function saveRaidConfig(guildId, values) {
	const cleanedValues = {};
	const existingConfig = await getRaidConfig(guildId);

	for (const field of RAID_CONFIG_FIELDS) {
		if (Object.prototype.hasOwnProperty.call(values, field)) {
			cleanedValues[field] = values[field];
		}
	}

	await getDbObjects().Servers.upsert({ guildId });
	await getDbObjects().RaidConfigs.upsert({
		...existingConfig,
		...cleanedValues,
		guildId,
	});
	clearRaidConfigCache(guildId);
	return getRaidConfig(guildId);
}

function pruneRaidConfigCache(now = Date.now()) {
	for (const [guildId, entry] of configCache) {
		if (now - entry.cachedAt >= CONFIG_CACHE_MS) {
			configCache.delete(guildId);
		}
	}
}

function formatRole(id) {
	return id ? `<@&${id}>` : `Not set`;
}

function formatChannel(id) {
	return id ? `<#${id}>` : `Not set`;
}

function formatYesNo(value) {
	return value ? `Yes` : `No`;
}

function formatTriggerType(triggerType) {
	const labels = {
		join_spike: `Join Spike`,
		message_spam: `Message Spam`,
		manual_quarantine: `Manual Quarantine`,
	};

	return labels[triggerType] || triggerType;
}

function randomInt(min, max) {
	const normalizedMin = Math.ceil(Number(min) || 0);
	const normalizedMax = Math.max(normalizedMin, Math.floor(Number(max) || normalizedMin));

	return Math.floor(Math.random() * (normalizedMax - normalizedMin + 1)) + normalizedMin;
}

function serializeJson(value) {
	return JSON.stringify(value || null);
}

function parseJson(value, fallback = null) {
	if (!value) {
		return fallback;
	}

	try {
		return JSON.parse(value);
	} catch {
		return fallback;
	}
}

function trimForDiscord(value, limit = MAX_FIELD_VALUE_LENGTH) {
	if (!value) {
		return value;
	}

	return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

function hashText(value) {
	if (!value) {
		return null;
	}

	return crypto
		.createHash(`sha256`)
		.update(value)
		.digest(`hex`);
}

function sanitizeFilename(filename) {
	return String(filename || `attachment`)
		.split(``)
		.map(character => {
			const code = character.charCodeAt(0);

			return code < 32 || `<>:"/\\|?*`.includes(character) ? `_` : character;
		})
		.join(``)
		.slice(0, 120);
}

function getEvidenceDirectory(guildId, incidentId) {
	return path.join(evidenceRoot, guildId, String(incidentId));
}

async function fetchChannel(guild, channelId) {
	if (!channelId) {
		return null;
	}

	return guild.channels.fetch(channelId).catch(() => null);
}

function canSendToChannel(guild, channel) {
	const botMember = guild?.members?.me;
	if (!channel?.send || !botMember) {
		return false;
	}

	const permissions = channel.permissionsFor(botMember);

	return permissions?.has([
		PermissionFlagsBits.ViewChannel,
		PermissionFlagsBits.SendMessages,
		PermissionFlagsBits.EmbedLinks,
	]) || false;
}

function canAttachFilesToChannel(guild, channel) {
	const botMember = guild?.members?.me;
	if (!botMember) {
		return false;
	}

	const permissions = channel?.permissionsFor(botMember);

	return canSendToChannel(guild, channel) &&
		permissions?.has(PermissionFlagsBits.AttachFiles);
}

function canEditPermissionOverwrites(guild, channel) {
	const botMember = guild?.members?.me;
	if (!botMember) {
		return false;
	}

	const permissions = channel.permissionsFor(botMember);

	return permissions?.has(PermissionFlagsBits.ManageRoles) || false;
}

async function sendConfiguredAlert(guild, config, payload, { dryRun = false } = {}) {
	const channel = await fetchChannel(guild, config.alertChannelId);

	if (!channel || !canSendToChannel(guild, channel)) {
		return false;
	}

	if (dryRun) {
		return true;
	}

	await channel.send(payload);
	return true;
}

function getRaidConfigurationIssue(config) {
	if (!config.alertChannelId) {
		return `Mod alert channel is not configured.`;
	}

	if (!config.reportChannelId) {
		return `Raid report channel is not configured.`;
	}

	if (!config.moderatorRoleId) {
		return `Moderator alert role is not configured.`;
	}

	if (config.actionQuarantine && !config.quarantineRoleId) {
		return `Quarantine action is enabled, but no quarantine role is configured.`;
	}

	return null;
}

function formatRaidEnabledState(config) {
	if (config.enabled) {
		return `Yes`;
	}

	return getRaidConfigurationIssue(config) ?
		`No. Improper configuration.` :
		`No. Ready to enable.`;
}

function buildRaidStatusEmbed(config) {
	const configurationIssue = getRaidConfigurationIssue(config);
	const breakGlassUsers = parseBreakGlassUserIds(config.breakGlassUserIds);
	const breakGlassSummary = [
		config.breakGlassRoleId ? `Role: ${formatRole(config.breakGlassRoleId)}` : null,
		breakGlassUsers.length ? `Users: ${breakGlassUsers.map(id => `<@${id}>`).join(`, `)}` : null,
	].filter(Boolean).join(`\n`) || `Server owner only`;

	return new EmbedBuilder()
		.setColor(config.enabled ? RAID_OK_COLOR : RAID_WARN_COLOR)
		.setTitle(`Raid Protection`)
		.addFields(
			{ name: `Enabled`, value: formatRaidEnabledState(config), inline: true },
			{ name: `Quarantine Role`, value: formatRole(config.quarantineRoleId), inline: true },
			{ name: `Moderator Role`, value: formatRole(config.moderatorRoleId), inline: true },
			{ name: `Alert Channel`, value: formatChannel(config.alertChannelId), inline: true },
			{ name: `Report Channel`, value: formatChannel(config.reportChannelId), inline: true },
			{ name: `Message Spam`, value: `${config.messageSpamCount} messages / ${config.messageSpamSeconds}s`, inline: true },
			{ name: `Join Spike`, value: `${config.joinSpikeCount} joins / ${config.joinSpikeSeconds}s`, inline: true },
			{ name: `Staff Spam Policy`, value: formatStaffSpamAction(config.staffSpamAction), inline: true },
			{ name: `Admin Break-Glass`, value: breakGlassSummary, inline: false },
			{ name: `Actions`, value: buildActionSummary(config), inline: false },
			...(configurationIssue ? [{ name: `Configuration Issue`, value: configurationIssue, inline: false }] : []),
		);
}

function buildActionSummary(config) {
	const actions = [];

	if (config.actionQuarantine) {
		actions.push(`Quarantine role`);
	}

	if (config.actionTimeout) {
		actions.push(`Timeout ${config.timeoutMinutes}m`);
	}

	if (config.actionDelete) {
		actions.push(`Delete spam messages`);
	}

	return actions.length ? actions.join(`, `) : `None`;
}

function roleHasAnyPermission(role, permissionDefinitions) {
	return permissionDefinitions.some(permission => role.permissions.has(permission.flag));
}

function getRolePermissionLabels(role, permissionDefinitions) {
	return permissionDefinitions
		.filter(permission => role.permissions.has(permission.flag))
		.map(permission => permission.label);
}

async function resolveBotMember(guild) {
	return guild?.members?.me || await guild?.members?.fetchMe?.().catch(() => null) || null;
}

// Quarantine roles must never grant elevated permissions, otherwise assigning
// quarantine could escalate a member's privileges instead of restricting them.
async function validateQuarantineRole(guild, roleOrId, { actorMember = null, botMember = null } = {}) {
	const role = typeof roleOrId === `string` ?
		guild.roles.cache.get(roleOrId) || await guild.roles.fetch(roleOrId).catch(() => null) :
		roleOrId;

	if (!role) {
		return { ok: false, reason: `The selected quarantine role no longer exists.` };
	}

	if (role.id === guild.id) {
		return { ok: false, reason: `The @everyone role cannot be used as the quarantine role.` };
	}

	if (role.managed) {
		return { ok: false, reason: `Managed integration roles cannot be used as the quarantine role.` };
	}

	const riskyPermissions = getRolePermissionLabels(role, QUARANTINE_RISK_PERMISSIONS);
	if (riskyPermissions.length) {
		return {
			ok: false,
			reason: `The quarantine role cannot have elevated permissions: ${riskyPermissions.join(`, `)}.`,
		};
	}

	const resolvedBot = botMember || await resolveBotMember(guild);
	if (!resolvedBot?.permissions?.has(PermissionFlagsBits.ManageRoles)) {
		return { ok: false, reason: `Hachi needs Manage Roles to assign the quarantine role.` };
	}

	if (role.comparePositionTo(resolvedBot.roles.highest) >= 0) {
		return { ok: false, reason: `The quarantine role must be below Hachi's highest role.` };
	}

	if (actorMember && actorMember.id !== guild.ownerId) {
		if (!actorMember.permissions?.has(PermissionFlagsBits.ManageRoles)) {
			return { ok: false, reason: `You need Manage Roles to select or assign a quarantine role.` };
		}

		if (role.comparePositionTo(actorMember.roles.highest) >= 0) {
			return { ok: false, reason: `You can only choose a quarantine role below your highest role.` };
		}
	}

	return { ok: true, role };
}

function isAdministratorMember(guild, member) {
	if (!member) {
		return false;
	}

	return member.id === guild.ownerId || Boolean(member.permissions?.has(PermissionFlagsBits.Administrator));
}

function isElevatedMember(guild, member, config) {
	if (!member) {
		return false;
	}

	if (isAdministratorMember(guild, member)) {
		return true;
	}

	if (config?.moderatorRoleId && member.roles?.cache?.has(config.moderatorRoleId)) {
		return true;
	}

	return ELEVATED_ROLE_PERMISSIONS.some(permission => member.permissions?.has(permission.flag));
}

function isBreakGlassResponder(guild, member, config) {
	if (!guild || !member) {
		return false;
	}

	if (member.id === guild.ownerId) {
		return true;
	}

	if (config?.breakGlassRoleId && member.roles?.cache?.has(config.breakGlassRoleId)) {
		return true;
	}

	return parseBreakGlassUserIds(config?.breakGlassUserIds).includes(member.id);
}

module.exports = {
	ARCHIVE_FETCH_TIMEOUT_MS,
	DEFAULT_JOIN_SPIKE_COUNT,
	DEFAULT_JOIN_SPIKE_SECONDS,
	DEFAULT_MESSAGE_SPAM_COUNT,
	DEFAULT_MESSAGE_SPAM_SECONDS,
	DEFAULT_TIMEOUT_MINUTES,
	ELEVATED_ROLE_PERMISSIONS,
	EVIDENCE_CONTENT_CHUNK_COUNT,
	EVIDENCE_CONTENT_CHUNK_LENGTH,
	EVIDENCE_RETENTION_MS,
	MAX_ARCHIVE_ATTACHMENT_BYTES,
	MAX_BREAK_GLASS_USERS,
	MAX_BUFFER_SECONDS,
	MAX_EVIDENCE_FILES_PER_MESSAGE,
	MAX_EVIDENCE_MESSAGES,
	MAX_FIELD_VALUE_LENGTH,
	MAX_INCIDENT_ARCHIVE_BYTES,
	MAX_TOTAL_EVIDENCE_BYTES,
	MODERATED_CHANNEL_TYPES,
	QUARANTINE_CHANNEL_DENY_PERMISSIONS,
	QUARANTINE_CONFLICT_ALLOW_PERMISSIONS,
	QUARANTINE_RISK_PERMISSIONS,
	RAID_COLOR,
	RAID_DRILL_COLOR,
	RAID_OK_COLOR,
	RAID_STATE_PRUNE_INTERVAL_MS,
	RAID_WARN_COLOR,
	STAFF_SPAM_ACTIONS,
	TRIGGER_COOLDOWN_MS,
	buildActionSummary,
	buildRaidStatusEmbed,
	canAttachFilesToChannel,
	canEditPermissionOverwrites,
	canSendToChannel,
	clearRaidConfigCache,
	evidenceRoot,
	fetchChannel,
	formatChannel,
	formatRaidEnabledState,
	formatRole,
	formatStaffSpamAction,
	formatTriggerType,
	formatYesNo,
	getDefaultRaidConfig,
	getEvidenceDirectory,
	getRaidConfig,
	getRaidConfigurationIssue,
	getRolePermissionLabels,
	hashText,
	isAdministratorMember,
	isBreakGlassResponder,
	isElevatedMember,
	normalizeStaffSpamAction,
	parseBreakGlassUserIds,
	parseJson,
	pruneRaidConfigCache,
	randomInt,
	resolveBotMember,
	roleHasAnyPermission,
	sanitizeFilename,
	saveRaidConfig,
	sendConfiguredAlert,
	serializeBreakGlassUserIds,
	serializeJson,
	trimForDiscord,
	validateQuarantineRole,
};
