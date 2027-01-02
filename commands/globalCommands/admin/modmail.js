// /modmail setup and administration plus persistent ticket button routing.
const {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	EmbedBuilder,
	InteractionContextType,
	MessageFlags,
	PermissionFlagsBits,
	RoleSelectMenuBuilder,
	SlashCommandBuilder,
	StringSelectMenuBuilder,
	StringSelectMenuOptionBuilder,
} = require(`discord.js`);
const { ModmailTickets } = require(`../../../database/dbObjects.js`);
const { requireManageServer } = require(`../../../utils/commandPermissions.js`);
const { createPendingSessionStore } = require(`../../../utils/pendingSessions.js`);
const { Op } = require(`sequelize`);
const {
	createTicket,
	ensureInfrastructure,
	getConfig,
	getRoleIds,
	handleTicketComponent,
	promptCreateTicket,
	sendStoredTranscript,
	ticketName,
} = require(`../../../utils/modmail.js`);

const pendingSetups = createPendingSessionStore();

function formatRoles(roleIds) {
	return roleIds.length ? roleIds.map(id => `<@&${id}>`).join(`, `) : `None`;
}

function setupEmbed(settings) {
	const effective = [...new Set([...settings.allowedRoleIds, ...settings.pingRoleIds])];

	return new EmbedBuilder()
		.setColor(0x5865f2)
		.setTitle(`Modmail Setup`)
		.setDescription(`Hachi will create and exclusively manage **#modmail** plus a private **Modmail Tickets** category.`)
		.addFields(
			{ name: `Ping Roles`, value: formatRoles(settings.pingRoleIds) },
			{ name: `Access-only Roles`, value: formatRoles(settings.allowedRoleIds) },
			{ name: `Effective Allowed Roles`, value: formatRoles(effective) },
			{ name: `Stored Ticket Limit`, value: String(settings.maxStoredTickets) },
			...(settings.notice ? [{ name: `Note`, value: settings.notice }] : []),
		)
		.setFooter({ text: `Ping roles automatically receive ticket access. @everyone cannot be added.` });
}

function setupComponents(setupId, parentSetupId = null) {
	const actionButtons = [
		new ButtonBuilder().setCustomId(`modmail:setup:${setupId}:submit`).setLabel(`Create or Update Modmail`).setStyle(ButtonStyle.Success),
	];
	if (parentSetupId) {
		actionButtons.push(
			new ButtonBuilder().setCustomId(`setup:${parentSetupId}:home`).setLabel(`Back to Setup`).setStyle(ButtonStyle.Secondary),
		);
	}
	return [
		new ActionRowBuilder().addComponents(
			new RoleSelectMenuBuilder().setCustomId(`modmail:setup:${setupId}:ping`).setPlaceholder(`Select roles to ping`).setMinValues(0).setMaxValues(25),
		),
		new ActionRowBuilder().addComponents(
			new RoleSelectMenuBuilder().setCustomId(`modmail:setup:${setupId}:allowed`).setPlaceholder(`Select additional allowed roles`).setMinValues(0).setMaxValues(25),
		),
		new ActionRowBuilder().addComponents(
			new StringSelectMenuBuilder().setCustomId(`modmail:setup:${setupId}:limit`).setPlaceholder(`Stored ticket limit`).addOptions(
				[25, 50, 100, 250].map(value => new StringSelectMenuOptionBuilder().setLabel(String(value)).setValue(String(value))),
			),
		),
		new ActionRowBuilder().addComponents(actionButtons),
	];
}

