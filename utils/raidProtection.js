// Raid-protection engine.
//
// The /raid command configures policy, but this utility performs the runtime
// detection and response work: join-spike tracking, quarantine, alerts, evidence,
// and incident persistence.
const {
	AttachmentBuilder,
	ChannelType,
	EmbedBuilder,
	PermissionFlagsBits,
	PermissionsBitField,
} = require(`discord.js`);
const crypto = require(`node:crypto`);
const { Buffer } = require(`node:buffer`);
const fs = require(`node:fs`);
const path = require(`node:path`);
const {
	RaidConfigs,
	RaidIncidentFiles,
	RaidIncidentMessages,
	RaidIncidents,
	RaidIncidentUsers,
	Servers,
} = require(`../database/dbObjects.js`);
const { info, warn } = require(`./writeLog.js`);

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
const evidenceRoot = path.join(__dirname, `../data/evidence`);
const messageBuffers = new Map();
const joinBuffers = new Map();
const triggerCooldowns = new Map();
const activeIncidents = new Map();
const configCache = new Map();
let lastRaidStatePruneAt = 0;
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

	let config = await RaidConfigs.findOne({
		raw: true,
		where: { guildId },
	});

	if (!config && create) {
		await Servers.upsert({ guildId });
		config = (await RaidConfigs.create(getDefaultRaidConfig(guildId))).get({ plain: true });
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

	await Servers.upsert({ guildId });
	await RaidConfigs.upsert({
		...existingConfig,
		...cleanedValues,
		guildId,
	});
	clearRaidConfigCache(guildId);
	return getRaidConfig(guildId);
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

function extractLinks(content) {
	if (!content) {
		return [];
	}

	return [...content.matchAll(/https?:\/\/[^\s<>()]+/giu)]
		.map(match => match[0])
		.slice(0, 20);
}

function summarizeEmbed(embed) {
	return {
		title: embed.title || null,
		description: embed.description ? trimForDiscord(embed.description, 500) : null,
		url: embed.url || null,
		type: embed.type || null,
		author: embed.author?.name || null,
		provider: embed.provider?.name || null,
		imageUrl: embed.image?.url || null,
		thumbnailUrl: embed.thumbnail?.url || null,
		videoUrl: embed.video?.url || null,
		fields: embed.fields?.slice(0, 5).map(field => ({
			name: field.name,
			value: trimForDiscord(field.value, 300),
		})) || [],
	};
}

function summarizeAttachment(attachment) {
	return {
		id: attachment.id,
		filename: attachment.name,
		contentType: attachment.contentType || null,
		size: attachment.size || 0,
		url: attachment.url,
		proxyUrl: attachment.proxyURL || null,
		height: attachment.height || null,
		width: attachment.width || null,
	};
}

function getTriggeringUserId(message, metadata = null) {
	return metadata?.user?.id || message.author?.id || null;
}

function getTriggeringUser(message, metadata = null) {
	return metadata?.user || message.author || null;
}

function getDisplayName(message, userId, user = null) {
	const member = userId ? message.guild.members.cache.get(userId) : null;

	return member?.displayName ||
		user?.globalName ||
		user?.displayName ||
		user?.username ||
		userId ||
		null;
}

function buildMessageFingerprint(entry) {
	const content = entry.content?.trim().toLowerCase() || ``;
	// Different uploads may share a filename and byte count. Keep their Discord
	// attachment identities in the evidence key without downloading in this path.
	const attachments = entry.attachments.map(attachment =>
		`${attachment.id || attachment.url || ``}:${attachment.filename}:${attachment.size}`).join(`|`);
	const embeds = entry.embeds.map(embed => `${embed.title || ``}:${embed.url || embed.imageUrl || embed.videoUrl || ``}`).join(`|`);

	return [content, attachments, embeds].filter(Boolean).join(`\n`);
}

function buildMessageEvidence(message, metadata = null) {
	if (!message.guild || !message.channel || message.system) {
		return null;
	}

	if (message.author?.bot && !metadata) {
		return null;
	}

	const userId = getTriggeringUserId(message, metadata);
	const user = getTriggeringUser(message, metadata);

	if (!userId) {
		return null;
	}

	const entry = {
		message,
		guildId: message.guild.id,
		messageId: message.id,
		channelId: message.channel.id,
		userId,
		displayName: getDisplayName(message, userId, user),
		username: user?.tag || user?.username || null,
		content: message.content || null,
		attachments: [...message.attachments.values()].map(summarizeAttachment),
		embeds: message.embeds.map(summarizeEmbed),
		links: extractLinks(message.content),
		createdAt: message.createdAt || new Date(),
		metadata: metadata ?
			{
				applicationId: message.applicationId || message.author?.id || null,
				commandName: message.interaction?.commandName || null,
				interactionId: metadata.id || null,
			} :
			null,
	};

	entry.contentHash = hashText(buildMessageFingerprint(entry));
	return entry;
}

function pruneBuffer(entries, windowMs) {
	const cutoff = Date.now() - windowMs;
	return entries.filter(entry => entry.createdAt.getTime() >= cutoff);
}

function pruneRaidState(now = Date.now()) {
	if (now - lastRaidStatePruneAt < RAID_STATE_PRUNE_INTERVAL_MS) {
		return;
	}
	lastRaidStatePruneAt = now;
	const oldestBufferedAt = now - MAX_BUFFER_SECONDS * 1000;
	for (const bufferMap of [messageBuffers, joinBuffers]) {
		for (const [key, entries] of bufferMap) {
			const recent = entries.filter(entry => entry.createdAt.getTime() >= oldestBufferedAt);
			if (recent.length) {
				bufferMap.set(key, recent);
			} else {
				bufferMap.delete(key);
			}
		}
	}
	for (const [key, triggeredAt] of triggerCooldowns) {
		if (now - triggeredAt >= TRIGGER_COOLDOWN_MS) {
			triggerCooldowns.delete(key);
		}
	}
	for (const [key, active] of activeIncidents) {
		if (now >= active.expiresAt) {
			activeIncidents.delete(key);
		}
	}
	for (const [guildId, entry] of configCache) {
		if (now - entry.cachedAt >= CONFIG_CACHE_MS) {
			configCache.delete(guildId);
		}
	}
}

function getBufferKey(guildId, userId) {
	return `${guildId}:${userId}`;
}

function isOnCooldown(key) {
	const lastTriggeredAt = triggerCooldowns.get(key) || 0;
	return Date.now() - lastTriggeredAt < TRIGGER_COOLDOWN_MS;
}

function setCooldown(key) {
	triggerCooldowns.set(key, Date.now());
}

function getActiveIncident(key) {
	const active = activeIncidents.get(key);
	if (!active) {
		return null;
	}
	if (Date.now() >= active.expiresAt) {
		activeIncidents.delete(key);
		return null;
	}
	return active.incident;
}

function setActiveIncident(key, incident) {
	activeIncidents.set(key, {
		expiresAt: Date.now() + TRIGGER_COOLDOWN_MS,
		incident,
	});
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

function inlineCode(value) {
	return `\`${String(value || `Unknown`).replace(/`/gu, `'`)}\``;
}

function roleLabel(role) {
	return inlineCode(role?.name || role?.id || `Unknown Role`);
}

function sortRolesHighestFirst(roles) {
	return roles.sort((left, right) => right.comparePositionTo(left));
}

function formatRoleList(roles, limit = 5) {
	if (!roles.length) {
		return `None`;
	}

	const shown = roles.slice(0, limit).map(roleLabel).join(`, `);
	const remaining = roles.length - limit;

	return remaining > 0 ? `${shown}, +${remaining} more` : shown;
}

function formatPermissionLabelList(permissionDefinitions) {
	return permissionDefinitions.map(permission => permission.label).join(`, `);
}

function roleHasAnyPermission(role, permissionDefinitions) {
	return permissionDefinitions.some(permission => role.permissions.has(permission.flag));
}

function getRolePermissionLabels(role, permissionDefinitions) {
	return permissionDefinitions
		.filter(permission => role.permissions.has(permission.flag))
		.map(permission => permission.label);
}

function getHierarchyLimitedRoles(guild, botMember) {
	if (!botMember?.roles?.highest) {
		return [];
	}

	return sortRolesHighestFirst([...guild.roles.cache.values()].filter(role =>
		role.id !== guild.id &&
		!role.managed &&
		role.comparePositionTo(botMember.roles.highest) >= 0,
	));
}

function getAdministratorRoles(guild) {
	return sortRolesHighestFirst([...guild.roles.cache.values()].filter(role =>
		role.id !== guild.id &&
		!role.managed &&
		role.permissions.has(PermissionFlagsBits.Administrator),
	));
}

function getManagedApplicationRoles(guild, botMember) {
	return sortRolesHighestFirst([...guild.roles.cache.values()].filter(role =>
		role.id !== guild.id &&
		role.managed &&
		role.tags?.botId &&
		!botMember?.roles.cache.has(role.id),
	));
}

function getHierarchyLimitedManagedApplicationRoles(guild, botMember) {
	if (!botMember?.roles?.highest) {
		return [];
	}

	return getManagedApplicationRoles(guild, botMember)
		.filter(role => role.comparePositionTo(botMember.roles.highest) >= 0);
}

function getElevatedManagedApplicationRoles(guild, botMember) {
	return getManagedApplicationRoles(guild, botMember)
		.filter(role => roleHasAnyPermission(role, QUARANTINE_RISK_PERMISSIONS));
}

async function getManagedApplicationMembers(guild, roles) {
	const members = [];

	for (const role of roles) {
		const botId = role.tags?.botId;

		if (!botId) {
			continue;
		}

		const member = guild.members.cache.get(botId) ||
			await guild.members.fetch(botId).catch(() => null);

		if (member) {
			members.push(member);
		}
	}

	return members;
}

function getSharedApplicationRoles(guild, botMember, members) {
	if (!members.length || !botMember?.roles?.highest) {
		return [];
	}

	const [firstMember, ...remainingMembers] = members;

	return sortRolesHighestFirst([...firstMember.roles.cache.values()].filter(role =>
		role.id !== guild.id &&
		!role.managed &&
		role.comparePositionTo(botMember.roles.highest) < 0 &&
		remainingMembers.every(member => member.roles.cache.has(role.id)),
	));
}

async function buildElevatedApplicationRoleDetail(guild, botMember, roles) {
	const reviewText = `${formatRoleList(roles, 6)}.`;
	const members = await getManagedApplicationMembers(guild, roles);
	const sharedRoles = getSharedApplicationRoles(guild, botMember, members);

	if (sharedRoles.length) {
		return `${reviewText} Shared application role detected: ${formatRoleList(sharedRoles, 6)}.`;
	}

	if (roles.length > 1) {
		return `${reviewText} Use a shared role under Hachi when practical.`;
	}

	return `${reviewText} Keep application roles under Hachi when practical.`;
}

function incrementCount(counts, key) {
	counts.set(key, (counts.get(key) || 0) + 1);
}

