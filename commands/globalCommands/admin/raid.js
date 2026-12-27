// /raid command group.
//
// Administrators configure raid-protection policy here. The command also exposes
// status, audit, drill, incident, report, evidence, quarantine, release, and
// permission-sync flows backed by utils/raidProtection.js.
const {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	ChannelSelectMenuBuilder,
	ChannelType,
	EmbedBuilder,
	InteractionContextType,
	MessageFlags,
	PermissionFlagsBits,
	RoleSelectMenuBuilder,
	SlashCommandBuilder,
	StringSelectMenuBuilder,
	StringSelectMenuOptionBuilder,
	UserSelectMenuBuilder,
} = require(`discord.js`);
const {
	STAFF_SPAM_ACTIONS,
	auditRaidConfiguration,
	buildIncidentEmbed,
	buildRaidAuditEmbed,
	buildRaidDrill,
	buildRaidStatusEmbed,
	formatChannel,
	formatRole,
	formatStaffSpamAction,
	formatTriggerType,
	formatYesNo,
	getIncidentDetails,
	getRaidConfig,
	listRecentIncidents,
	parseBreakGlassUserIds,
	postIncidentEvidence,
	postIncidentReport,
	quarantineUser,
	releaseUser,
	saveRaidConfig,
	serializeBreakGlassUserIds,
	syncQuarantineOverwrites,
	validateQuarantineRole,
} = require(`../../../utils/raidProtection.js`);
const { error: logError } = require(`../../../utils/writeLog.js`);
const { requireManageServer } = require(`../../../utils/commandPermissions.js`);
const { createPendingSessionStore } = require(`../../../utils/pendingSessions.js`);

const RAID_COLOR = 0xed4245;
const EMBED_FIELD_VALUE_LIMIT = 1024;
const QUARANTINE_ROLE_NAME = `Quarantine`;
// Setup and sync confirmations are temporary Discord component flows. The saved
// policy lives in RaidConfigs; these stores expire abandoned drafts automatically.
const pendingRaidSetups = createPendingSessionStore();
const pendingRaidSyncs = createPendingSessionStore();
const textChannelTypes = [
	ChannelType.GuildText,
	ChannelType.GuildAnnouncement,
];

// Component builders below keep customId construction consistent. Handlers parse
// those IDs to know which setup draft, page, and field a user is changing.
function buildYesNoSelect(customId, placeholder) {
	return new ActionRowBuilder().addComponents(
		new StringSelectMenuBuilder()
			.setCustomId(customId)
			.setPlaceholder(placeholder)
			.addOptions(
				new StringSelectMenuOptionBuilder()
					.setLabel(`Yes`)
					.setValue(`yes`),
				new StringSelectMenuOptionBuilder()
					.setLabel(`No`)
					.setValue(`no`),
			),
	);
}

function buildNumberSelect(customId, placeholder, values) {
	return new ActionRowBuilder().addComponents(
		new StringSelectMenuBuilder()
			.setCustomId(customId)
			.setPlaceholder(placeholder)
			.addOptions(values.map(value =>
				new StringSelectMenuOptionBuilder()
					.setLabel(String(value))
					.setValue(String(value)),
			)),
	);
}

function buildChannelSelect(customId, placeholder) {
	return new ActionRowBuilder().addComponents(
		new ChannelSelectMenuBuilder()
			.setCustomId(customId)
			.setPlaceholder(placeholder)
			.setChannelTypes(textChannelTypes),
	);
}

function buildRoleSelect(customId, placeholder) {
	return new ActionRowBuilder().addComponents(
		new RoleSelectMenuBuilder()
			.setCustomId(customId)
			.setPlaceholder(placeholder),
	);
}

// Raid protection can only be enabled when every destination/action dependency
// is selected. This helper produces the exact user-facing reason when not ready.
function getRaidConfigurationError(config) {
	if (!config.alertChannelId) {
		return `Select a mod alert channel before enabling raid protection.`;
	}

	if (!config.reportChannelId) {
		return `Select a raid report channel before enabling raid protection.`;
	}

	if (!config.moderatorRoleId) {
		return `Select a moderator alert role before enabling raid protection.`;
	}

	if (config.actionQuarantine && !config.quarantineRoleId) {
		return `Select a quarantine role or disable the quarantine action.`;
	}

	return null;
}

function formatRaidEnabledState(config) {
	if (config.enabled) {
		return `Yes`;
	}

	return getRaidConfigurationError(config) ?
		`No. Improper configuration.` :
		`No. Ready to enable.`;
}

function formatBreakGlassSummary(config) {
	const users = parseBreakGlassUserIds(config.breakGlassUserIds);
	const parts = [];
	if (config.breakGlassRoleId) {
		parts.push(`Role: ${formatRole(config.breakGlassRoleId)}`);
	}
	if (users.length) {
		parts.push(`Users: ${users.map(id => `<@${id}>`).join(`, `)}`);
	}
	return parts.length ? parts.join(` | `) : `Server owner only`;
}