async function openSetupPanel(interaction, { parentSetupId = null, update = false } = {}) {
	const existing = await getConfig(interaction.guild.id);
	const roles = getRoleIds(existing);
	const settings = {
		allowedRoleIds: roles.allowedRoleIds,
		guildId: interaction.guild.id,
		maxStoredTickets: existing?.maxStoredTickets || 50,
		parentSetupId,
		pingRoleIds: roles.pingRoleIds,
		ticketCategoryId: existing?.ticketCategoryId || null,
		userId: interaction.user.id,
	};

	pendingSetups.set(interaction.id, settings);
	const payload = {
		content: null,
		embeds: [setupEmbed(settings)],
		components: setupComponents(interaction.id, parentSetupId),
	};
	if (update) {
		await interaction.update(payload);
		return;
	}
	await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

async function openSetup(interaction) {
	return openSetupPanel(interaction);
}

async function handleSetup(interaction, setupId, action) {
	const settings = pendingSetups.get(setupId);

	if (!settings || settings.userId !== interaction.user.id || settings.guildId !== interaction.guild.id) {
		return interaction.reply({ content: `This setup panel has expired. Run \`/modmail setup\` again.`, flags: MessageFlags.Ephemeral });
	}
	if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
		pendingSetups.delete(setupId);
		return interaction.update({ content: `You need Manage Server to set up modmail.`, embeds: [], components: [] });
	}

	settings.notice = null;
	if (action === `ping`) {
		const hadEveryone = interaction.values.includes(interaction.guild.id);
		settings.pingRoleIds = interaction.values.filter(id => id !== interaction.guild.id);
		if (hadEveryone) {
			settings.notice = `Ignored @everyone because ticket channels must stay private to configured staff roles and the ticket opener.`;
		}
	}
	if (action === `allowed`) {
		const hadEveryone = interaction.values.includes(interaction.guild.id);
		settings.allowedRoleIds = interaction.values.filter(id => id !== interaction.guild.id);
		if (hadEveryone) {
			settings.notice = `Ignored @everyone because ticket channels must stay private to configured staff roles and the ticket opener.`;
		}
	}
	if (action === `limit`) {
		settings.maxStoredTickets = Number(interaction.values[0]);
	}

	if (action !== `submit`) {
		return interaction.update({ embeds: [setupEmbed(settings)], components: setupComponents(setupId, settings.parentSetupId) });
	}

	await interaction.deferUpdate();
	const config = await ensureInfrastructure(interaction.guild, settings);
	pendingSetups.delete(setupId);
	await interaction.editReply({
		content: `Modmail is ready in <#${config.entryChannelId}>. Tickets will be created under <#${config.ticketCategoryId}>.`,
		embeds: [],
		components: [],
	});
}

async function showStatus(interaction) {
	const config = await getConfig(interaction.guild.id);

	if (!config) {
		return interaction.reply({ content: `Modmail is not configured. Run \`/modmail setup\`.`, flags: MessageFlags.Ephemeral });
	}

	const roles = getRoleIds(config);
	const stored = await ModmailTickets.count({ where: { guildId: interaction.guild.id, storedAt: { [Op.ne]: null } } });
	await interaction.reply({
		embeds: [new EmbedBuilder().setColor(0x5865f2).setTitle(`Modmail Status`).addFields(
			{ name: `Entry Channel`, value: `<#${config.entryChannelId}>`, inline: true },
			{ name: `Ticket Category`, value: `<#${config.ticketCategoryId}>`, inline: true },
			{ name: `Next Ticket`, value: ticketName(config.nextTicketNumber), inline: true },
			{ name: `Ping Roles`, value: formatRoles(roles.pingRoleIds) },
			{ name: `Additional Allowed Roles`, value: formatRoles(roles.allowedRoleIds) },
			{ name: `Stored Tickets`, value: `${stored}/${config.maxStoredTickets}`, inline: true },
		)],
		flags: MessageFlags.Ephemeral,
	});
}

function formatStoredDate(date) {
	if (!date) {
		return `unknown date`;
	}
	const parsed = new Date(date);
	return Number.isNaN(parsed.getTime()) ? `unknown date` : parsed.toISOString().slice(0, 10);
}

async function fetchStoredTicketByNumber(guildId, number) {
	if (!Number.isSafeInteger(number) || number < 1) {
		return null;
	}
	return ModmailTickets.findOne({
		where: { guildId, storedAt: { [Op.ne]: null }, ticketNumber: number },
	});
}