function formatCountedRoles(guild, counts, limit = 5) {
	const roles = [...counts.entries()]
		.map(([roleId, count]) => ({
			count,
			role: guild.roles.cache.get(roleId),
		}))
		.filter(entry => entry.role)
		.sort((left, right) => {
			if (right.count !== left.count) {
				return right.count - left.count;
			}

			return right.role.comparePositionTo(left.role);
		});

	if (!roles.length) {
		return `None`;
	}

	const shown = roles.slice(0, limit)
		.map(entry => `${roleLabel(entry.role)} (${entry.count})`)
		.join(`, `);
	const remaining = roles.length - limit;

	return remaining > 0 ? `${shown}, +${remaining} more` : shown;
}

function formatCountedLabels(counts, limit = 5) {
	const labels = [...counts.entries()]
		.sort((left, right) => {
			if (right[1] !== left[1]) {
				return right[1] - left[1];
			}

			return left[0].localeCompare(right[0]);
		});

	if (!labels.length) {
		return `None`;
	}

	const shown = labels.slice(0, limit)
		.map(([label, count]) => `${label} (${count})`)
		.join(`, `);
	const remaining = labels.length - limit;

	return remaining > 0 ? `${shown}, +${remaining} more` : shown;
}

function channelAuditLabel(channel) {
	const name = channel.name || channel.id;

	if (channel.type === ChannelType.GuildCategory) {
		return `category ${name}`;
	}

	return `#${name}`;
}

function formatSampledLocations(locations, limit = 6) {
	if (!locations.length) {
		return `None`;
	}

	const shown = locations.slice(0, limit).join(`, `);
	const remaining = locations.length - limit;

	return remaining > 0 ? `${shown}, +${remaining} more` : shown;
}

function addSampledLocation(locations, channel) {
	const label = channelAuditLabel(channel);

	if (!locations.includes(label)) {
		locations.push(label);
	}
}

function buildOverwritePermissionWarningDetail(locations) {
	return `Hachi needs resolved Manage Roles permission in the affected channel/category to edit overwrites.` +
		` Grant server-level Manage Roles or remove explicit channel/category denies.` +
		` Sample: ${formatSampledLocations(locations)}.`;
}

function buildConflictingAllowDetail(permissionText, roleText, locations, hasMemberSpecificAllows) {
	const parts = [];

	if (permissionText !== `None`) {
		parts.push(`Explicit channel/category allow permissions: ${permissionText}.`);
	}

	if (roleText !== `None`) {
		parts.push(`Role/member sources: ${roleText}${hasMemberSpecificAllows ? `, member-specific overwrites` : ``}.`);
	} else if (hasMemberSpecificAllows) {
		parts.push(`Role/member sources: member-specific overwrites.`);
	}

	parts.push(`Sample locations: ${formatSampledLocations(locations)}.`);

	return trimForDiscord(parts.join(` `));
}

function buildFullQuarantineSyncWarningDetail(locations) {
	return `Discord only lets Hachi deny permissions it already has unless Hachi has Administrator` +
		` or an explicit Manage Permissions allow on the affected category/channel.` +
		` Fix options: grant Hachi Administrator for easiest setup,` +
		` or add explicit Manage Permissions allows for Hachi on affected categories/channels.` +
		` Sample: ${formatSampledLocations(locations)}.`;
}

function createChannelTypeStats() {
	return {
		categories: 0,
		channels: 0,
	};
}

function incrementChannelTypeStats(stats, channel) {
	if (channel.type === ChannelType.GuildCategory) {
		stats.categories += 1;
	} else {
		stats.channels += 1;
	}
}

function formatChannelTypeStats(stats) {
	const parts = [];

	if (stats.categories) {
		parts.push(`${stats.categories} categor${stats.categories === 1 ? `y` : `ies`}`);
	}

	if (stats.channels) {
		parts.push(`${stats.channels} channel${stats.channels === 1 ? `` : `s`}`);
	}

	return parts.length ? parts.join(` and `) : `0 channels/categories`;
}

function hasChannelTypeStats(stats) {
	return stats.categories > 0 || stats.channels > 0;
}

function channelTypeStatsVerb(stats, singular, plural) {
	return stats.categories + stats.channels === 1 ? singular : plural;
}

function addAuditIssue(collection, message, detail = null) {
	collection.push({ message, detail });
}

function getChannelPermissionKind(channel) {
	if (channel.type === ChannelType.GuildVoice) {
		return `voice`;
	}

	if (channel.type === ChannelType.GuildStageVoice) {
		return `stage`;
	}

	return `text`;
}

function getQuarantineDenyPermissions(channel) {
	if (channel.type === ChannelType.GuildCategory) {
		return QUARANTINE_CHANNEL_DENY_PERMISSIONS;
	}

	const channelKind = getChannelPermissionKind(channel);

	return QUARANTINE_CHANNEL_DENY_PERMISSIONS
		.filter(permission => permission.kinds.has(channelKind));
}

function getQuarantineOverwriteDenies(channel) {
	return Object.fromEntries(
		getQuarantineDenyPermissions(channel).map(permission => [permission.name, false]),
	);
}

function denyBitsHaveQuarantinePermissions(denyBits, channel) {
	return getQuarantineDenyPermissions(channel)
		.every(permission => denyBits.has(permission.flag));
}

function channelNeedsQuarantineOverwrite(channel, quarantineRoleId) {
	if (!MODERATED_CHANNEL_TYPES.has(channel.type)) {
		return false;
	}

	const overwrite = channel.permissionOverwrites.cache.get(quarantineRoleId);
	const denyBits = overwrite?.deny || new PermissionsBitField();

	return !denyBitsHaveQuarantinePermissions(denyBits, channel);
}

function getOverwriteConflictAllowLabels(overwrite) {
	return QUARANTINE_CONFLICT_ALLOW_PERMISSIONS
		.filter(permission => overwrite.allow.has(permission.flag))
		.map(permission => permission.label);
}

function getMemberOverwriteIds(member) {
	const ids = new Set();

	if (member?.id) {
		ids.add(member.id);
	}

	for (const roleId of member?.roles?.cache?.keys?.() || []) {
		ids.add(roleId);
	}

	return ids;
}

function hasExplicitManageRolesAllow(channel, member) {
	if (!channel?.permissionOverwrites?.cache || !member) {
		return false;
	}

	for (const overwriteId of getMemberOverwriteIds(member)) {
		const overwrite = channel.permissionOverwrites.cache.get(overwriteId);

		if (overwrite?.allow?.has(PermissionFlagsBits.ManageRoles)) {
			return true;
		}
	}

	return false;
}

function getOverwriteAuthorityPermissions(guild, channel, member) {
	const parent = channel.parent || guild.channels.cache.get(channel.parentId);

	if (parent?.permissionsFor) {
		return parent.permissionsFor(member);
	}

	return member?.permissions || null;
}

function canApplyFullQuarantineOverwrite(guild, channel) {
	const member = guild.members.me;

	if (!member || !canEditPermissionOverwrites(guild, channel)) {
		return false;
	}

	if (member.permissions.has(PermissionFlagsBits.Administrator)) {
		return true;
	}

	if (hasExplicitManageRolesAllow(channel, member)) {
		return true;
	}

	// Discord's effective channel permission can come from a category, but an
	// unsynced child may differ. Require authority for every deny bit before
	// claiming the bot can apply the complete quarantine policy.
	const permissions = getOverwriteAuthorityPermissions(guild, channel, member);

	return getQuarantineDenyPermissions(channel)
		.every(permission => permissions?.has(permission.flag));
}

function getConflictingAllowDetails(channel, quarantineRoleId, ignoredOverwriteIds = new Set()) {
	// A direct member or other-role allow can defeat the quarantine role's deny.
	// Report those conflicts instead of presenting the overwrite as sufficient.
	const details = {
		hasMemberSpecificAllows: false,
		permissionLabels: [],
		roleIds: [],
	};

	for (const overwrite of channel.permissionOverwrites.cache.values()) {
		if (overwrite.id === quarantineRoleId) {
			continue;
		}

		if (ignoredOverwriteIds.has(overwrite.id)) {
			continue;
		}

		if (overwrite.id === channel.guild.id) {
			continue;
		}

		const permissionLabels = getOverwriteConflictAllowLabels(overwrite);

		if (!permissionLabels.length) {
			continue;
		}

		details.permissionLabels.push(...permissionLabels);

		if (channel.guild.roles.cache.has(overwrite.id)) {
			details.roleIds.push(overwrite.id);
		} else {
			details.hasMemberSpecificAllows = true;
		}
	}

	return details;
}