// The home page is the setup wizard's table of contents and status summary. It
// mirrors the saved config shape so administrators can review all policy choices
// before submitting.
function buildHomeContent(config) {
	const status = config.statusMessage ? `\n### ${config.statusMessage}` : ``;

	return `## Raid Protection Setup
- Enabled: ${formatRaidEnabledState(config)}
- Quarantine Role: ${formatRole(config.quarantineRoleId)}
- Alert Channel: ${formatChannel(config.alertChannelId)}
- Report Channel: ${formatChannel(config.reportChannelId)}
- Moderator Role: ${formatRole(config.moderatorRoleId)}
- Message Spam: ${config.messageSpamCount} messages / ${config.messageSpamSeconds}s
- Join Spike: ${config.joinSpikeCount} joins / ${config.joinSpikeSeconds}s
- Quarantine: ${formatYesNo(config.actionQuarantine)}
- Timeout: ${formatYesNo(config.actionTimeout)} (${config.timeoutMinutes}m)
- Delete Spam: ${formatYesNo(config.actionDelete)}
- Staff Spam Policy: ${formatStaffSpamAction(config.staffSpamAction)}
- Admin Break-Glass: ${formatBreakGlassSummary(config)}${status}`;
}

function buildBackToSetupButton(parentSetupId) {
	if (!parentSetupId) {
		return null;
	}

	return new ButtonBuilder()
		.setCustomId(`setup:${parentSetupId}:home`)
		.setLabel(`Back to Setup`)
		.setStyle(ButtonStyle.Secondary);
}

function buildHomeComponents(setupId, parentSetupId = null) {
	const secondRowButtons = [
		new ButtonBuilder()
			.setCustomId(`raid:${setupId}:setup:page:ownerPolicy`)
			.setLabel(`Admin Policy`)
			.setStyle(ButtonStyle.Secondary),
	];
	const backToSetupButton = buildBackToSetupButton(parentSetupId);

	if (backToSetupButton) {
		secondRowButtons.push(backToSetupButton);
	}

	return [
		new ActionRowBuilder().addComponents(
			new ButtonBuilder()
				.setCustomId(`raid:${setupId}:setup:page:toggles`)
				.setLabel(`Roles`)
				.setStyle(ButtonStyle.Primary),
			new ButtonBuilder()
				.setCustomId(`raid:${setupId}:setup:page:destinations`)
				.setLabel(`Channels`)
				.setStyle(ButtonStyle.Secondary),
			new ButtonBuilder()
				.setCustomId(`raid:${setupId}:setup:page:thresholds`)
				.setLabel(`Thresholds`)
				.setStyle(ButtonStyle.Secondary),
			new ButtonBuilder()
				.setCustomId(`raid:${setupId}:setup:page:actions`)
				.setLabel(`Actions`)
				.setStyle(ButtonStyle.Secondary),
			new ButtonBuilder()
				.setCustomId(`raid:${setupId}:setup:submit`)
				.setLabel(`Submit`)
				.setStyle(ButtonStyle.Success),
		),
		new ActionRowBuilder().addComponents(secondRowButtons),
	];
}

function buildBackRow(setupId, parentSetupId = null) {
	const buttons = [
		new ButtonBuilder()
			.setCustomId(`raid:${setupId}:setup:page:home`)
			.setLabel(`Back`)
			.setStyle(ButtonStyle.Secondary),
		new ButtonBuilder()
			.setCustomId(`raid:${setupId}:setup:submit`)
			.setLabel(`Submit`)
			.setStyle(ButtonStyle.Success),
	];
	const backToSetupButton = buildBackToSetupButton(parentSetupId);

	if (backToSetupButton) {
		buttons.push(backToSetupButton);
	}

	return new ActionRowBuilder().addComponents(buttons);
}

function buildRolesContent(config) {
	const status = config.statusMessage ? `\n### ${config.statusMessage}` : ``;

	return `## Raid Roles
- Enabled: ${formatYesNo(config.enabled)}
- Quarantine Role: ${formatRole(config.quarantineRoleId)}
- Moderator Role: ${formatRole(config.moderatorRoleId)}${status}`;
}

function buildCreateQuarantineRoleRow(setupId) {
	return new ActionRowBuilder().addComponents(
		new ButtonBuilder()
			.setCustomId(`raid:${setupId}:setup:createQuarantineRole`)
			.setLabel(`Create Quarantine Role`)
			.setStyle(ButtonStyle.Secondary),
	);
}

function buildRolesComponents(setupId, parentSetupId = null) {
	return [
		buildYesNoSelect(`raid:${setupId}:setup:enabled`, `Raid protection enabled?`),
		buildRoleSelect(`raid:${setupId}:setup:quarantineRole`, `Quarantine role:`),
		buildRoleSelect(`raid:${setupId}:setup:moderatorRole`, `Moderator alert role:`),
		buildCreateQuarantineRoleRow(setupId),
		buildBackRow(setupId, parentSetupId),
	];
}

function buildDestinationsContent(config) {
	return `## Raid Channels
- Alert Channel: ${formatChannel(config.alertChannelId)}
- Report Channel: ${formatChannel(config.reportChannelId)}`;
}

