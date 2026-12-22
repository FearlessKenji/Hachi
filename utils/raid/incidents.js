// Raid detection buffers, incident creation, automated containment, and manual quarantine/release.
const {
	EmbedBuilder,
	PermissionFlagsBits,
} = require(`discord.js`);
// Read dbObjects dynamically so test fixtures that reload the registry share the live models.
function getDbObjects() {
	return require(`../../database/dbObjects.js`);
}
const { info, warn } = require(`../writeLog.js`);
const {
	MAX_BUFFER_SECONDS,
	RAID_COLOR,
	RAID_DRILL_COLOR,
	RAID_STATE_PRUNE_INTERVAL_MS,
	STAFF_SPAM_ACTIONS,
	TRIGGER_COOLDOWN_MS,
	buildActionSummary,
	formatTriggerType,
	getRaidConfig,
	isAdministratorMember,
	isBreakGlassResponder,
	isElevatedMember,
	normalizeStaffSpamAction,
	parseJson,
	pruneRaidConfigCache,
	resolveBotMember,
	sendConfiguredAlert,
	serializeJson,
	trimForDiscord,
	validateQuarantineRole,
} = require(`./config.js`);
const {
	archiveMessageAttachments,
	buildMessageEvidence,
	recordIncidentMessage,
	summarizeMessageEntries,
} = require(`./evidence.js`);

const messageBuffers = new Map();
const joinBuffers = new Map();
const triggerCooldowns = new Map();
const activeIncidents = new Map();
let lastRaidStatePruneAt = 0;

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
	pruneRaidConfigCache(now);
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

async function recordIncidentUser(incident, guild, userId, actions = {}, joinedAt = null) {
	const member = await guild.members.fetch(userId).catch(() => null);
	const user = member?.user || await guild.client.users.fetch(userId).catch(() => null);

	return getDbObjects().RaidIncidentUsers.create({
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
	const incident = await getDbObjects().RaidIncidents.create({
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
	const existing = await getDbObjects().RaidIncidentUsers.findOne({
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
	const incident = await getDbObjects().RaidIncidents.create({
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

		const incident = await getDbObjects().RaidIncidents.create({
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

	const openIncidents = await getDbObjects().RaidIncidentUsers.findAll({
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

	await getDbObjects().RaidIncidentUsers.update(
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

module.exports = {
	buildRaidAlertEmbed,
	observeGuildMemberAdd,
	observeMessageForRaid,
	quarantineUser,
	releaseUser,
	stripRemovableRolesForAdminContainment,
};