async function auditRaidConfiguration(guild, config = null) {
	const raidConfig = config || await getRaidConfig(guild.id);
	const issues = {
		errors: [],
		hierarchy: [],
		warnings: [],
		ok: [],
		stats: {
			conflictingAllows: createChannelTypeStats(),
			conflictingAllowPermissions: new Map(),
			conflictingAllowRoles: new Map(),
			conflictingAllowHasMemberSpecific: false,
			conflictingAllowLocations: [],
			limitedFullQuarantineSync: createChannelTypeStats(),
			limitedFullQuarantineSyncLocations: [],
			missingQuarantineOverwrites: createChannelTypeStats(),
			missingOverwriteEditPermission: createChannelTypeStats(),
			missingOverwriteEditPermissionLocations: [],
			unsyncedChildren: 0,
		},
	};

	await guild.members.fetchMe().catch(() => null);
	await guild.roles.fetch().catch(() => null);
	await guild.channels.fetch().catch(() => null);

	const botMember = guild.members.me;
	const quarantineRole = raidConfig.quarantineRoleId ? guild.roles.cache.get(raidConfig.quarantineRoleId) : null;
	const moderatorRole = raidConfig.moderatorRoleId ? guild.roles.cache.get(raidConfig.moderatorRoleId) : null;
	const alertChannel = await fetchChannel(guild, raidConfig.alertChannelId);
	const reportChannel = await fetchChannel(guild, raidConfig.reportChannelId);
	const administratorRoles = getAdministratorRoles(guild);
	const elevatedManagedApplicationRoles = getElevatedManagedApplicationRoles(guild, botMember);
	const hierarchyLimitedApplicationRoles = getHierarchyLimitedManagedApplicationRoles(guild, botMember);
	const hierarchyLimitedRoles = getHierarchyLimitedRoles(guild, botMember);

	const configurationIssue = getRaidConfigurationIssue(raidConfig);

	if (!raidConfig.enabled && configurationIssue) {
		addAuditIssue(issues.warnings, `Raid protection is disabled. Improper configuration.`, configurationIssue);
	} else if (!raidConfig.enabled) {
		addAuditIssue(issues.warnings, `Raid protection is disabled. Ready to enable.`);
	} else {
		addAuditIssue(issues.ok, `Raid protection is enabled.`);
	}

	addAuditIssue(
		issues.hierarchy,
		`Elevated roles are roles with higher-risk permissions.`,
		formatPermissionLabelList(ELEVATED_ROLE_PERMISSIONS),
	);

	if (!botMember) {
		addAuditIssue(issues.errors, `Hachi could not resolve its own server member record.`);
	} else if (!hierarchyLimitedRoles.length) {
		addAuditIssue(
			issues.hierarchy,
			`Hachi is above all roles.`,
			`Max enforcement; keep staff above Hachi if bot-compromise containment matters more.`,
		);
	} else {
		addAuditIssue(
			issues.hierarchy,
			`Actions may fail due to role hierarchy or elevated permissions:`,
			`${formatRoleList(hierarchyLimitedRoles, 6)}. This is fine for trusted staff.`,
		);
	}

	if (hierarchyLimitedApplicationRoles.length) {
		addAuditIssue(
			issues.hierarchy,
			`Application role(s) may limit Hachi by hierarchy.`,
			`Actions may fail against application members whose highest role is ${formatRoleList(hierarchyLimitedApplicationRoles, 6)}.`,
		);
	}

	if (elevatedManagedApplicationRoles.length) {
		addAuditIssue(
			issues.hierarchy,
			`Elevated application role(s):`,
			await buildElevatedApplicationRoleDetail(guild, botMember, elevatedManagedApplicationRoles),
		);
	}

	if (administratorRoles.length) {
		addAuditIssue(
			issues.hierarchy,
			`Administrator roles bypass channel quarantine:`,
			formatRoleList(administratorRoles, 6),
		);
	}

	if (!alertChannel) {
		addAuditIssue(issues.errors, `Alert channel is not configured or cannot be fetched.`);
	} else if (!canSendToChannel(guild, alertChannel)) {
		addAuditIssue(issues.errors, `Hachi cannot send embeds in the alert channel.`, `Channel: #${alertChannel.name || alertChannel.id}`);
	} else {
		addAuditIssue(issues.ok, `Alert channel is reachable.`);
	}

	if (!reportChannel) {
		addAuditIssue(issues.errors, `Report channel is not configured or cannot be fetched.`);
	} else if (!canSendToChannel(guild, reportChannel)) {
		addAuditIssue(issues.errors, `Hachi cannot send embeds in the report channel.`, `Channel: #${reportChannel.name || reportChannel.id}`);
	} else {
		addAuditIssue(issues.ok, `Report channel is reachable.`);
	}

	if (raidConfig.actionQuarantine) {
		if (!quarantineRole) {
			addAuditIssue(issues.errors, `Quarantine action is enabled, but the quarantine role is missing.`);
		} else if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles)) {
			addAuditIssue(issues.errors, `Hachi needs Manage Roles to assign the quarantine role.`);
		} else if (quarantineRole.comparePositionTo(botMember.roles.highest) >= 0) {
			addAuditIssue(issues.errors, `The quarantine role must be below Hachi's highest role.`);
		} else {
			addAuditIssue(issues.ok, `Quarantine role is assignable by Hachi.`);
		}
	}

	if (quarantineRole) {
		const quarantineRiskPermissions = getRolePermissionLabels(quarantineRole, QUARANTINE_RISK_PERMISSIONS);

		if (quarantineRole.permissions.has(PermissionFlagsBits.Administrator)) {
			addAuditIssue(issues.errors, `The quarantine role has Administrator and will bypass channel quarantine.`);
		} else if (quarantineRiskPermissions.length) {
			addAuditIssue(
				issues.hierarchy,
				`Quarantine role has elevated permission(s):`,
				quarantineRiskPermissions.join(`, `),
			);
		} else {
			addAuditIssue(issues.hierarchy, `Quarantine role has no obvious elevated permissions.`);
		}
	}

	if (moderatorRole && botMember?.roles?.highest) {
		if (moderatorRole.comparePositionTo(botMember.roles.highest) >= 0) {
			addAuditIssue(
				issues.hierarchy,
				`Moderator alert role may limit Hachi by hierarchy.`,
				`Good containment; hierarchy-limited actions may fail against members whose highest role is ${roleLabel(moderatorRole)}.`,
			);
		} else {
			addAuditIssue(
				issues.hierarchy,
				`Moderator alert role is below Hachi.`,
				`Hachi can act on those members; move staff above Hachi if containment matters more.`,
			);
		}
	}

	if (raidConfig.actionTimeout) {
		if (!botMember?.permissions.has(PermissionFlagsBits.ModerateMembers)) {
			addAuditIssue(issues.errors, `Timeout action is enabled, but Hachi lacks Timeout Members.`);
		} else {
			addAuditIssue(issues.ok, `Timeout permission is available.`);
		}
	}

	if (raidConfig.actionDelete) {
		if (!botMember?.permissions.has(PermissionFlagsBits.ManageMessages)) {
			addAuditIssue(issues.errors, `Delete spam action is enabled, but Hachi lacks Manage Messages.`);
		} else {
			addAuditIssue(issues.ok, `Manage Messages permission is available.`);
		}
	}

	if (quarantineRole) {
		const ignoredConflictOverwriteIds = getMemberOverwriteIds(botMember);

		for (const channel of guild.channels.cache.values()) {
			if (!MODERATED_CHANNEL_TYPES.has(channel.type)) {
				continue;
			}

			if (channel.type !== ChannelType.GuildCategory && channel.parentId && channel.permissionsLocked === false) {
				issues.stats.unsyncedChildren += 1;
			}

			const needsQuarantineOverwrite = channelNeedsQuarantineOverwrite(channel, quarantineRole.id);

			if (needsQuarantineOverwrite) {
				incrementChannelTypeStats(issues.stats.missingQuarantineOverwrites, channel);
			}

			if (!canEditPermissionOverwrites(guild, channel)) {
				incrementChannelTypeStats(issues.stats.missingOverwriteEditPermission, channel);
				addSampledLocation(issues.stats.missingOverwriteEditPermissionLocations, channel);
			} else if (needsQuarantineOverwrite && !canApplyFullQuarantineOverwrite(guild, channel)) {
				incrementChannelTypeStats(issues.stats.limitedFullQuarantineSync, channel);
				addSampledLocation(issues.stats.limitedFullQuarantineSyncLocations, channel);
			}

			const conflictingAllowDetails = getConflictingAllowDetails(
				channel,
				quarantineRole.id,
				ignoredConflictOverwriteIds,
			);

			if (conflictingAllowDetails.roleIds.length || conflictingAllowDetails.hasMemberSpecificAllows) {
				incrementChannelTypeStats(issues.stats.conflictingAllows, channel);
				addSampledLocation(issues.stats.conflictingAllowLocations, channel);
				issues.stats.conflictingAllowHasMemberSpecific = issues.stats.conflictingAllowHasMemberSpecific ||
					conflictingAllowDetails.hasMemberSpecificAllows;

				for (const roleId of conflictingAllowDetails.roleIds) {
					incrementCount(issues.stats.conflictingAllowRoles, roleId);
				}

				for (const permissionLabel of conflictingAllowDetails.permissionLabels) {
					incrementCount(issues.stats.conflictingAllowPermissions, permissionLabel);
				}
			}
		}

		const missingOverwriteText = formatChannelTypeStats(issues.stats.missingQuarantineOverwrites);
		const conflictingAllowsText = formatChannelTypeStats(issues.stats.conflictingAllows);
		const limitedFullQuarantineSyncText = formatChannelTypeStats(issues.stats.limitedFullQuarantineSync);
		const missingOverwriteEditPermissionText = formatChannelTypeStats(issues.stats.missingOverwriteEditPermission);

		if (hasChannelTypeStats(issues.stats.missingQuarantineOverwrites)) {
			addAuditIssue(
				issues.warnings,
				`${missingOverwriteText} ${channelTypeStatsVerb(issues.stats.missingQuarantineOverwrites, `does`, `do`)} not directly deny all channel permissions for the quarantine role.`,
			);
		} else {
			addAuditIssue(issues.ok, `Quarantine role has full direct channel denies on checked channels/categories.`);
		}

		if (hasChannelTypeStats(issues.stats.missingOverwriteEditPermission)) {
			addAuditIssue(
				issues.warnings,
				`Hachi cannot edit permission overwrites in ${missingOverwriteEditPermissionText}.`,
				buildOverwritePermissionWarningDetail(issues.stats.missingOverwriteEditPermissionLocations),
			);
		} else {
			addAuditIssue(issues.ok, `Overwrite sync permission is available on checked channels/categories.`);
		}

		if (hasChannelTypeStats(issues.stats.limitedFullQuarantineSync)) {
			addAuditIssue(
				issues.warnings,
				`Hachi can edit overwrites in ${limitedFullQuarantineSyncText}, but cannot apply full quarantine denies there.`,
				buildFullQuarantineSyncWarningDetail(issues.stats.limitedFullQuarantineSyncLocations),
			);
		} else if (!hasChannelTypeStats(issues.stats.missingOverwriteEditPermission)) {
			addAuditIssue(issues.ok, `Full quarantine overwrite sync is available on checked channels/categories.`);
		}

		if (hasChannelTypeStats(issues.stats.conflictingAllows)) {
			const permissionText = formatCountedLabels(issues.stats.conflictingAllowPermissions);
			const conflictingRoleText = formatCountedRoles(guild, issues.stats.conflictingAllowRoles);
			const conflictVerb = channelTypeStatsVerb(issues.stats.conflictingAllows, `has`, `have`);

			addAuditIssue(
				issues.warnings,
				`${conflictingAllowsText} ${conflictVerb} risky explicit channel/category allows that may weaken full-deny quarantine in some server layouts.`,
				buildConflictingAllowDetail(
					permissionText,
					conflictingRoleText,
					issues.stats.conflictingAllowLocations,
					issues.stats.conflictingAllowHasMemberSpecific,
				),
			);

			addAuditIssue(
				issues.hierarchy,
				`Roles or members with explicit channel/category allows may override quarantine denies.`,
				conflictingRoleText === `None` ? `Review member-specific overwrites on affected channels.` : `Review: ${conflictingRoleText}.`,
			);
		}

		if (issues.stats.unsyncedChildren) {
			addAuditIssue(issues.warnings, `${issues.stats.unsyncedChildren} child channel(s) are unsynced from their category and should be reviewed manually.`);
		}
	}

	return issues;
}

async function syncQuarantineOverwrites(guild, config = null) {
	// Apply only where Hachi can set the entire deny policy. A partial overwrite
	// would make the server appear protected while leaving some actions usable.
	const raidConfig = config || await getRaidConfig(guild.id);

	if (!raidConfig.quarantineRoleId) {
		return {
			applied: 0,
			errors: [`No quarantine role is configured.`],
			skipped: 0,
		};
	}

	await guild.members.fetchMe().catch(() => null);
	await guild.channels.fetch().catch(() => null);

	const role = guild.roles.cache.get(raidConfig.quarantineRoleId);

	if (!role) {
		return {
			applied: 0,
			errors: [`Configured quarantine role could not be found.`],
			skipped: 0,
		};
	}

	let applied = 0;
	let skipped = 0;
	const errors = [];

	for (const channel of guild.channels.cache.values()) {
		if (!MODERATED_CHANNEL_TYPES.has(channel.type)) {
			continue;
		}

		if (!canEditPermissionOverwrites(guild, channel)) {
			skipped += 1;
			errors.push(`${channelAuditLabel(channel)}: missing Manage Permissions (Manage Roles) for overwrites.`);
			continue;
		}

		if (!canApplyFullQuarantineOverwrite(guild, channel)) {
			skipped += 1;
			errors.push(
				`${channelAuditLabel(channel)}: full quarantine sync needs Administrator` +
				` or an explicit Manage Permissions allow for Hachi on this category/channel.`,
			);
			continue;
		}

		try {
			await channel.permissionOverwrites.edit(role.id, getQuarantineOverwriteDenies(channel), {
				reason: `Raid protection quarantine overwrite sync`,
			});
			applied += 1;
		} catch (err) {
			skipped += 1;
			errors.push(`#${channel.name || channel.id}: ${err.message}`);
		}
	}

	return {
		applied,
		errors,
		skipped,
	};
}