function buildDestinationsComponents(setupId, parentSetupId = null) {
	return [
		buildChannelSelect(`raid:${setupId}:setup:alertChannel`, `Mod alert channel:`),
		buildChannelSelect(`raid:${setupId}:setup:reportChannel`, `Raid report channel:`),
		buildBackRow(setupId, parentSetupId),
	];
}

function buildThresholdContent(config) {
	return `## Raid Thresholds
- Message/App Spam: ${config.messageSpamCount} messages in ${config.messageSpamSeconds} seconds
- Join Spike: ${config.joinSpikeCount} joins in ${config.joinSpikeSeconds} seconds`;
}

function buildThresholdComponents(setupId, parentSetupId = null) {
	return [
		buildNumberSelect(`raid:${setupId}:setup:messageSpamCount`, `Message count:`, [3, 4, 5, 6, 8, 10]),
		buildNumberSelect(`raid:${setupId}:setup:messageSpamSeconds`, `Message window seconds:`, [3, 5, 8, 10, 15, 30]),
		buildNumberSelect(`raid:${setupId}:setup:joinSpikeCount`, `Join count:`, [3, 4, 5, 6, 8, 10, 15, 20]),
		buildNumberSelect(`raid:${setupId}:setup:joinSpikeSeconds`, `Join window seconds:`, [3, 5, 8, 10, 15, 30]),
		buildBackRow(setupId, parentSetupId),
	];
}

function buildActionContent(config) {
	return `## Raid Actions
- Assign quarantine role: ${formatYesNo(config.actionQuarantine)}
- Timeout users: ${formatYesNo(config.actionTimeout)}
- Timeout duration: ${config.timeoutMinutes} minutes
- Delete spam messages: ${formatYesNo(config.actionDelete)}`;
}

function buildActionComponents(setupId, parentSetupId = null) {
	return [
		buildYesNoSelect(`raid:${setupId}:setup:actionQuarantine`, `Assign quarantine role?`),
		buildYesNoSelect(`raid:${setupId}:setup:actionTimeout`, `Timeout users?`),
		buildNumberSelect(`raid:${setupId}:setup:timeoutMinutes`, `Timeout duration minutes:`, [10, 30, 60, 180, 360, 1440]),
		buildYesNoSelect(`raid:${setupId}:setup:actionDelete`, `Delete spam messages?`),
		buildBackRow(setupId, parentSetupId),
	];
}

function buildOwnerPolicyContent(config, isServerOwner) {
	const status = config.statusMessage ? `\n### ${config.statusMessage}` : ``;
	const ownerNotice = isServerOwner ?
		`` :
		`\n-# Only the server owner can modify Staff Spam Policy or Admin Break-Glass responders.`;

	return `## Raid Admin Policy (Server Owner Only)
- Staff Spam Policy: ${formatStaffSpamAction(config.staffSpamAction)}
- Break-Glass Role: ${formatRole(config.breakGlassRoleId)}
- Break-Glass Users: ${parseBreakGlassUserIds(config.breakGlassUserIds).map(id => `<@${id}>`).join(`, `) || `None`}${ownerNotice}${status}`;
}

function buildOwnerPolicyComponents(setupId, parentSetupId = null, isServerOwner = false) {
	if (!isServerOwner) {
		return [buildBackRow(setupId, parentSetupId)];
	}

	return [
		new ActionRowBuilder().addComponents(
			new StringSelectMenuBuilder()
				.setCustomId(`raid:${setupId}:setup:staffSpamAction`)
				.setPlaceholder(`Automated staff/admin spam policy:`)
				.addOptions(
					new StringSelectMenuOptionBuilder()
						.setLabel(`Alert only (Default)`)
						.setDescription(`Alert moderators without quarantining, stripping roles, or deleting staff messages.`)
						.setValue(STAFF_SPAM_ACTIONS.ALERT_ONLY),
					new StringSelectMenuOptionBuilder()
						.setLabel(`Contain & strip roles`)
						.setDescription(`Apply actions and strip removable roles below Hachi if an admin trips spam detection.`)
						.setValue(STAFF_SPAM_ACTIONS.CONTAIN),
				),
		),
		buildRoleSelect(`raid:${setupId}:setup:breakGlassRole`, `Break-glass responder role (optional):`),
		new ActionRowBuilder().addComponents(
			new UserSelectMenuBuilder()
				.setCustomId(`raid:${setupId}:setup:breakGlassUsers`)
				.setPlaceholder(`Break-glass responder users (up to 10):`)
				.setMinValues(0)
				.setMaxValues(10),
		),
		new ActionRowBuilder().addComponents(
			new ButtonBuilder()
				.setCustomId(`raid:${setupId}:setup:clearBreakGlassRole`)
				.setLabel(`Clear Break-Glass Role`)
				.setStyle(ButtonStyle.Secondary),
			new ButtonBuilder()
				.setCustomId(`raid:${setupId}:setup:clearBreakGlassUsers`)
				.setLabel(`Clear Break-Glass Users`)
				.setStyle(ButtonStyle.Secondary),
		),
		buildBackRow(setupId, parentSetupId),
	];
}

