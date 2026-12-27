// /rules command.
//
// Posts rules embeds and optional verification panels. Modal submissions collect
// long-form rules text, and reaction events later grant the configured role.
const {
	ActionRowBuilder,
	ChannelType,
	EmbedBuilder,
	InteractionContextType,
	MessageFlags,
	ModalBuilder,
	PermissionFlagsBits,
	SlashCommandBuilder,
	TextInputBuilder,
	TextInputStyle,
} = require(`discord.js`);
const { RulesVerificationMessages, Servers, sequelize } = require(`../../../database/dbObjects.js`);
const { normalizeColorInput, supportedColorText } = require(`../../../utils/colors.js`);
const { RULES_VERIFICATION_EMOJI } = require(`../../../utils/rulesVerification.js`);
const { roleIsAssignable } = require(`../../../utils/reactionRoles.js`);
const { requireManageServer } = require(`../../../utils/commandPermissions.js`);
const { createPendingSessionStore } = require(`../../../utils/pendingSessions.js`);
const { error } = require(`../../../utils/writeLog.js`);

const PENDING_RULES_TTL_MS = 15 * 60 * 1000;
const pendingRules = createPendingSessionStore({ ttlMs: PENDING_RULES_TTL_MS });
const RULES_TITLE_INPUT_ID = `title`;
const RULES_BODY_INPUT_ID = `body`;
const RULES_COLOR_INPUT_ID = `color`;
const RULES_VERIFICATION_COLOR = 0x57f287;
const DEFAULT_RULES_TITLE = `Server Rules`;
const DEFAULT_RULES_BODY = `Please read and understand the following:

1. Treat everyone with respect. Absolutely no harassment, witch hunting, sexism, racism, or hate speech will be tolerated.

2. No spam or self-promotion (server invites, advertisements, etc) without permission from a staff member. This includes DMing fellow members.

3. No NSFW or obscene content. This includes text, images, or links featuring nudity, sex, hard violence, or other graphically disturbing content.

4. If you see something against the rules or something that makes you feel unsafe, let staff know. We want this server to be a welcoming space!`;
const RULES_VERIFICATION_DESCRIPTION = `Once you have read and understand the rules, react with ${RULES_VERIFICATION_EMOJI} to gain access to the rest of the server.`;

function hasPermission(interaction, permission) {
	return interaction.memberPermissions?.has(permission) || false;
}

function clearPendingRules(setupId) {
	pendingRules.delete(setupId);
}

function trackPendingRules(setupId, pending) {
	pendingRules.set(setupId, pending);
}

function buildRulesModal(setupId, {
	action = `post`,
	body = DEFAULT_RULES_BODY,
	colorHex = null,
	modalTitle = `Post Rules`,
	title = DEFAULT_RULES_TITLE,
} = {}) {
	const titleInput = new TextInputBuilder()
		.setCustomId(RULES_TITLE_INPUT_ID)
		.setLabel(`Rules title`)
		.setStyle(TextInputStyle.Short)
		.setRequired(true)
		.setMaxLength(256)
		.setValue(String(title || DEFAULT_RULES_TITLE).slice(0, 256));

	const bodyInput = new TextInputBuilder()
		.setCustomId(RULES_BODY_INPUT_ID)
		.setLabel(`Rules body`)
		.setStyle(TextInputStyle.Paragraph)
		.setRequired(true)
		.setMaxLength(4000)
		.setValue(String(body || DEFAULT_RULES_BODY).slice(0, 4000));

	const rows = [
		new ActionRowBuilder().addComponents(titleInput),
		new ActionRowBuilder().addComponents(bodyInput),
	];

	if (action === `edit`) {
		const colorInput = new TextInputBuilder()
			.setCustomId(RULES_COLOR_INPUT_ID)
			.setLabel(`Embed color (name or #hex, optional)`)
			.setStyle(TextInputStyle.Short)
			.setRequired(false)
			.setMaxLength(32);
		if (colorHex) {
			colorInput.setValue(colorHex);
		}
		rows.push(new ActionRowBuilder().addComponents(colorInput));
	}

	return new ModalBuilder()
		.setCustomId(`rules:${setupId}:${action}`)
		.setTitle(modalTitle)
		.addComponents(rows);
}

function buildRulesEmbed(title, body, color) {
	return new EmbedBuilder()
		.setColor(color)
		.setTitle(title)
		.setDescription(body);
}

function buildVerificationEmbed() {
	return new EmbedBuilder()
		.setColor(RULES_VERIFICATION_COLOR)
		.setTitle(`Server Access`)
		.setDescription(RULES_VERIFICATION_DESCRIPTION);
}

function formatHexColor(color) {
	return `#${color.toString(16).padStart(6, `0`)}`;
}