function formatAuditLines(items) {
	if (!items.length) {
		return `None`;
	}

	return trimForDiscord(items.map(item => item.detail ? `- ${item.message} ${item.detail}` : `- ${item.message}`).join(`\n`));
}

function buildRaidAuditEmbed(config, audit, { drill = false } = {}) {
	const color = audit.errors.length ? RAID_COLOR : audit.warnings.length ? RAID_WARN_COLOR : RAID_OK_COLOR;

	return new EmbedBuilder()
		.setColor(drill ? RAID_DRILL_COLOR : color)
		.setTitle(drill ? `Raid Drill` : `Raid Audit`)
		.setDescription(drill ? `No administrative actions were performed and no roles were pinged.` : `Current raid-protection readiness.`)
		.addFields(
			{ name: `Configuration`, value: `Enabled: ${formatYesNo(config.enabled)}\nActions: ${buildActionSummary(config)}`, inline: false },
			{ name: `Role Hierarchy`, value: formatAuditLines(audit.hierarchy || []), inline: false },
			{ name: `Errors`, value: formatAuditLines(audit.errors), inline: false },
			{ name: `Warnings`, value: formatAuditLines(audit.warnings), inline: false },
			{ name: `Ready`, value: formatAuditLines(audit.ok), inline: false },
		);
}

function getUserLabel(user) {
	const tag = user.username || user.displayName || user.userId;

	return `${tag} (${user.userId})`;
}

async function recordIncidentUser(incident, guild, userId, actions = {}, joinedAt = null) {
	const member = await guild.members.fetch(userId).catch(() => null);
	const user = member?.user || await guild.client.users.fetch(userId).catch(() => null);

	return RaidIncidentUsers.create({
		incidentId: incident.id,
		guildId: guild.id,
		userId,
		displayName: member?.displayName || user?.globalName || user?.displayName || user?.username || null,
		username: user?.tag || user?.username || null,
		joinedAt,
		actionTaken: serializeJson(actions.taken || []),
		actionError: serializeJson(actions.errors || []),
		releasedAt: null,
	});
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

async function stripRemovableRolesForAdminContainment(guild, member, config, botMember, reason) {
	const memberRoles = [...(member.roles?.cache?.values?.() || [])].filter(role => role.id !== guild.id);
	const remainingAdminRoles = memberRoles.filter(role =>
		role.permissions?.has(PermissionFlagsBits.Administrator) &&
		(role.managed || role.comparePositionTo(botMember.roles.highest) >= 0),
	);

	// Check for unremovable Administrator roles before modifying any roles.
	// Stripping lower roles when an Administrator role stays on the member
	// provides zero containment and leaves partial role loss behind.
	if (remainingAdminRoles.length) {
		return {
			error: null,
			remainingAdminRoles: remainingAdminRoles.map(role => ({ id: role.id, name: role.name })),
			strippedRoles: [],
		};
	}

	const removableRoles = memberRoles.filter(role =>
		role.id !== config.quarantineRoleId &&
		!role.managed &&
		role.comparePositionTo(botMember.roles.highest) < 0,
	);
	const strippedRoles = [];
	let error = null;

	if (removableRoles.length) {
		try {
			await member.roles.remove(removableRoles, reason);
			for (const role of removableRoles) {
				strippedRoles.push({ id: role.id, name: role.name });
			}
		} catch (err) {
			error = `Failed to strip elevated roles: ${err.message}`;
		}
	}

	return {
		error,
		remainingAdminRoles: [],
		strippedRoles,
	};
}

async function applyConfiguredUserActions(guild, config, userId, reason, { member: providedMember = null, stripAdminRoles = false } = {}) {
	const taken = [];
	const errors = [];
	const member = providedMember || await guild.members.fetch(userId).catch(() => null);

	if (!member) {
		return {
			taken,
			errors: [`Member could not be fetched.`],
		};
	}

	if (member.id === guild.ownerId) {
		return {
			taken,
			errors: [`Discord does not allow bots to restrict the server owner.`],
		};
	}

	const botMember = await resolveBotMember(guild);

	if (stripAdminRoles && isAdministratorMember(guild, member)) {
		if (!botMember?.permissions?.has(PermissionFlagsBits.ManageRoles)) {
			errors.push(`Hachi needs Manage Roles to strip elevated roles from an Administrator.`);
		} else {
			const stripResult = await stripRemovableRolesForAdminContainment(guild, member, config, botMember, reason);
			if (stripResult.strippedRoles.length) {
				taken.push(`admin_roles_stripped:${stripResult.strippedRoles.map(role => role.name).join(`, `)}`);
			}
			if (stripResult.error) {
				errors.push(stripResult.error);
			}
			if (stripResult.remainingAdminRoles.length) {
				errors.push(
					`Administrator role(s) above Hachi or managed could not be stripped: ${stripResult.remainingAdminRoles.map(role => role.name).join(`, `)}` +
					` (channel quarantine is bypassed until those roles are removed).`,
				);
			}
		}
	}

	if (config.actionQuarantine && config.quarantineRoleId) {
		const roleCheck = await validateQuarantineRole(guild, config.quarantineRoleId, { botMember });
		if (!roleCheck.ok) {
			errors.push(`Quarantine skipped: ${roleCheck.reason}`);
		} else {
			try {
				await member.roles.add(roleCheck.role.id, reason);
				taken.push(`quarantine_role`);
			} catch (err) {
				errors.push(`Quarantine failed: ${err.message}`);
			}
		}
	}

	if (config.actionTimeout) {
		try {
			await member.timeout(config.timeoutMinutes * 60 * 1000, reason);
			taken.push(`timeout`);
		} catch (err) {
			errors.push(`Timeout failed: ${err.message}`);
		}
	}

	return { taken, errors };
}

async function deleteIncidentMessage(entry) {
	if (!entry.message?.deletable) {
		return null;
	}

	await entry.message.delete().catch(err => {
		throw new Error(`Delete failed for ${entry.messageId}: ${err.message}`);
	});

	return new Date();
}

async function fileExistsAsync(filePath) {
	try {
		await fs.promises.access(filePath);
		return true;
	} catch {
		return false;
	}
}

async function getDirectorySizeBytes(directoryPath) {
	let total = 0;

	try {
		const entries = await fs.promises.readdir(directoryPath, { withFileTypes: true });
		for (const entry of entries) {
			const fullPath = path.join(directoryPath, entry.name);
			if (entry.isDirectory()) {
				total += await getDirectorySizeBytes(fullPath);
			} else if (entry.isFile()) {
				const stats = await fs.promises.stat(fullPath).catch(() => null);
				total += stats?.size || 0;
			}
		}
	} catch {
		return 0;
	}

	return total;
}

async function downloadBoundedBuffer(url, maxBytes) {
	const response = await fetch(url, {
		signal: globalThis.AbortSignal.timeout(ARCHIVE_FETCH_TIMEOUT_MS),
	});

	if (!response.ok) {
		throw new Error(`HTTP ${response.status} while downloading attachment`);
	}

	const declaredLength = Number(response.headers?.get?.(`content-length`) || 0);
	if (declaredLength > maxBytes) {
		await response.body?.cancel?.().catch(() => null);
		return null;
	}

	if (!response.body?.getReader) {
		const buffer = Buffer.from(await response.arrayBuffer());
		return buffer.length <= maxBytes ? buffer : null;
	}

	const reader = response.body.getReader();
	const chunks = [];
	let receivedBytes = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}

			receivedBytes += value.byteLength;
			if (receivedBytes > maxBytes) {
				await reader.cancel().catch(() => null);
				return null;
			}

			chunks.push(Buffer.from(value));
		}
	} finally {
		reader.releaseLock?.();
	}

	return Buffer.concat(chunks, receivedBytes);
}

async function pruneOldRaidEvidence(now = Date.now()) {
	if (!await fileExistsAsync(evidenceRoot)) {
		return 0;
	}

	let removed = 0;
	const cutoff = now - EVIDENCE_RETENTION_MS;
	const guildEntries = await fs.promises.readdir(evidenceRoot, { withFileTypes: true }).catch(() => []);

	for (const guildEntry of guildEntries) {
		if (!guildEntry.isDirectory()) {
			continue;
		}
		const guildDir = path.join(evidenceRoot, guildEntry.name);
		const incidentEntries = await fs.promises.readdir(guildDir, { withFileTypes: true }).catch(() => []);

		for (const incidentEntry of incidentEntries) {
			if (!incidentEntry.isDirectory()) {
				continue;
			}
			const incidentDir = path.join(guildDir, incidentEntry.name);
			const stats = await fs.promises.stat(incidentDir).catch(() => null);
			if (stats && stats.mtimeMs < cutoff) {
				await fs.promises.rm(incidentDir, { force: true, recursive: true }).catch(() => null);
				removed += 1;
			}
		}
	}

	return removed;
}