async function getPendingSetup(interaction, setupId) {
	const pendingSetup = pendingRaidSetups.get(setupId);

	if (!pendingSetup || pendingSetup.userId !== interaction.user.id || pendingSetup.guildId !== interaction.guild.id) {
		await interaction.update({
			content: `This raid setup request is no longer available. Run \`/raid setup\` again.`,
			components: [],
		});
		return null;
	}

	if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
		pendingRaidSetups.delete(setupId);
		await interaction.update({
			content: `You no longer have Manage Server permission to change raid settings.`,
			components: [],
			embeds: [],
		});
		return null;
	}

	return pendingSetup;
}

async function updateSetup(interaction, content, components) {
	await interaction.update({ content, components });
}

async function showHome(interaction, setupId, pendingSetup) {
	await updateSetup(interaction, buildHomeContent(pendingSetup), buildHomeComponents(setupId, pendingSetup.parentSetupId));
}

async function showPage(interaction, setupId, pendingSetup, page) {
	if (page === `toggles`) {
		await updateSetup(interaction, buildRolesContent(pendingSetup), buildRolesComponents(setupId, pendingSetup.parentSetupId));
	} else if (page === `destinations`) {
		await updateSetup(interaction, buildDestinationsContent(pendingSetup), buildDestinationsComponents(setupId, pendingSetup.parentSetupId));
	} else if (page === `thresholds`) {
		await updateSetup(interaction, buildThresholdContent(pendingSetup), buildThresholdComponents(setupId, pendingSetup.parentSetupId));
	} else if (page === `actions`) {
		await updateSetup(interaction, buildActionContent(pendingSetup), buildActionComponents(setupId, pendingSetup.parentSetupId));
	} else if (page === `ownerPolicy`) {
		const isServerOwner = interaction.guild.ownerId === interaction.user.id;
		await updateSetup(
			interaction,
			buildOwnerPolicyContent(pendingSetup, isServerOwner),
			buildOwnerPolicyComponents(setupId, pendingSetup.parentSetupId, isServerOwner),
		);
	} else {
		await showHome(interaction, setupId, pendingSetup);
	}
}

function validateSetup(pendingSetup) {
	if (!pendingSetup.enabled) {
		return null;
	}

	return getRaidConfigurationError(pendingSetup);
}

async function createOrSelectQuarantineRole(interaction, selectedRoleId) {
	if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles)) {
		return { statusMessage: `You need Manage Roles to create a quarantine role.` };
	}

	const botMember = interaction.guild.members.me || await interaction.guild.members.fetchMe().catch(() => null);

	if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles)) {
		return { statusMessage: `Hachi needs Manage Roles to create a quarantine role.` };
	}

	await interaction.guild.roles.fetch().catch(() => null);

	const selectedRole = selectedRoleId ? interaction.guild.roles.cache.get(selectedRoleId) : null;

	if (selectedRole) {
		return { statusMessage: `Quarantine role is already set to ${selectedRole}.` };
	}

	const existingRole = interaction.guild.roles.cache.find(role =>
		!role.managed && role.name.toLowerCase() === QUARANTINE_ROLE_NAME.toLowerCase(),
	);
	let role = existingRole;
	let created = false;

	if (!role) {
		try {
			role = await interaction.guild.roles.create({
				name: QUARANTINE_ROLE_NAME,
				permissions: [],
				mentionable: false,
				reason: `Raid protection quarantine role created by ${interaction.user.tag}`,
			});
			created = true;
		} catch (err) {
			logError(`Failed to create quarantine role:`, err);
			return { statusMessage: `Hachi could not create the quarantine role. Check Manage Roles and role hierarchy.` };
		}
	}

	const actionText = created ?
		`Created and selected ${role} with no server-wide permissions.` :
		`Selected existing ${role}.`;
	const hierarchyText = role.comparePositionTo(botMember.roles.highest) >= 0 ?
		` Move it below Hachi before raid protection can assign it.` :
		` Save settings, then use \`/raid sync\` to apply channel/category denies.`;

	return {
		quarantineRoleId: role.id,
		statusMessage: `${actionText}${hierarchyText}`,
	};
}

async function resolveActorMember(interaction) {
	if (interaction.member?.roles?.highest && interaction.member?.permissions) {
		return interaction.member;
	}
	return interaction.guild.members.fetch(interaction.user.id).catch(() => interaction.member || null);
}