function getVerificationRoleError(interaction, role) {
	if (!role) {
		return null;
	}

	if (!hasPermission(interaction, PermissionFlagsBits.ManageRoles)) {
		return `You need Manage Roles to configure rules verification.`;
	}

	if (!roleIsAssignable(interaction.guild, role, interaction.member)) {
		return `I cannot assign ${role}. Make sure the bot has Manage Roles and that the selected role is below both the bot and you.`;
	}

	return null;
}

async function startPost(interaction) {
	if (!interaction.inGuild()) {
		await interaction.reply({
			content: `Rules can only be posted in a server.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	if (!hasPermission(interaction, PermissionFlagsBits.ManageGuild)) {
		await interaction.reply({
			content: `You need Manage Server to post rules.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	const channel = interaction.options.getChannel(`channel`);
	const colorResult = normalizeColorInput(interaction.options.getString(`color`));
	const verificationRole = interaction.options.getRole(`verification`);

	if (!colorResult) {
		await interaction.reply({
			content: `I do not recognize that color. ${supportedColorText()}`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	const verificationRoleError = getVerificationRoleError(interaction, verificationRole);

	if (verificationRoleError) {
		await interaction.reply({
			content: verificationRoleError,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	const setupId = interaction.id;

	trackPendingRules(setupId, {
		channelId: channel.id,
		color: colorResult.color,
		guildId: interaction.guild.id,
		userId: interaction.user.id,
		verificationRoleId: verificationRole?.id || null,
	});

	await interaction.showModal(buildRulesModal(setupId));
}

async function getPendingRules(interaction, setupId) {
	const pending = pendingRules.get(setupId);

	if (!pending) {
		await interaction.reply({
			content: `This rules setup expired. Run \`/rules\` again.`,
			flags: MessageFlags.Ephemeral,
		});
		return null;
	}

	if (pending.userId !== interaction.user.id || pending.guildId !== interaction.guild.id) {
		await interaction.reply({
			content: `Only the admin who started this rules setup can submit it.`,
			flags: MessageFlags.Ephemeral,
		});
		return null;
	}
	// The modal can remain open after an admin loses Manage Server access.
	if (!hasPermission(interaction, PermissionFlagsBits.ManageGuild)) {
		clearPendingRules(setupId);
		await interaction.reply({ content: `You need Manage Server to post rules.`, flags: MessageFlags.Ephemeral });
		return null;
	}

	return pending;
}

async function getTargetChannel(interaction, pending) {
	const channel = await interaction.guild.channels.fetch(pending.channelId).catch(() => null);

	if (!channel?.send) {
		throw new Error(`I cannot send messages in the selected channel.`);
	}

	return channel;
}

async function getVerificationRole(interaction, pending) {
	if (!pending.verificationRoleId) {
		return null;
	}

	await interaction.guild.roles.fetch().catch(() => null);
	await interaction.guild.members.fetchMe().catch(() => null);

	const role = interaction.guild.roles.cache.get(pending.verificationRoleId);
	const verificationRoleError = getVerificationRoleError(interaction, role);

	if (verificationRoleError) {
		throw new Error(verificationRoleError);
	}

	return role;
}

async function saveRulesVerification(pending, message, role) {
	await message.react(RULES_VERIFICATION_EMOJI);
	await sequelize.transaction(async transaction => {
		await Servers.upsert({ guildId: pending.guildId }, { transaction });
		// The old verification ID remains usable if saving its replacement fails.
		await RulesVerificationMessages.destroy({
			transaction,
			where: { guildId: pending.guildId },
		});
		await RulesVerificationMessages.create({
			channelId: pending.channelId,
			emoji: RULES_VERIFICATION_EMOJI,
			guildId: pending.guildId,
			messageId: message.id,
			roleId: role.id,
		}, { transaction });
	});
}

async function postRulesFromModal(interaction, pending) {
	const title = interaction.fields.getTextInputValue(RULES_TITLE_INPUT_ID).trim();
	const body = interaction.fields.getTextInputValue(RULES_BODY_INPUT_ID).trim();

	if (!title || !body) {
		await interaction.reply({
			content: `Rules title and body are required.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	await interaction.deferReply({ flags: MessageFlags.Ephemeral });

	const channel = await getTargetChannel(interaction, pending);
	const verificationRole = await getVerificationRole(interaction, pending);
	const embeds = [buildRulesEmbed(title, body, pending.color)];

	if (verificationRole) {
		embeds.push(buildVerificationEmbed());
	}

	const message = await channel.send({ embeds });

	if (verificationRole) {
		try {
			await saveRulesVerification(pending, message, verificationRole);
		} catch (err) {
			await message.delete().catch(deleteError =>
				error(`Failed to remove an unsaved rules verification message ${message.id}:`, deleteError));
			throw err;
		}
	}

	const verificationText = verificationRole ?
		` Verification is enabled for ${verificationRole}.` :
		``;

	await interaction.editReply({
		content: `Rules posted in ${channel} with color ${formatHexColor(pending.color)}.${verificationText}`,
	});
}

async function startEditFromContext(interaction, targetMessage) {
	const rulesEmbed = targetMessage.embeds?.[0];
	const currentColor = Number.isInteger(rulesEmbed?.color) ? rulesEmbed.color : 0x5865f2;
	const setupId = interaction.id;

	trackPendingRules(setupId, {
		channelId: targetMessage.channelId,
		color: currentColor,
		guildId: interaction.guild.id,
		messageId: targetMessage.id,
		userId: interaction.user.id,
	});

	await interaction.showModal(buildRulesModal(setupId, {
		action: `edit`,
		body: rulesEmbed?.description || DEFAULT_RULES_BODY,
		colorHex: formatHexColor(currentColor),
		modalTitle: `Edit Rules`,
		title: rulesEmbed?.title || DEFAULT_RULES_TITLE,
	}));
}

async function editRulesFromModal(interaction, pending) {
	const title = interaction.fields.getTextInputValue(RULES_TITLE_INPUT_ID).trim();
	const body = interaction.fields.getTextInputValue(RULES_BODY_INPUT_ID).trim();
	const rawColor = interaction.fields.getTextInputValue(RULES_COLOR_INPUT_ID)?.trim() || ``;

	if (!title || !body) {
		await interaction.reply({
			content: `Rules title and body are required.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	let nextColor = pending.color;
	if (rawColor) {
		const colorResult = normalizeColorInput(rawColor);
		if (!colorResult) {
			await interaction.reply({
				content: `I do not recognize that color. ${supportedColorText()}`,
				flags: MessageFlags.Ephemeral,
			});
			return;
		}
		nextColor = colorResult.color;
	}

	await interaction.deferReply({ flags: MessageFlags.Ephemeral });

	const channel = await getTargetChannel(interaction, pending);
	const message = await channel.messages.fetch(pending.messageId).catch(() => null);
	if (!message) {
		throw new Error(`The rules message could not be found in ${channel}.`);
	}

	// Preserve any secondary embeds (such as the Server Access verification embed)
	// and existing message reactions when updating the rules text in place.
	const preservedEmbeds = (message.embeds || []).slice(1).map(embed => EmbedBuilder.from(embed));
	await message.edit({
		embeds: [buildRulesEmbed(title, body, nextColor), ...preservedEmbeds],
	});

	await interaction.editReply({
		content: `Rules updated in ${channel} with color ${formatHexColor(nextColor)}.`,
	});
}

async function handleModalSubmit(interaction) {
	const [, setupId, action] = interaction.customId.split(`:`);

	if (action !== `post` && action !== `edit`) {
		return;
	}

	const pending = await getPendingRules(interaction, setupId);

	if (!pending) {
		return;
	}

	try {
		if (action === `edit`) {
			await editRulesFromModal(interaction, pending);
		} else {
			await postRulesFromModal(interaction, pending);
		}
		clearPendingRules(setupId);
	} catch (err) {
		const verb = action === `edit` ? `edit` : `post`;
		error(`Failed to ${verb} rules:`, err);
		clearPendingRules(setupId);

		const payload = {
			content: `Failed to ${verb} rules: ${err.message}`,
			flags: MessageFlags.Ephemeral,
		};

		if (interaction.replied || interaction.deferred) {
			await interaction.followUp(payload);
		} else {
			await interaction.reply(payload);
		}
	}
}

module.exports = {
	data: new SlashCommandBuilder()
		.setName(`rules`)
		.setDescription(`Post server rules.`)
		.addChannelOption(option =>
			option
				.setName(`channel`)
				.setDescription(`Channel to post the rules in.`)
				.setRequired(true)
				.addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
		)
		.addStringOption(option =>
			option
				.setName(`color`)
				.setDescription(`Embed color name or hex code.`)
				.setAutocomplete(true),
		)
		.addRoleOption(option =>
			option
				.setName(`verification`)
				.setDescription(`Optional role granted when members react with the check mark.`),
		)
		.setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
		.setContexts(InteractionContextType.Guild),

	help: {
		category: `management`,
		permissions: [PermissionFlagsBits.ManageGuild],
		entries: [
			{
				command: `/rules`,
				description: `post a rules embed with optional reaction verification.`,
			},
		],
	},

	async execute(interaction) {
		if (!await requireManageServer(interaction)) {
			return;
		}

		try {
			await startPost(interaction);
		} catch (err) {
			error(`Failed to execute rules:`, err);

			const payload = {
				content: `Failed to execute rules: ${err.message}`,
				flags: MessageFlags.Ephemeral,
			};

			if (interaction.replied || interaction.deferred) {
				await interaction.followUp(payload);
			} else {
				await interaction.reply(payload);
			}
		}
	},

	handleModalSubmit,
	startEditFromContext,
};