async function archiveAttachment(incident, entry, attachment) {
	const existingAttachmentRecord = await RaidIncidentFiles.findOne({
		where: {
			incidentId: incident.id,
			messageId: entry.messageId,
			attachmentId: attachment.id,
		},
	});
	if (existingAttachmentRecord &&
		(!attachment.url || attachment.size > MAX_ARCHIVE_ATTACHMENT_BYTES ||
			(existingAttachmentRecord.localPath && await fileExistsAsync(existingAttachmentRecord.localPath)))) {
		return existingAttachmentRecord;
	}

	const incidentBytes = await getDirectorySizeBytes(getEvidenceDirectory(incident.guildId, incident.id));
	const totalBytes = incidentBytes < MAX_INCIDENT_ARCHIVE_BYTES ? await getDirectorySizeBytes(evidenceRoot) : MAX_TOTAL_EVIDENCE_BYTES;
	const remainingBudget = Math.min(
		MAX_ARCHIVE_ATTACHMENT_BYTES,
		MAX_INCIDENT_ARCHIVE_BYTES - incidentBytes,
		MAX_TOTAL_EVIDENCE_BYTES - totalBytes,
	);

	if (!attachment.url || attachment.size > MAX_ARCHIVE_ATTACHMENT_BYTES || remainingBudget <= 0 || attachment.size > remainingBudget) {
		return RaidIncidentFiles.create({
			incidentId: incident.id,
			guildId: incident.guildId,
			messageId: entry.messageId,
			attachmentId: attachment.id,
			filename: attachment.filename || `attachment`,
			contentType: attachment.contentType,
			size: attachment.size || 0,
			hash: null,
			localPath: null,
			originalUrl: attachment.url,
			seenCount: 1,
		});
	}

	const buffer = await downloadBoundedBuffer(attachment.url, remainingBudget);
	if (!buffer) {
		return RaidIncidentFiles.create({
			incidentId: incident.id,
			guildId: incident.guildId,
			messageId: entry.messageId,
			attachmentId: attachment.id,
			filename: attachment.filename || `attachment`,
			contentType: attachment.contentType,
			size: attachment.size || 0,
			hash: null,
			localPath: null,
			originalUrl: attachment.url,
			seenCount: 1,
		});
	}

	const hash = crypto.createHash(`sha256`).update(buffer).digest(`hex`);
	const existingFile = await RaidIncidentFiles.findOne({
		where: {
			incidentId: incident.id,
			hash,
		},
	});
	let localPath = existingFile?.localPath;
	if (!localPath || !await fileExistsAsync(localPath)) {
		const directory = path.join(getEvidenceDirectory(incident.guildId, incident.id), `files`);
		await fs.promises.mkdir(directory, { recursive: true });
		const filename = `${hash.slice(0, 12)}-${sanitizeFilename(attachment.filename)}`;
		localPath = path.join(directory, filename);
		await fs.promises.writeFile(localPath, buffer);
		if (existingFile) {
			await existingFile.update({ localPath });
		}
	}
	if (existingAttachmentRecord) {
		await existingAttachmentRecord.update({ hash, localPath });
		return existingAttachmentRecord;
	}
	if (existingFile) {
		await existingFile.increment(`seenCount`);
	}

	// Reuse the bytes on disk, but keep one ledger row per message attachment so
	// every incident report can locate that message's archived evidence.
	return RaidIncidentFiles.create({
		incidentId: incident.id,
		guildId: incident.guildId,
		messageId: entry.messageId,
		attachmentId: attachment.id,
		filename: attachment.filename || path.basename(localPath),
		contentType: attachment.contentType,
		size: attachment.size || buffer.length,
		hash,
		localPath,
		originalUrl: attachment.url,
		seenCount: 1,
	});
}

async function archiveMessageAttachments(incident, entry) {
	const archived = [];

	for (const attachment of entry.attachments) {
		try {
			archived.push(await archiveAttachment(incident, entry, attachment));
		} catch (err) {
			warn(`Failed to archive raid attachment ${attachment.id}: ${err.message}`, {
				meta: {
					guildId: incident.guildId,
					incidentId: incident.id,
					messageId: entry.messageId,
				},
				module: `raid`,
			});
		}
	}

	return archived;
}

async function recordIncidentMessage(incident, entry, deletedAt = null) {
	const [record] = await RaidIncidentMessages.findOrCreate({
		defaults: {
			incidentId: incident.id,
			guildId: incident.guildId,
			messageId: entry.messageId,
			channelId: entry.channelId,
			userId: entry.userId,
			content: entry.content,
			contentHash: entry.contentHash,
			attachmentsJson: serializeJson(entry.attachments),
			embedsJson: serializeJson(entry.embeds),
			linksJson: serializeJson(entry.links),
			deletedAt,
			createdAt: entry.createdAt,
		},
		where: {
			incidentId: incident.id,
			messageId: entry.messageId,
		},
	});

	return record;
}

function summarizeMessageEntries(entries) {
	const uniqueContent = new Set(entries.map(entry => entry.contentHash).filter(Boolean));
	const attachmentCount = entries.reduce((total, entry) => total + entry.attachments.length, 0);
	const embedCount = entries.reduce((total, entry) => total + entry.embeds.length, 0);

	return {
		messageCount: entries.length,
		uniqueContentCount: uniqueContent.size,
		attachmentCount,
		embedCount,
	};
}

function formatAlertActionWarnings(summary) {
	const failures = Number(summary?.actionFailures) || 0;
	const uniqueErrors = Array.isArray(summary?.actionErrors) ?
		[...new Set(summary.actionErrors.filter(Boolean))] :
		[];

	if (!failures && !uniqueErrors.length) {
		return null;
	}

	const shown = uniqueErrors.slice(0, 5).map(message => `- ${message}`);
	const lines = [
		`Hachi could not complete all containment actions (${failures || uniqueErrors.length} failure(s)). Manual intervention may be required.`,
		...shown,
	];

	if (uniqueErrors.length > shown.length) {
		lines.push(`- +${uniqueErrors.length - shown.length} more unique error(s)`);
	}

	return trimForDiscord(lines.join(`\n`));
}

function buildRaidAlertEmbed(incident, config, summary, { drill = false } = {}) {
	const embed = new EmbedBuilder()
		.setColor(drill ? RAID_DRILL_COLOR : RAID_COLOR)
		.setTitle(drill ? `Raid Drill Alert` : `Raid Protection Triggered`)
		.setDescription(drill ? `This is a dry run. No administrative actions were performed.` : `Hachi detected suspicious activity and opened an incident.`)
		.addFields(
			{ name: `Incident`, value: `#${incident.id}`, inline: true },
			{ name: `Trigger`, value: formatTriggerType(incident.triggerType), inline: true },
			{ name: `Actions`, value: buildActionSummary(config), inline: true },
		)
		.setTimestamp(new Date());

	if (summary.userCount !== undefined) {
		embed.addFields({ name: `Users`, value: String(summary.userCount), inline: true });
	}

	if (summary.messageCount !== undefined) {
		embed.addFields(
			{ name: `Messages`, value: String(summary.messageCount), inline: true },
			{ name: `Unique Content`, value: String(summary.uniqueContentCount || 0), inline: true },
			{ name: `Attachments`, value: String(summary.attachmentCount || 0), inline: true },
		);
	}

	if (!drill) {
		const actionWarnings = formatAlertActionWarnings(summary);
		if (actionWarnings) {
			embed.addFields({
				name: `Containment Warnings`,
				value: actionWarnings,
				inline: false,
			});
		}
	}

	return embed;
}

async function updateIncidentSummary(incident, summary) {
	incident.summary = serializeJson(summary);
	await incident.save();
	return summary;
}

async function createMessageSpamIncident(guild, config, userId, entries) {
	const uniqueEntries = [...new Map(entries.map(entry => [entry.messageId, entry])).values()];
	const member = await guild.members.fetch(userId).catch(() => null);
	const elevatedMember = isElevatedMember(guild, member, config);
	const alertOnlyStaff = elevatedMember && normalizeStaffSpamAction(config.staffSpamAction) !== STAFF_SPAM_ACTIONS.CONTAIN;
	const initialSummary = {
		triggerUserId: userId,
		...summarizeMessageEntries(uniqueEntries),
		actionFailures: 0,
		archivedFiles: 0,
		deletedMessages: 0,
		staffAlertOnly: alertOnlyStaff,
	};
	const incident = await RaidIncidents.create({
		guildId: guild.id,
		triggerType: `message_spam`,
		status: `open`,
		startedAt: new Date(),
		endedAt: null,
		summary: serializeJson(initialSummary),
	});
	const actions = alertOnlyStaff ?
		{ taken: [`staff_alert_only`], errors: [] } :
		await applyConfiguredUserActions(guild, config, userId, `Raid protection incident #${incident.id}`, {
			member,
			stripAdminRoles: elevatedMember && normalizeStaffSpamAction(config.staffSpamAction) === STAFF_SPAM_ACTIONS.CONTAIN,
		});

	await recordIncidentUser(incident, guild, userId, actions);

	let archivedFiles = 0;
	let deletedMessages = 0;

	for (const entry of uniqueEntries) {
		const archived = await archiveMessageAttachments(incident, entry);
		archivedFiles += archived.length;

		let deletedAt = null;

		if (config.actionDelete && !alertOnlyStaff) {
			try {
				deletedAt = await deleteIncidentMessage(entry);

				if (deletedAt) {
					deletedMessages += 1;
				}
			} catch (err) {
				warn(err.message, { module: `raid` });
			}
		}

		await recordIncidentMessage(incident, entry, deletedAt);
	}

	const summary = await updateIncidentSummary(incident, {
		...initialSummary,
		actionErrors: [...new Set(actions.errors)].slice(0, 10),
		actionFailures: actions.errors.length,
		archivedFiles,
		deletedMessages,
	});
	const content = config.moderatorRoleId ? `<@&${config.moderatorRoleId}>` : null;
	const alertEmbed = buildRaidAlertEmbed(incident, config, summary);
	if (alertOnlyStaff) {
		alertEmbed.addFields({
			name: `Staff Policy`,
			value: `Alert only: automated actions were skipped for an elevated/staff member.`,
			inline: false,
		});
	}

	await sendConfiguredAlert(guild, config, {
		allowedMentions: config.moderatorRoleId ? { roles: [config.moderatorRoleId] } : { parse: [] },
		content,
		embeds: [alertEmbed],
	}).catch(err => warn(`Failed to send raid alert for incident ${incident.id}: ${err.message}`));

	info(`Raid incident #${incident.id} created for message spam.`, {
		meta: {
			guildId: guild.id,
			incidentId: incident.id,
			summary,
			userId,
		},
		module: `raid`,
	});

	return incident;
}

async function appendMessageToActiveIncident(guild, config, incident, entry) {
	const member = await guild.members.fetch(entry.userId).catch(() => null);
	const elevatedMember = isElevatedMember(guild, member, config);
	const alertOnlyStaff = elevatedMember && normalizeStaffSpamAction(config.staffSpamAction) !== STAFF_SPAM_ACTIONS.CONTAIN;

	await archiveMessageAttachments(incident, entry);
	let deletedAt = null;
	if (config.actionDelete && !alertOnlyStaff) {
		try {
			deletedAt = await deleteIncidentMessage(entry);
		} catch (err) {
			warn(err.message, { module: `raid` });
		}
	}
	await recordIncidentMessage(incident, entry, deletedAt);
}

async function appendJoinToActiveIncident(guild, config, incident, entry) {
	const existing = await RaidIncidentUsers.findOne({
		where: {
			incidentId: incident.id,
			userId: entry.userId,
		},
	});
	if (existing) {
		return;
	}

	const actions = await applyConfiguredUserActions(guild, config, entry.userId, `Raid protection incident #${incident.id}`);
	await recordIncidentUser(incident, guild, entry.userId, actions, entry.joinedAt);
}

async function createJoinSpikeIncident(guild, config, entries) {
	const uniqueEntries = [...new Map(entries.map(entry => [entry.userId, entry])).values()];
	const initialSummary = {
		userCount: uniqueEntries.length,
		actionFailures: 0,
	};
	const incident = await RaidIncidents.create({
		guildId: guild.id,
		triggerType: `join_spike`,
		status: `open`,
		startedAt: new Date(),
		endedAt: null,
		summary: serializeJson(initialSummary),
	});
	let actionFailures = 0;
	const actionErrors = new Set();

	for (const entry of uniqueEntries) {
		const actions = await applyConfiguredUserActions(guild, config, entry.userId, `Raid protection incident #${incident.id}`);
		actionFailures += actions.errors.length;
		for (const errMessage of actions.errors) {
			if (actionErrors.size < 10) {
				actionErrors.add(errMessage);
			}
		}
		await recordIncidentUser(incident, guild, entry.userId, actions, entry.joinedAt);
	}

	const summary = await updateIncidentSummary(incident, {
		...initialSummary,
		actionErrors: [...actionErrors],
		actionFailures,
	});
	const content = config.moderatorRoleId ? `<@&${config.moderatorRoleId}>` : null;

	await sendConfiguredAlert(guild, config, {
		allowedMentions: config.moderatorRoleId ? { roles: [config.moderatorRoleId] } : { parse: [] },
		content,
		embeds: [buildRaidAlertEmbed(incident, config, summary)],
	}).catch(err => warn(`Failed to send raid alert for incident ${incident.id}: ${err.message}`));

	info(`Raid incident #${incident.id} created for join spike.`, {
		meta: {
			guildId: guild.id,
			incidentId: incident.id,
			summary,
		},
		module: `raid`,
	});

	return incident;
}