async function submitSetup(interaction, setupId, pendingSetup) {
	const validationError = validateSetup(pendingSetup);

	if (validationError) {
		pendingSetup.statusMessage = validationError;
		await showHome(interaction, setupId, pendingSetup);
		return;
	}

	const existingConfig = await getRaidConfig(pendingSetup.guildId);
	const actorMember = await resolveActorMember(interaction);

	if (pendingSetup.quarantineRoleId && pendingSetup.quarantineRoleId !== existingConfig.quarantineRoleId) {
		const roleCheck = await validateQuarantineRole(interaction.guild, pendingSetup.quarantineRoleId, { actorMember });
		if (!roleCheck.ok) {
			Object.assign(pendingSetup, { statusMessage: roleCheck.reason });
			await showPage(interaction, setupId, pendingSetup, `toggles`);
			return;
		}
	}

	// Only the server owner may save changes to owner-restricted admin policy fields.
	const isServerOwner = interaction.guild.ownerId === interaction.user.id;
	const toSave = isServerOwner ?
		pendingSetup :
		{
			...pendingSetup,
			breakGlassRoleId: existingConfig.breakGlassRoleId,
			breakGlassUserIds: existingConfig.breakGlassUserIds,
			staffSpamAction: existingConfig.staffSpamAction,
		};

	pendingSetup.statusMessage = null;
	await saveRaidConfig(pendingSetup.guildId, toSave);
	pendingRaidSetups.delete(setupId);

	await updateSetup(
		interaction,
		`${buildHomeContent(toSave)}
### Settings saved.
- Run \`/raid audit\` to check quarantine reliability.`,
		[],
	);
}

async function handleSetupField(interaction, setupId, pendingSetup, action, field) {
	pendingSetup.statusMessage = null;

	if (action === `page`) {
		pendingSetup.currentPage = field === `home` ? null : field;
		await showPage(interaction, setupId, pendingSetup, field);
		return;
	}

	if (action === `submit`) {
		await submitSetup(interaction, setupId, pendingSetup);
		return;
	}

	if (action === `createQuarantineRole`) {
		Object.assign(pendingSetup, await createOrSelectQuarantineRole(interaction, pendingSetup.quarantineRoleId));
		await showPage(interaction, setupId, pendingSetup, `toggles`);
		return;
	}

	const ownerOnlyActions = [`staffSpamAction`, `breakGlassRole`, `breakGlassUsers`, `clearBreakGlassRole`, `clearBreakGlassUsers`];
	if (ownerOnlyActions.includes(action)) {
		if (interaction.guild.ownerId !== interaction.user.id) {
			pendingSetup.statusMessage = `Only the server owner can change Staff Spam Policy or Admin Break-Glass settings.`;
			await showPage(interaction, setupId, pendingSetup, `ownerPolicy`);
			return;
		}

		if (action === `staffSpamAction`) {
			pendingSetup.staffSpamAction = interaction.values?.[0] || STAFF_SPAM_ACTIONS.ALERT_ONLY;
		} else if (action === `breakGlassRole`) {
			const selectedRoleId = interaction.values?.[0] || null;
			const role = selectedRoleId ? interaction.guild.roles.cache.get(selectedRoleId) || await interaction.guild.roles.fetch(selectedRoleId).catch(() => null) : null;
			if (role && (role.id === interaction.guild.id || role.managed)) {
				pendingSetup.statusMessage = `Select a regular server role for Break-Glass responders (not @everyone or a managed role).`;
			} else {
				pendingSetup.breakGlassRoleId = selectedRoleId;
			}
		} else if (action === `breakGlassUsers`) {
			pendingSetup.breakGlassUserIds = serializeBreakGlassUserIds(interaction.values || []);
		} else if (action === `clearBreakGlassRole`) {
			pendingSetup.breakGlassRoleId = null;
		} else if (action === `clearBreakGlassUsers`) {
			pendingSetup.breakGlassUserIds = null;
		}

		await showPage(interaction, setupId, pendingSetup, `ownerPolicy`);
		return;
	}

	const selectedValue = interaction.values?.[0] || null;

	if (action === `enabled`) {
		pendingSetup.enabled = selectedValue === `yes`;
	} else if (action === `quarantineRole`) {
		const actorMember = await resolveActorMember(interaction);
		const roleCheck = await validateQuarantineRole(interaction.guild, selectedValue, { actorMember });
		if (!roleCheck.ok) {
			pendingSetup.statusMessage = roleCheck.reason;
		} else {
			pendingSetup.quarantineRoleId = selectedValue;
		}
	} else if (action === `moderatorRole`) {
		pendingSetup.moderatorRoleId = selectedValue;
	} else if (action === `alertChannel`) {
		pendingSetup.alertChannelId = selectedValue;
	} else if (action === `reportChannel`) {
		pendingSetup.reportChannelId = selectedValue;
	} else if ([`messageSpamCount`, `messageSpamSeconds`, `joinSpikeCount`, `joinSpikeSeconds`, `timeoutMinutes`].includes(action)) {
		pendingSetup[action] = Number(selectedValue);
	} else if ([`actionQuarantine`, `actionTimeout`, `actionDelete`].includes(action)) {
		pendingSetup[action] = selectedValue === `yes`;
	}

	if (pendingSetup.currentPage) {
		await showPage(interaction, setupId, pendingSetup, pendingSetup.currentPage);
	} else {
		await showHome(interaction, setupId, pendingSetup);
	}
}

async function openSetupPanel(interaction, { parentSetupId = null, update = false } = {}) {
	const setupId = interaction.id;
	const config = await getRaidConfig(interaction.guild.id, { create: true });
	const pendingSetup = {
		...config,
		currentPage: null,
		parentSetupId,
		userId: interaction.user.id,
	};

	pendingRaidSetups.set(setupId, pendingSetup);

	const payload = {
		content: buildHomeContent(pendingSetup),
		components: buildHomeComponents(setupId, pendingSetup.parentSetupId),
	};

	if (update) {
		await interaction.update({
			...payload,
			embeds: [],
		});
		return;
	}

	await interaction.reply({
		...payload,
		flags: MessageFlags.Ephemeral,
	});
}