async function viewStored(interaction) {
	const requestedNumber = interaction.options.getInteger(`number`);
	if (requestedNumber !== null) {
		const ticket = await fetchStoredTicketByNumber(interaction.guild.id, requestedNumber);
		if (!ticket) {
			return interaction.reply({ content: `Stored ticket ${ticketName(requestedNumber)} was not found.`, flags: MessageFlags.Ephemeral });
		}
		return sendStoredTranscript(interaction, ticket);
	}

	const tickets = await ModmailTickets.findAll({
		limit: 25,
		order: [[`storedAt`, `DESC`]],
		where: { guildId: interaction.guild.id, storedAt: { [Op.ne]: null } },
	});
	if (!tickets.length) {
		return interaction.reply({ content: `No tickets are stored.`, flags: MessageFlags.Ephemeral });
	}

	const lines = tickets.map(ticket =>
		`• **${ticketName(ticket.ticketNumber)}** — opened by <@${ticket.openerId}>, stored <t:${Math.floor(new Date(ticket.storedAt).getTime() / 1000)}:R>`,
	);
	const output = [];
	let length = 0;
	for (const [index, line] of lines.entries()) {
		const remaining = lines.length - index - 1;
		const suffix = remaining > 0 ? `\n…and ${remaining} more in the menu below.` : ``;
		if (length + (output.length ? 1 : 0) + line.length + suffix.length > 2000) {
			output.push(`…and ${lines.length - index} more in the menu below.`);
			break;
		}
		output.push(line);
		length += (output.length > 1 ? 1 : 0) + line.length;
	}
	const content = output.join(`\n`);
	const select = new StringSelectMenuBuilder()
		.setCustomId(`modmail:stored:view`)
		.setPlaceholder(`Select a stored ticket to download its transcript`)
		.addOptions(tickets.map(ticket => new StringSelectMenuOptionBuilder()
			.setLabel(ticketName(ticket.ticketNumber))
			.setDescription(`Stored ${formatStoredDate(ticket.storedAt)} • Opener ID ${ticket.openerId}`.slice(0, 100))
			.setValue(String(ticket.ticketNumber))));

	await interaction.reply({
		content,
		components: [new ActionRowBuilder().addComponents(select)],
		allowedMentions: { parse: [] },
		flags: MessageFlags.Ephemeral,
	});
}

async function handleStoredSelect(interaction) {
	if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
		return interaction.reply({ content: `You need Manage Server to retrieve stored modmail transcripts.`, flags: MessageFlags.Ephemeral });
	}
	const number = Number(interaction.values?.[0]);
	const ticket = await fetchStoredTicketByNumber(interaction.guild.id, number);
	if (!ticket) {
		return interaction.reply({ content: `That stored ticket was not found.`, flags: MessageFlags.Ephemeral });
	}
	return sendStoredTranscript(interaction, ticket);
}

async function deleteStored(interaction) {
	const number = interaction.options.getInteger(`number`, true);
	const ticket = await ModmailTickets.findOne({
		where: { guildId: interaction.guild.id, storedAt: { [Op.ne]: null }, ticketNumber: number },
	});

	if (!ticket) {
		return interaction.reply({ content: `Stored ticket ${ticketName(number)} was not found.`, flags: MessageFlags.Ephemeral });
	}

	const isOpen = ticket.channelId && !ticket.closedAt;
	ticket.transcript = null;
	ticket.storedAt = null;
	ticket.storedBy = null;
	ticket.status = isOpen ? `open` : ticket.channelId ? `closed` : `deleted`;
	ticket.deleteAt = ticket.channelId && !isOpen ? new Date(Date.now() + 15 * 24 * 60 * 60 * 1000) : null;
	await ticket.save();
	await interaction.reply({ content: `Removed the stored transcript for ${ticketName(number)}.`, flags: MessageFlags.Ephemeral });
}