async function observeMessageForRaid(message, metadata = null) {
	if (!message.guild) {
		return;
	}
	pruneRaidState();

	const config = await getRaidConfig(message.guild.id, { cached: true });

	if (!config.enabled) {
		return;
	}

	const evidence = buildMessageEvidence(message, metadata);

	if (!evidence) {
		return;
	}

	const key = getBufferKey(evidence.guildId, evidence.userId);
	const windowMs = Math.min(config.messageSpamSeconds, MAX_BUFFER_SECONDS) * 1000;
	// The buffer is a rolling per-user window; cooldowns suppress repeated
	// incidents from the same burst without discarding its first report.
	const activeIncident = getActiveIncident(key);
	if (activeIncident) {
		await appendMessageToActiveIncident(message.guild, config, activeIncident, evidence);
		return;
	}

	const buffered = pruneBuffer(messageBuffers.get(key) || [], windowMs);
	buffered.push(evidence);
	messageBuffers.set(key, buffered);

	if (buffered.length < config.messageSpamCount || isOnCooldown(key)) {
		return;
	}

	const snapshot = buffered.slice();
	messageBuffers.delete(key);
	setCooldown(key);
	const incident = await createMessageSpamIncident(message.guild, config, evidence.userId, snapshot);
	setActiveIncident(key, incident);
}

async function observeGuildMemberAdd(member) {
	pruneRaidState();
	const config = await getRaidConfig(member.guild.id, { cached: true });

	if (!config.enabled) {
		return;
	}

	const key = member.guild.id;
	const cooldownKey = `${key}:join_spike`;
	const joinEntry = {
		createdAt: new Date(),
		userId: member.id,
		joinedAt: member.joinedAt || new Date(),
	};

	const activeIncident = getActiveIncident(cooldownKey);
	if (activeIncident) {
		await appendJoinToActiveIncident(member.guild, config, activeIncident, joinEntry);
		return;
	}

	const windowMs = Math.min(config.joinSpikeSeconds, MAX_BUFFER_SECONDS) * 1000;
	// Join spikes are guild-wide, unlike message spam's per-user window.
	const buffered = pruneBuffer(joinBuffers.get(key) || [], windowMs);
	buffered.push(joinEntry);
	joinBuffers.set(key, buffered);

	if (buffered.length < config.joinSpikeCount || isOnCooldown(cooldownKey)) {
		return;
	}

	const snapshot = buffered.slice();
	joinBuffers.delete(key);
	setCooldown(cooldownKey);
	const incident = await createJoinSpikeIncident(member.guild, config, snapshot);
	setActiveIncident(cooldownKey, incident);
}

async function listRecentIncidents(guildId, limit = 10) {
	return RaidIncidents.findAll({
		limit,
		order: [[`startedAt`, `DESC`]],
		raw: true,
		where: { guildId },
	});
}

async function getIncidentDetails(guildId, incidentId) {
	const incident = await RaidIncidents.findOne({
		raw: true,
		where: {
			guildId,
			id: incidentId,
		},
	});

	if (!incident) {
		return null;
	}

	const [users, messages, files] = await Promise.all([
		RaidIncidentUsers.findAll({
			order: [[`id`, `ASC`]],
			raw: true,
			where: { incidentId: incident.id },
		}),
		RaidIncidentMessages.findAll({
			order: [[`createdAt`, `ASC`]],
			raw: true,
			where: { incidentId: incident.id },
		}),
		RaidIncidentFiles.findAll({
			order: [[`id`, `ASC`]],
			raw: true,
			where: { incidentId: incident.id },
		}),
	]);

	return {
		incident,
		users,
		messages,
		files,
		summary: parseJson(incident.summary, {}),
	};
}

function buildIncidentEmbed(details) {
	const { incident, users, messages, files, summary } = details;
	const userLines = users.slice(0, 10).map(user => `- ${getUserLabel(user)}`);

	return new EmbedBuilder()
		.setColor(RAID_COLOR)
		.setTitle(`Raid Incident #${incident.id}`)
		.setDescription(formatTriggerType(incident.triggerType))
		.addFields(
			{ name: `Status`, value: incident.status, inline: true },
			{ name: `Started`, value: `<t:${Math.floor(new Date(incident.startedAt).getTime() / 1000)}:F>`, inline: true },
			{ name: `Users`, value: String(users.length || summary.userCount || 0), inline: true },
			{ name: `Messages`, value: String(messages.length || summary.messageCount || 0), inline: true },
			{ name: `Files`, value: String(files.length || summary.archivedFiles || 0), inline: true },
			{ name: `Deleted`, value: String(summary.deletedMessages || 0), inline: true },
			{ name: `Affected Users`, value: userLines.length ? trimForDiscord(userLines.join(`\n`)) : `None recorded`, inline: false },
		);
}

function getUniqueMessageSummaries(messages) {
	const seen = new Set();
	const summaries = [];

	for (const message of messages) {
		const attachments = parseJson(message.attachmentsJson, []);
		const links = parseJson(message.linksJson, []);
		const fingerprint = getMessageEvidenceFingerprint(message);

		if (seen.has(fingerprint)) {
			continue;
		}

		seen.add(fingerprint);
		summaries.push({
			content: message.content || `[No text content]`,
			attachmentCount: attachments.length,
			linkCount: links.length,
			channelId: message.channelId,
			messageId: message.messageId,
		});
	}

	return summaries;
}

function buildIncidentReportEmbed(details) {
	const { incident, users, messages, files, summary } = details;
	const uniqueMessages = getUniqueMessageSummaries(messages);
	const messageLines = uniqueMessages.slice(0, 5).map(message => {
		const extras = [
			message.attachmentCount ? `${message.attachmentCount} attachment(s)` : null,
			message.linkCount ? `${message.linkCount} link(s)` : null,
		].filter(Boolean).join(`, `);

		return trimForDiscord(`- ${message.content}${extras ? ` (${extras})` : ``}`, 300);
	});

	return new EmbedBuilder()
		.setColor(RAID_COLOR)
		.setTitle(`Raid Report #${incident.id}`)
		.setDescription(`Post-incident summary for ${formatTriggerType(incident.triggerType)}.`)
		.addFields(
			{ name: `Status`, value: incident.status, inline: true },
			{ name: `Started`, value: `<t:${Math.floor(new Date(incident.startedAt).getTime() / 1000)}:F>`, inline: true },
			{ name: `Users`, value: String(users.length || summary.userCount || 0), inline: true },
			{ name: `Messages`, value: String(messages.length || summary.messageCount || 0), inline: true },
			{ name: `Unique Message Types`, value: String(uniqueMessages.length), inline: true },
			{ name: `Archived Files`, value: String(files.length || summary.archivedFiles || 0), inline: true },
			{ name: `Sampled Unique Messages`, value: messageLines.length ? trimForDiscord(messageLines.join(`\n`)) : `No message evidence recorded.`, inline: false },
		)
		.setFooter({ text: `Duplicate spam is collapsed in this report, but individual evidence rows remain stored.` });
}

function getMessageEvidenceFingerprint(message) {
	const attachments = parseJson(message.attachmentsJson, []);
	const embeds = parseJson(message.embedsJson, []);

	// Recompute from stored metadata so older rows that used only filename and
	// size do not collapse two distinct uploads in later evidence reports.
	return hashText(buildMessageFingerprint({
		content: message.content,
		attachments,
		embeds,
	})) || message.messageId;
}

function getIncidentEvidenceGroups(messages) {
	const groups = [];
	const seen = new Map();

	for (const message of messages) {
		const fingerprint = getMessageEvidenceFingerprint(message);
		const parsedMessage = {
			...message,
			attachments: parseJson(message.attachmentsJson, []),
			embeds: parseJson(message.embedsJson, []),
			links: parseJson(message.linksJson, []),
		};
		let group = seen.get(fingerprint);

		if (!group) {
			group = {
				fingerprint,
				messages: [],
				representative: parsedMessage,
			};
			seen.set(fingerprint, group);
			groups.push(group);
		}

		group.messages.push(parsedMessage);
	}

	return groups;
}

function formatBytes(size) {
	const value = Number(size) || 0;

	if (value >= 1024 * 1024) {
		return `${(value / (1024 * 1024)).toFixed(1)} MB`;
	}

	if (value >= 1024) {
		return `${(value / 1024).toFixed(1)} KB`;
	}

	return `${value} B`;
}

function splitEvidenceContent(content) {
	const value = content || `[No text content]`;
	const chunks = [];
	let index = 0;

	while (index < value.length && chunks.length < EVIDENCE_CONTENT_CHUNK_COUNT) {
		chunks.push(value.slice(index, index + EVIDENCE_CONTENT_CHUNK_LENGTH));
		index += EVIDENCE_CONTENT_CHUNK_LENGTH;
	}

	if (!chunks.length) {
		chunks.push(`[No text content]`);
	}

	if (index < value.length) {
		const lastIndex = chunks.length - 1;
		chunks[lastIndex] = trimForDiscord(`${chunks[lastIndex]}\n[Content truncated]`, EVIDENCE_CONTENT_CHUNK_LENGTH);
	}

	return chunks;
}

function addEvidenceContentFields(embed, content) {
	const chunks = splitEvidenceContent(content);

	chunks.forEach((chunk, index) => {
		embed.addFields({
			name: index === 0 ? `Original Content` : `Original Content Continued`,
			value: chunk || `[Empty]`,
			inline: false,
		});
	});
}

function getIncidentFilesForMessage(files, messageId) {
	return files.filter(file => file.messageId === messageId);
}

function hasLocalEvidenceFile(file) {
	return file.localPath && fs.existsSync(file.localPath);
}

function buildEvidenceFileAttachments(files) {
	return files
		.filter(hasLocalEvidenceFile)
		.slice(0, MAX_EVIDENCE_FILES_PER_MESSAGE)
		.map(file => new AttachmentBuilder(file.localPath, {
			name: sanitizeFilename(file.filename),
		}));
}