function buildIncidentListEmbed(incidents) {
	const lines = incidents.map(incident => {
		const started = Math.floor(new Date(incident.startedAt).getTime() / 1000);

		return `#${incident.id} - ${incident.triggerType} - ${incident.status} - <t:${started}:R>`;
	});

	return new EmbedBuilder()
		.setColor(RAID_COLOR)
		.setTitle(`Recent Raid Incidents`)
		.setDescription(lines.length ? lines.join(`\n`) : `No raid incidents recorded.`);
}

function formatSyncErrorField(errors) {
	if (!errors.length) {
		return `None`;
	}

	const lines = [];
	let currentLength = 0;

	for (let index = 0; index < errors.length; index += 1) {
		const remaining = errors.length - index - 1;
		const suffix = remaining > 0 ? `\n- ...and ${remaining} more error(s).` : ``;
		const line = `- ${String(errors[index])}`;
		const separatorLength = lines.length ? 1 : 0;

		if (currentLength + separatorLength + line.length + suffix.length <= EMBED_FIELD_VALUE_LIMIT) {
			lines.push(line);
			currentLength += separatorLength + line.length;
			continue;
		}

		if (!lines.length) {
			const available = Math.max(0, EMBED_FIELD_VALUE_LIMIT - suffix.length - 3);
			lines.push(`${line.slice(0, available)}...`);
		}

		if (suffix) {
			lines.push(suffix.slice(1));
		}

		break;
	}

	return lines.join(`\n`);
}

function buildSyncResultEmbed(result) {
	return new EmbedBuilder()
		.setColor(result.errors.length ? RAID_COLOR : 0x57f287)
		.setTitle(`Quarantine Overwrite Sync`)
		.addFields(
			{ name: `Applied`, value: String(result.applied), inline: true },
			{ name: `Skipped`, value: String(result.skipped), inline: true },
			{
				name: `Errors`,
				value: formatSyncErrorField(result.errors),
				inline: false,
			},
		)
		.setFooter({ text: `Review intentionally visible channels after syncing, such as rules channels.` });
}

function buildSyncConfirmEmbed(config) {
	return new EmbedBuilder()
		.setColor(RAID_COLOR)
		.setTitle(`Confirm Quarantine Sync`)
		.setDescription(`This will add or update quarantine deny overwrites across supported channels and categories where Hachi can edit permission overwrites.`)
		.addFields(
			{ name: `Quarantine Role`, value: formatRole(config.quarantineRoleId), inline: true },
			{ name: `Review Afterward`, value: `Check channels that should stay visible, such as rules or information channels.`, inline: false },
		);
}

function buildSyncConfirmComponents(syncId) {
	return [
		new ActionRowBuilder().addComponents(
			new ButtonBuilder()
				.setCustomId(`raid:${syncId}:sync:confirm`)
				.setLabel(`Apply Sync`)
				.setStyle(ButtonStyle.Danger),
			new ButtonBuilder()
				.setCustomId(`raid:${syncId}:sync:cancel`)
				.setLabel(`Cancel`)
				.setStyle(ButtonStyle.Secondary),
		),
	];
}

async function openSyncConfirmation(interaction) {
	const config = await getRaidConfig(interaction.guild.id);
	const syncId = interaction.id;

	pendingRaidSyncs.set(syncId, {
		guildId: interaction.guild.id,
		userId: interaction.user.id,
	});

	await interaction.reply({
		embeds: [buildSyncConfirmEmbed(config)],
		components: buildSyncConfirmComponents(syncId),
		flags: MessageFlags.Ephemeral,
	});
}

async function handleSyncComponent(interaction, syncId, action) {
	const pendingSync = pendingRaidSyncs.get(syncId);

	if (!pendingSync || pendingSync.userId !== interaction.user.id || pendingSync.guildId !== interaction.guild.id) {
		await interaction.update({
			content: `This sync confirmation is no longer available. Run \`/raid sync\` again.`,
			components: [],
			embeds: [],
		});
		return;
	}

	pendingRaidSyncs.delete(syncId);

	if (action === `cancel`) {
		await interaction.update({
			content: `No changes made.`,
			components: [],
			embeds: [],
		});
		return;
	}

	// A confirmation can outlive the permission that allowed /raid sync to open.
	if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
		await interaction.update({
			content: `You no longer have Manage Server permission to sync raid settings.`,
			components: [],
			embeds: [],
		});
		return;
	}

	await interaction.update({
		content: `Applying quarantine sync. This can take a bit on larger servers.`,
		components: [],
		embeds: [],
	});

	try {
		const config = await getRaidConfig(interaction.guild.id);
		const result = await syncQuarantineOverwrites(interaction.guild, config);

		await interaction.editReply({
			content: ``,
			components: [],
			embeds: [buildSyncResultEmbed(result)],
		});
	} catch (err) {
		logError(`Failed to apply quarantine overwrite sync:`, err);

		await interaction.editReply({
			content: `Failed to apply quarantine sync: ${err.message}`,
			components: [],
			embeds: [],
		}).catch(replyErr => {
			logError(`Failed to update quarantine sync failure message:`, replyErr);
		});
	}
}