module.exports = {
	data: new SlashCommandBuilder()
		.setName(`modmail`)
		.setDescription(`Configure and manage Modmail tickets.`)
		.setContexts(InteractionContextType.Guild)
		.setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
		.addSubcommand(command => command.setName(`setup`).setDescription(`Create or update the Modmail system.`))
		.addSubcommand(command => command.setName(`status`).setDescription(`Show the current Modmail configuration.`))
		.addSubcommand(command => command.setName(`stored`).setDescription(`Look up and download stored Modmail ticket transcripts.`)
			.addIntegerOption(option => option.setName(`number`).setDescription(`Ticket number to download (leave blank to browse stored tickets).`).setMinValue(1).setAutocomplete(true)))
		.addSubcommand(command => command.setName(`delete-stored`).setDescription(`Remove a stored ticket transcript.`)
			.addIntegerOption(option => option.setName(`number`).setDescription(`Ticket number, without leading zeroes.`).setRequired(true).setMinValue(1).setAutocomplete(true))),

	help: {
		category: `management`,
		permissions: [PermissionFlagsBits.ManageGuild],
		entries: [
			{ command: `/modmail setup`, description: `create the managed Modmail entry channel and configure staff roles.` },
			{ command: `/modmail status`, description: `show Modmail channels, roles, numbering, and storage usage.` },
			{ command: `/modmail stored`, description: `browse and download stored ticket transcripts.` },
			{ command: `/modmail delete-stored`, description: `remove a stored ticket transcript.` },
		],
	},

	async execute(interaction) {
		if (!await requireManageServer(interaction)) {
			return;
		}

		const subcommand = interaction.options.getSubcommand();

		if (subcommand === `setup`) {
			return openSetup(interaction);
		}
		if (subcommand === `status`) {
			return showStatus(interaction);
		}
		if (subcommand === `stored`) {
			return viewStored(interaction);
		}
		if (subcommand === `delete-stored`) {
			return deleteStored(interaction);
		}
	},

	async autocomplete(interaction) {
		const focusedOption = interaction.options.getFocused(true);
		if (focusedOption.name !== `number` || !interaction.guildId ||
			!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
			await interaction.respond([]);
			return;
		}
		const query = String(focusedOption.value ?? ``).toLowerCase().trim();
		const tickets = await ModmailTickets.findAll({
			limit: 250,
			order: [[`storedAt`, `DESC`]],
			where: { guildId: interaction.guildId, storedAt: { [Op.ne]: null } },
		});
		const choices = tickets
			.filter(ticket => {
				if (!query) {
					return true;
				}
				return String(ticket.ticketNumber).includes(query) ||
					ticketName(ticket.ticketNumber).includes(query) ||
					String(ticket.openerId || ``).includes(query);
			})
			.slice(0, 25)
			.map(ticket => ({
				name: `${ticketName(ticket.ticketNumber)} — stored ${formatStoredDate(ticket.storedAt)} (opener ${ticket.openerId})`.slice(0, 100),
				value: ticket.ticketNumber,
			}));
		await interaction.respond(choices);
	},

	async handleComponent(interaction) {
		const parts = interaction.customId.split(`:`);

		if (parts[1] === `create`) {
			return promptCreateTicket(interaction);
		}
		if (parts[1] === `create-confirm`) {
			return createTicket(interaction, { fromConfirmation: true });
		}
		if (parts[1] === `create-cancel`) {
			return interaction.update({ content: `Ticket creation cancelled.`, components: [] });
		}
		if (parts[1] === `setup`) {
			return handleSetup(interaction, parts[2], parts[3]);
		}
		if (parts[1] === `stored` && parts[2] === `view`) {
			return handleStoredSelect(interaction);
		}
		if (parts[1] === `ticket`) {
			return handleTicketComponent(interaction, parts[2], parts[3], parts[4]);
		}
	},

	openSetupPanel,
};