function formatAttachmentEvidence(attachments, files, includeFiles) {
	if (!attachments.length && !files.length) {
		return `None`;
	}

	const filesByAttachmentId = new Map(files.map(file => [file.attachmentId, file]));
	const lines = attachments.map(attachment => {
		const archivedFile = filesByAttachmentId.get(attachment.id);
		const archivedLabel = archivedFile && hasLocalEvidenceFile(archivedFile) ?
			(includeFiles ? `attached` : `archived`) :
			`metadata only`;

		return `- ${attachment.filename || attachment.id || `attachment`} (${formatBytes(attachment.size)}) - ${archivedLabel}`;
	});
	const unmatchedFiles = files.filter(file => !attachments.some(attachment => attachment.id === file.attachmentId));

	for (const file of unmatchedFiles) {
		const archivedLabel = hasLocalEvidenceFile(file) ?
			(includeFiles ? `attached` : `archived`) :
			`metadata only`;

		lines.push(`- ${file.filename || file.attachmentId || `attachment`} (${formatBytes(file.size)}) - ${archivedLabel}`);
	}

	return trimForDiscord(lines.join(`\n`));
}

function formatStoredEmbeds(embeds) {
	if (!embeds.length) {
		return null;
	}

	const lines = embeds.map((embed, index) => {
		const parts = [
			embed.title ? `title: ${embed.title}` : null,
			embed.description ? `description: ${embed.description}` : null,
			embed.url ? `url: ${embed.url}` : null,
			embed.imageUrl ? `image: ${embed.imageUrl}` : null,
			embed.thumbnailUrl ? `thumbnail: ${embed.thumbnailUrl}` : null,
			embed.videoUrl ? `video: ${embed.videoUrl}` : null,
			embed.provider ? `provider: ${embed.provider}` : null,
		].filter(Boolean);

		return `- Embed ${index + 1}: ${parts.length ? parts.join(` | `) : embed.type || `stored embed`}`;
	});

	return trimForDiscord(lines.join(`\n`));
}

function buildIncidentEvidenceSummaryEmbed(details) {
	const embed = buildIncidentReportEmbed(details);

	return embed
		.setTitle(`Raid Evidence Summary #${details.incident.id}`)
		.setDescription(`Stored evidence summary for ${formatTriggerType(details.incident.triggerType)}.`);
}

function buildIncidentEvidenceHeaderEmbed(details, groups, options) {
	const { incident, messages, files, summary } = details;
	const limitedCount = Math.min(groups.length, options.limit);

	return new EmbedBuilder()
		.setColor(RAID_COLOR)
		.setTitle(`Raid Evidence #${incident.id}`)
		.setDescription(`Sensitive evidence reconstruction. Duplicate spam is collapsed to one post per unique message type.`)
		.addFields(
			{ name: `Mode`, value: options.mode, inline: true },
			{ name: `Messages Stored`, value: String(messages.length || summary.messageCount || 0), inline: true },
			{ name: `Unique Message Types`, value: String(groups.length), inline: true },
			{ name: `Posting`, value: `${limitedCount} of ${groups.length}`, inline: true },
			{ name: `Files`, value: `${files.length || summary.archivedFiles || 0} archived record(s)`, inline: true },
			{ name: `Include Files`, value: formatYesNo(options.includeFiles), inline: true },
		)
		.setFooter({ text: `Only locally archived files can be re-uploaded. Evidence is posted by Hachi, not the original sender.` });
}

function buildEvidenceMessageEmbed(details, group, index, total, files, includeFiles) {
	const message = group.representative;
	const started = Math.floor(new Date(message.createdAt).getTime() / 1000);
	const embedSummary = formatStoredEmbeds(message.embeds);
	const evidenceEmbed = new EmbedBuilder()
		.setColor(RAID_WARN_COLOR)
		.setTitle(`Raid Evidence #${details.incident.id} - Message Type ${index + 1}/${total}`)
		.setDescription(`Verbatim stored message evidence. This is a reconstruction posted by Hachi.`)
		.addFields(
			{ name: `Original User`, value: `<@${message.userId}> (${message.userId})`, inline: true },
			{ name: `Original Channel`, value: `<#${message.channelId}>`, inline: true },
			{ name: `Original Message ID`, value: message.messageId, inline: true },
			{ name: `Original Time`, value: `<t:${started}:F>`, inline: true },
			{ name: `Duplicate Count`, value: String(group.messages.length), inline: true },
			{ name: `Deleted`, value: message.deletedAt ? `Yes` : `No/unknown`, inline: true },
		);

	addEvidenceContentFields(evidenceEmbed, message.content);

	evidenceEmbed.addFields({
		name: `Attachments`,
		value: formatAttachmentEvidence(message.attachments, files, includeFiles),
		inline: false,
	});

	if (embedSummary) {
		evidenceEmbed.addFields({
			name: `Stored Embed Summary`,
			value: embedSummary,
			inline: false,
		});
	}

	return evidenceEmbed;
}

function buildEvidenceCompletionEmbed(details, stats) {
	const lines = [];

	if (stats.truncatedMessages > 0) {
		lines.push(`- ${stats.truncatedMessages} unique message type(s) were not posted because of the limit.`);
	}

	if (stats.skippedFiles > 0) {
		lines.push(`- ${stats.skippedFiles} archived file(s) were not attached because of Discord's per-message file limit.`);
	}

	if (stats.fileSendFailures > 0) {
		lines.push(`- ${stats.fileSendFailures} file attachment(s) failed to upload; the evidence embeds were still posted.`);
	}

	return new EmbedBuilder()
		.setColor(lines.length ? RAID_WARN_COLOR : RAID_OK_COLOR)
		.setTitle(`Raid Evidence Complete #${details.incident.id}`)
		.setDescription(lines.length ? lines.join(`\n`) : `All selected evidence entries were posted.`);
}

async function sendEvidencePayload(channel, payload, stats, fileCount = 0) {
	try {
		await channel.send(payload);
		stats.postedMessages += 1;
		stats.postedFiles += fileCount;
	} catch (err) {
		if (!fileCount) {
			throw err;
		}

		stats.fileSendFailures += fileCount;
		warn(`Failed to upload raid evidence files: ${err.message}`, { module: `raid` });

		await channel.send({
			...payload,
			files: [],
		});
		stats.postedMessages += 1;
	}
}

async function postIncidentEvidence(guild, config, incidentId, options = {}) {
	const details = await getIncidentDetails(guild.id, incidentId);

	if (!details) {
		return { ok: false, reason: `Incident not found.` };
	}

	const channel = await fetchChannel(guild, config.reportChannelId);

	if (!channel || !canSendToChannel(guild, channel)) {
		return { ok: false, reason: `Report channel is unavailable or not writable.` };
	}

	const mode = options.mode === `verbatim` ? `verbatim` : `summary`;
	const includeFiles = Boolean(options.includeFiles);
	const limit = Math.min(Math.max(Number(options.limit) || MAX_EVIDENCE_MESSAGES, 1), MAX_EVIDENCE_MESSAGES);

	if (mode === `verbatim` && includeFiles && !canAttachFilesToChannel(guild, channel)) {
		return { ok: false, reason: `Report channel does not allow Hachi to attach files.` };
	}

	if (mode === `summary`) {
		const message = await channel.send({
			allowedMentions: { parse: [] },
			embeds: [buildIncidentEvidenceSummaryEmbed(details)],
		});

		return {
			ok: true,
			message,
			mode,
			postedFiles: 0,
			postedMessages: 1,
			truncatedMessages: 0,
			uniqueMessages: getIncidentEvidenceGroups(details.messages).length,
		};
	}

	const groups = getIncidentEvidenceGroups(details.messages);

	if (!groups.length) {
		return { ok: false, reason: `Incident has no stored message evidence to post.` };
	}

	const selectedGroups = groups.slice(0, limit);
	const stats = {
		fileSendFailures: 0,
		mode,
		postedFiles: 0,
		postedMessages: 0,
		skippedFiles: 0,
		truncatedMessages: groups.length - selectedGroups.length,
		uniqueMessages: groups.length,
	};

	await sendEvidencePayload(channel, {
		allowedMentions: { parse: [] },
		embeds: [buildIncidentEvidenceHeaderEmbed(details, groups, { includeFiles, limit, mode })],
	}, stats);

	for (let index = 0; index < selectedGroups.length; index += 1) {
		const group = selectedGroups[index];
		const files = getIncidentFilesForMessage(details.files, group.representative.messageId);
		const attachments = includeFiles ? buildEvidenceFileAttachments(files) : [];
		const skippedFiles = includeFiles ?
			Math.max(files.filter(hasLocalEvidenceFile).length - attachments.length, 0) :
			0;

		stats.skippedFiles += skippedFiles;

		await sendEvidencePayload(channel, {
			allowedMentions: { parse: [] },
			embeds: [buildEvidenceMessageEmbed(details, group, index, selectedGroups.length, files, includeFiles)],
			files: attachments,
		}, stats, attachments.length);
	}

	await sendEvidencePayload(channel, {
		allowedMentions: { parse: [] },
		embeds: [buildEvidenceCompletionEmbed(details, stats)],
	}, stats);

	return {
		ok: true,
		...stats,
	};
}

async function postIncidentReport(guild, config, incidentId) {
	const details = await getIncidentDetails(guild.id, incidentId);

	if (!details) {
		return { ok: false, reason: `Incident not found.` };
	}

	const channel = await fetchChannel(guild, config.reportChannelId);

	if (!channel || !canSendToChannel(guild, channel)) {
		return { ok: false, reason: `Report channel is unavailable or not writable.` };
	}

	const message = await channel.send({
		allowedMentions: { parse: [] },
		embeds: [buildIncidentReportEmbed(details)],
	});

	return {
		ok: true,
		message,
	};
}

async function quarantineUser(guild, userId, reason = `Manual raid quarantine`, { actorMember = null } = {}) {
	const config = await getRaidConfig(guild.id);

	if (!config.quarantineRoleId) {
		return { ok: false, reason: `No quarantine role is configured.` };
	}

	const botMember = await resolveBotMember(guild);
	const roleCheck = await validateQuarantineRole(guild, config.quarantineRoleId, { botMember });
	if (!roleCheck.ok) {
		return { ok: false, reason: `Configured quarantine role is unsafe or unassignable: ${roleCheck.reason}` };
	}

	const member = await guild.members.fetch(userId).catch(() => null);

	if (!member) {
		return { ok: false, reason: `Member could not be fetched.` };
	}

	if (member.id === guild.ownerId) {
		return { ok: false, reason: `Discord does not allow bots to quarantine or modify roles on the server owner.` };
	}

	const targetIsAdmin = isAdministratorMember(guild, member);
	const actorIsBreakGlass = isBreakGlassResponder(guild, actorMember, config);

	if (targetIsAdmin) {
		if (!actorIsBreakGlass) {
			return {
				ok: false,
				reason: `Only the server owner or a server-owner-configured break-glass responder can quarantine an Administrator.`,
			};
		}

		const stripResult = await stripRemovableRolesForAdminContainment(
			guild,
			member,
			config,
			botMember,
			`${reason} (Admin containment by ${actorMember?.user?.tag || actorMember?.id || `responder`})`,
		);

		if (stripResult.error) {
			return { ok: false, reason: stripResult.error };
		}

		if (stripResult.remainingAdminRoles.length) {
			const blockedRoles = stripResult.remainingAdminRoles.map(role => role.name).join(`, `);
			return {
				ok: false,
				reason: `Cannot contain this Administrator because Hachi cannot remove elevated role(s) above or managed by Discord: ${blockedRoles}.`,
			};
		}

		await member.roles.add(roleCheck.role.id, reason);

		const incident = await RaidIncidents.create({
			guildId: guild.id,
			triggerType: `manual_quarantine`,
			status: `open`,
			startedAt: new Date(),
			endedAt: null,
			summary: serializeJson({
				actorUserId: actorMember?.id || null,
				adminContainment: true,
				strippedRoles: stripResult.strippedRoles,
				targetUserId: member.id,
				userCount: 1,
			}),
		});
		await recordIncidentUser(incident, guild, member.id, {
			errors: [],
			taken: [
				`quarantine_role`,
				...(stripResult.strippedRoles.length ? [`admin_roles_stripped:${stripResult.strippedRoles.map(role => role.name).join(`, `)}`] : []),
			],
		}, member.joinedAt || null);

		const strippedNote = stripResult.strippedRoles.length ?
			` Stripped roles: ${stripResult.strippedRoles.map(role => role.name).join(`, `)} (recorded in incident #${incident.id}; re-grant manually after account recovery).` :
			` Recorded in incident #${incident.id}.`;

		return {
			incidentId: incident.id,
			ok: true,
			strippedRoles: stripResult.strippedRoles,
			message: `Quarantined ${member}.${strippedNote}`,
		};
	}

	if (actorMember && actorMember.id !== guild.ownerId && !actorIsBreakGlass) {
		if (!actorMember.permissions?.has(PermissionFlagsBits.ManageRoles)) {
			return { ok: false, reason: `You need Manage Roles to quarantine members.` };
		}

		if (actorMember.roles.highest.comparePositionTo(member.roles.highest) <= 0) {
			return { ok: false, reason: `You can only quarantine members whose highest role is below yours.` };
		}
	}

	await member.roles.add(roleCheck.role.id, reason);
	return { ok: true, message: `Quarantined ${member}.` };
}

