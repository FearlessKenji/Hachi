// Raid-protection role-hierarchy audit and quarantine channel overwrite sync.
const {
	ChannelType,
	EmbedBuilder,
	PermissionFlagsBits,
	PermissionsBitField,
} = require(`discord.js`);
const {
	ELEVATED_ROLE_PERMISSIONS,
	MODERATED_CHANNEL_TYPES,
	QUARANTINE_CHANNEL_DENY_PERMISSIONS,
	QUARANTINE_CONFLICT_ALLOW_PERMISSIONS,
	QUARANTINE_RISK_PERMISSIONS,
	RAID_COLOR,
	RAID_DRILL_COLOR,
	RAID_OK_COLOR,
	RAID_WARN_COLOR,
	buildActionSummary,
	canEditPermissionOverwrites,
	canSendToChannel,
	fetchChannel,
	formatYesNo,
	getRaidConfig,
	getRaidConfigurationIssue,
	getRolePermissionLabels,
	roleHasAnyPermission,
	trimForDiscord,
} = require(`./config.js`);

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

module.exports = {
	auditRaidConfiguration,
	buildRaidAuditEmbed,
	syncQuarantineOverwrites,
};