async function replyWithError(interaction, content) {
	await interaction.reply({
		content,
		flags: MessageFlags.Ephemeral,
	});
}

async function sendRaidErrorResponse(interaction, content) {
	try {
		if (interaction.replied || interaction.deferred) {
			await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
		} else {
			await interaction.reply({ content, flags: MessageFlags.Ephemeral });
		}
	} catch (err) {
		logError(`Failed to send raid error response:`, err);
	}
}

module.exports = {
	data: new SlashCommandBuilder()
		.setName(`raid`)
		.setDescription(`Configure and operate raid protection.`)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`setup`)
				.setDescription(`Configure raid protection.`),
		)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`status`)
				.setDescription(`Show raid protection settings.`),
		)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`audit`)
				.setDescription(`Check raid protection readiness.`),
		)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`drill`)
				.setDescription(`Send dry-run raid alerts and reports without actions or pings.`),
		)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`incidents`)
				.setDescription(`List recent raid incidents.`)
				.addIntegerOption(option =>
					option
						.setName(`limit`)
						.setDescription(`Number of incidents to show.`)
						.setMinValue(1)
						.setMaxValue(20),
				),
		)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`incident`)
				.setDescription(`Show a raid incident.`)
				.addIntegerOption(option =>
					option
						.setName(`id`)
						.setDescription(`Incident ID.`)
						.setAutocomplete(true)
						.setRequired(true),
				),
		)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`report`)
				.setDescription(`Post a raid report to the configured report channel.`)
				.addIntegerOption(option =>
					option
						.setName(`id`)
						.setDescription(`Incident ID.`)
						.setAutocomplete(true)
						.setRequired(true),
				),
		)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`evidence`)
				.setDescription(`Post stored raid evidence to the configured report channel.`)
				.addIntegerOption(option =>
					option
						.setName(`id`)
						.setDescription(`Incident ID.`)
						.setAutocomplete(true)
						.setRequired(true),
				)
				.addStringOption(option =>
					option
						.setName(`mode`)
						.setDescription(`Evidence format.`)
						.addChoices(
							{ name: `Summary`, value: `summary` },
							{ name: `Verbatim`, value: `verbatim` },
						),
				)
				.addBooleanOption(option =>
					option
						.setName(`include_files`)
						.setDescription(`Re-upload locally archived files when using verbatim mode.`),
				)
				.addIntegerOption(option =>
					option
						.setName(`limit`)
						.setDescription(`Maximum unique message types to post in verbatim mode.`)
						.setMinValue(1)
						.setMaxValue(25),
				),
		)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`sync`)
				.setDescription(`Confirm and apply quarantine denies across channels and categories.`),
		)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`quarantine`)
				.setDescription(`Manually assign the quarantine role to a user.`)
				.addUserOption(option =>
					option
						.setName(`user`)
						.setDescription(`User to quarantine.`)
						.setRequired(true),
				),
		)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`release`)
				.setDescription(`Remove raid quarantine and timeout state from a user.`)
				.addUserOption(option =>
					option
						.setName(`user`)
						.setDescription(`User to release.`)
						.setRequired(true),
				),
		)
		.setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
		.setContexts(InteractionContextType.Guild),

	help: {
		category: `raid`,
		permissions: [PermissionFlagsBits.ManageGuild],
		entries: [
			{
				command: `/raid setup/status/audit/drill`,
				description: `configure and test raid protection.`,
			},
			{
				command: `/raid incidents/incident/report/evidence`,
				description: `review incidents and post summaries or stored evidence.`,
			},
			{
				command: `/raid quarantine/release/sync`,
				description: `operate quarantine and channel overwrite tools.`,
			},
		],
	},

	async execute(interaction) {
		if (!await requireManageServer(interaction)) {
			return;
		}

		const subcommand = interaction.options.getSubcommand();

		try {
			if (subcommand === `setup`) {
				await openSetupPanel(interaction);
			} else if (subcommand === `status`) {
				const config = await getRaidConfig(interaction.guild.id);

				await interaction.reply({ embeds: [buildRaidStatusEmbed(config)], flags: MessageFlags.Ephemeral });
			} else if (subcommand === `audit`) {
				await interaction.deferReply({ flags: MessageFlags.Ephemeral });
				const config = await getRaidConfig(interaction.guild.id);
				const audit = await auditRaidConfiguration(interaction.guild, config);

				await interaction.editReply({ embeds: [buildRaidAuditEmbed(config, audit)] });
			} else if (subcommand === `drill`) {
				await interaction.deferReply({ flags: MessageFlags.Ephemeral });

				const drill = await buildRaidDrill(interaction.guild);
				const triggerLabel = drill.details?.incident?.triggerType === `join_spike` ? `Join Spike` : `Message Spam`;

				if (!drill.ok) {
					await interaction.editReply({
						content: `Raid drill could not run: ${drill.reason}`,
						embeds: drill.audit && drill.config ? [buildRaidAuditEmbed(drill.config, drill.audit, { drill: true })] : [],
					});
					return;
				}

				await interaction.editReply({
					content: [
						`Raid drill sent.`,
						`Trigger: ${triggerLabel}`,
						`Alert: ${drill.alertMessage.url}`,
						`Report: ${drill.reportMessage.url}`,
						`No roles, timeouts, deletions, pings, or database incidents were created.`,
					].join(`\n`),
				});
			} else if (subcommand === `incidents`) {
				const incidents = await listRecentIncidents(interaction.guild.id, interaction.options.getInteger(`limit`) || 10);

				await interaction.reply({ embeds: [buildIncidentListEmbed(incidents)], flags: MessageFlags.Ephemeral });
			} else if (subcommand === `incident`) {
				const details = await getIncidentDetails(interaction.guild.id, interaction.options.getInteger(`id`));

				if (!details) {
					await replyWithError(interaction, `Incident not found.`);
					return;
				}

				await interaction.reply({ embeds: [buildIncidentEmbed(details)], flags: MessageFlags.Ephemeral });
			} else if (subcommand === `report`) {
				const config = await getRaidConfig(interaction.guild.id);
				const result = await postIncidentReport(interaction.guild, config, interaction.options.getInteger(`id`));

				await interaction.reply({
					content: result.ok ? `Raid report posted.` : result.reason,
					flags: MessageFlags.Ephemeral,
				});
			} else if (subcommand === `evidence`) {
				await interaction.deferReply({ flags: MessageFlags.Ephemeral });

				const config = await getRaidConfig(interaction.guild.id);
				const result = await postIncidentEvidence(interaction.guild, config, interaction.options.getInteger(`id`), {
					includeFiles: interaction.options.getBoolean(`include_files`) || false,
					limit: interaction.options.getInteger(`limit`) || undefined,
					mode: interaction.options.getString(`mode`) || `summary`,
				});
				const content = result.ok ?
					`Raid evidence posted. Mode: ${result.mode}; messages posted: ${result.postedMessages}; unique message types: ${result.uniqueMessages}.` :
					result.reason;

				await interaction.editReply({ content });
			} else if (subcommand === `sync`) {
				await openSyncConfirmation(interaction);
			} else if (subcommand === `quarantine`) {
				await interaction.deferReply({ flags: MessageFlags.Ephemeral });
				const user = interaction.options.getUser(`user`, true);
				const actorMember = await resolveActorMember(interaction);
				const result = await quarantineUser(interaction.guild, user.id, `Manual raid quarantine`, { actorMember });

				await interaction.editReply({
					content: result.ok ? (result.message || `Quarantined ${user}.`) : result.reason,
				});
			} else if (subcommand === `release`) {
				await interaction.deferReply({ flags: MessageFlags.Ephemeral });
				const user = interaction.options.getUser(`user`, true);
				const actorMember = await resolveActorMember(interaction);
				const result = await releaseUser(interaction.guild, user.id, { actorMember });

				await interaction.editReply({
					content: result.ok ? (result.message || `Released ${user}.`) : result.reason,
				});
			}
		} catch (err) {
			logError(`Failed to execute raid command:`, err);
			await sendRaidErrorResponse(interaction, `Failed to execute raid command.`);
		}
	},

	async autocomplete(interaction) {
		const focusedOption = interaction.options.getFocused(true);
		if (focusedOption.name !== `id` || !interaction.guildId ||
			!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
			await interaction.respond([]);
			return;
		}
		const query = String(focusedOption.value ?? ``).toLowerCase().trim();
		const incidents = await listRecentIncidents(interaction.guildId, 25);
		const choices = incidents
			.map(incident => {
				const trigger = formatTriggerType(incident.triggerType);
				const date = incident.startedAt ? new Date(incident.startedAt).toISOString().slice(0, 10) : `unknown date`;
				return {
					id: incident.id,
					label: `#${incident.id} — ${trigger} (${date})`,
				};
			})
			.filter(item => !query || item.label.toLowerCase().includes(query) || String(item.id).includes(query))
			.slice(0, 25)
			.map(item => ({ name: item.label.slice(0, 100), value: item.id }));
		await interaction.respond(choices);
	},

	async handleComponent(interaction) {
		const [, setupId, scope, action, field] = interaction.customId.split(`:`);

		try {
			if (scope === `sync`) {
				await handleSyncComponent(interaction, setupId, action);
				return;
			}

			if (scope !== `setup`) {
				return;
			}

			const pendingSetup = await getPendingSetup(interaction, setupId);

			if (!pendingSetup) {
				return;
			}

			await handleSetupField(interaction, setupId, pendingSetup, action, field);
		} catch (err) {
			logError(`Failed to handle raid interaction:`, err);
			await sendRaidErrorResponse(interaction, `Failed to update raid setup.`);
		}
	},

	formatSyncErrorField,
	openSetupPanel,
};