async function releaseUser(guild, userId, { actorMember = null } = {}) {
	const config = await getRaidConfig(guild.id);
	const member = await guild.members.fetch(userId).catch(() => null);

	if (!member) {
		return { ok: false, reason: `Member could not be fetched.` };
	}

	const openIncidents = await RaidIncidentUsers.findAll({
		raw: true,
		where: {
			guildId: guild.id,
			releasedAt: null,
			userId,
		},
	});
	const wasAdminContainment = openIncidents.some(record => {
		const actions = parseJson(record.actionTaken, []);
		return Array.isArray(actions) && actions.some(item => String(item).startsWith(`admin_roles_stripped:`));
	});
	const actorIsBreakGlass = isBreakGlassResponder(guild, actorMember, config);

	if ((isAdministratorMember(guild, member) || wasAdminContainment) && !actorIsBreakGlass) {
		return {
			ok: false,
			reason: `Only the server owner or a server-owner-configured break-glass responder can release an Administrator or admin-containment quarantine.`,
		};
	}

	if (actorMember && actorMember.id !== guild.ownerId && !actorIsBreakGlass) {
		if (config.quarantineRoleId && member.roles.cache.has(config.quarantineRoleId) &&
			!actorMember.permissions?.has(PermissionFlagsBits.ManageRoles)) {
			return { ok: false, reason: `You need Manage Roles to remove the quarantine role.` };
		}

		if (member.communicationDisabledUntilTimestamp &&
			!actorMember.permissions?.has(PermissionFlagsBits.ModerateMembers)) {
			return { ok: false, reason: `You need Timeout Members to clear a raid timeout.` };
		}

		if (actorMember.roles.highest.comparePositionTo(member.roles.highest) <= 0) {
			return { ok: false, reason: `You can only release members whose highest role is below yours.` };
		}
	}

	if (config.quarantineRoleId && member.roles.cache.has(config.quarantineRoleId)) {
		await member.roles.remove(config.quarantineRoleId, `Raid quarantine release`);
	}

	if (member.communicationDisabledUntilTimestamp) {
		await member.timeout(null, `Raid quarantine release`).catch(err => warn(`Failed to clear timeout for ${userId}: ${err.message}`));
	}

	await RaidIncidentUsers.update(
		{ releasedAt: new Date() },
		{
			where: {
				guildId: guild.id,
				userId,
				releasedAt: null,
			},
		},
	);

	const note = wasAdminContainment ?
		` Stripped Administrator roles are not restored automatically; re-grant them manually once the account is verified safe.` :
		``;
	return { ok: true, message: `Released ${member}.${note}` };
}

function buildDrillIncidentId() {
	return `DRILL-${Date.now().toString(36).toUpperCase()}-${randomInt(100, 999)}`;
}

function buildDrillMessageContent(index, drillId) {
	const samples = [
		`Raid drill sample message ${index + 1} for ${drillId}.`,
		`Raid drill simulated application response ${index + 1}.`,
		`Raid drill repeated spam pattern ${index + 1}.`,
	];

	return samples[index % samples.length];
}

function buildDrillMessageRecords(guild, config, drillId, messageCount, uniqueContentCount, attachmentCount) {
	const channelId = config.alertChannelId || config.reportChannelId || guild.systemChannelId || guild.rulesChannelId || guild.id;
	const userId = guild.client.user?.id || guild.ownerId;
	const now = Date.now();

	return Array.from({ length: messageCount }, (_, index) => {
		const uniqueIndex = index % uniqueContentCount;
		const content = buildDrillMessageContent(uniqueIndex, drillId);
		const attachments = index < attachmentCount ?
			[
				{
					filename: `drill-evidence-${index + 1}.png`,
					id: `drill-attachment-${index + 1}`,
					size: randomInt(64 * 1024, 3 * 1024 * 1024),
				},
			] :
			[];
		const links = index === 0 ? [`https://example.com/raid-drill/${drillId.toLowerCase()}`] : [];

		return {
			attachmentsJson: serializeJson(attachments),
			channelId,
			content,
			contentHash: hashText(content),
			createdAt: new Date(now - ((messageCount - index) * 1000)),
			deletedAt: config.actionDelete ? new Date(now) : null,
			embedsJson: serializeJson([]),
			guildId: guild.id,
			id: index + 1,
			incidentId: drillId,
			linksJson: serializeJson(links),
			messageId: `drill-message-${index + 1}`,
			userId,
		};
	});
}

function buildDrillDetails(guild, config) {
	const drillId = buildDrillIncidentId();
	const triggerType = Math.random() < 0.5 ? `message_spam` : `join_spike`;
	const startedAt = new Date();
	const messageCount = triggerType === `message_spam` ?
		randomInt(config.messageSpamCount, config.messageSpamCount + 4) :
		0;
	const uniqueContentCount = triggerType === `message_spam` ?
		randomInt(1, Math.min(messageCount, 3)) :
		0;
	const attachmentCount = triggerType === `message_spam` ?
		randomInt(0, Math.min(messageCount, 2)) :
		0;
	const userCount = triggerType === `join_spike` ?
		randomInt(config.joinSpikeCount, config.joinSpikeCount + 5) :
		1;
	const messages = triggerType === `message_spam` ?
		buildDrillMessageRecords(guild, config, drillId, messageCount, uniqueContentCount, attachmentCount) :
		[];
	const files = Array.from({ length: attachmentCount }, (_, index) => ({
		attachmentId: `drill-attachment-${index + 1}`,
		filename: `drill-evidence-${index + 1}.png`,
		guildId: guild.id,
		id: index + 1,
		incidentId: drillId,
		messageId: `drill-message-${index + 1}`,
		seenCount: 1,
		size: randomInt(64 * 1024, 3 * 1024 * 1024),
	}));
	const summary = triggerType === `message_spam` ?
		{
			actionFailures: 0,
			archivedFiles: files.length,
			attachmentCount,
			deletedMessages: config.actionDelete ? messageCount : 0,
			messageCount,
			uniqueContentCount,
		} :
		{
			actionFailures: 0,
			userCount,
		};

	return {
		files,
		incident: {
			guildId: guild.id,
			id: drillId,
			startedAt,
			status: `drill`,
			summary: serializeJson(summary),
			triggerType,
		},
		messages,
		summary,
		users: Array.from({ length: userCount }, (_, index) => ({
			actionError: serializeJson([]),
			actionTaken: serializeJson([]),
			displayName: `Drill User ${index + 1}`,
			guildId: guild.id,
			id: index + 1,
			incidentId: drillId,
			joinedAt: triggerType === `join_spike` ? new Date(startedAt.getTime() - (index * 1000)) : null,
			userId: `drill-user-${index + 1}`,
			username: `drill-user-${index + 1}`,
		})),
	};
}

function buildDrillReportEmbed(details) {
	return buildIncidentReportEmbed(details)
		.setTitle(`Raid Drill Report #${details.incident.id}`)
		.setDescription(`Dry-run post-incident summary for ${formatTriggerType(details.incident.triggerType)}.`)
		.setFooter({ text: `Drill only. No roles, timeouts, deletions, pings, or database incidents were created.` });
}

async function buildRaidDrill(guild) {
	const config = await getRaidConfig(guild.id);
	const audit = await auditRaidConfiguration(guild, config);
	const details = buildDrillDetails(guild, config);
	const alertChannel = await fetchChannel(guild, config.alertChannelId);
	const reportChannel = await fetchChannel(guild, config.reportChannelId);

	if (!alertChannel || !canSendToChannel(guild, alertChannel)) {
		return {
			audit,
			config,
			ok: false,
			reason: `Alert channel is unavailable or not writable.`,
		};
	}

	if (!reportChannel || !canSendToChannel(guild, reportChannel)) {
		return {
			audit,
			config,
			ok: false,
			reason: `Report channel is unavailable or not writable.`,
		};
	}

	const alertContent = config.moderatorRoleId ? `<@&${config.moderatorRoleId}>` : null;
	const alertMessage = await alertChannel.send({
		allowedMentions: { parse: [] },
		content: alertContent,
		embeds: [buildRaidAlertEmbed(details.incident, config, details.summary, { drill: true })],
	});
	const reportMessage = await reportChannel.send({
		allowedMentions: { parse: [] },
		embeds: [buildDrillReportEmbed(details)],
	});

	return {
		audit,
		config,
		alertMessage,
		details,
		ok: true,
		reportMessage,
	};
}

module.exports = {
	STAFF_SPAM_ACTIONS,
	auditRaidConfiguration,
	buildIncidentEmbed,
	buildIncidentReportEmbed,
	buildRaidAlertEmbed,
	buildRaidAuditEmbed,
	buildRaidDrill,
	buildRaidStatusEmbed,
	clearRaidConfigCache,
	formatChannel,
	formatRole,
	formatStaffSpamAction,
	formatYesNo,
	getDefaultRaidConfig,
	getIncidentDetails,
	getRaidConfig,
	isBreakGlassResponder,
	listRecentIncidents,
	observeGuildMemberAdd,
	observeMessageForRaid,
	parseBreakGlassUserIds,
	postIncidentEvidence,
	postIncidentReport,
	pruneOldRaidEvidence,
	quarantineUser,
	releaseUser,
	saveRaidConfig,
	serializeBreakGlassUserIds,
	stripRemovableRolesForAdminContainment,
	syncQuarantineOverwrites,
	validateQuarantineRole,
};
