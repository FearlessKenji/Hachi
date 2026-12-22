// Owner-only manual announcement command.
//
// This command deliberately does not run from startup, GitHub polling, or a
// version check. A configured owner must invoke it when user-facing patch notes
// should be posted to servers that opted in through /setup -> Hachi Updates.
const {
	InteractionContextType,
	MessageFlags,
	PermissionFlagsBits,
	SlashCommandBuilder,
} = require(`discord.js`);
const config = require(`../../../config/config.json`);
const {
	broadcastLatestPatchNotes,
	listPatchNoteReleases,
	normalizePatchNoteVersionId,
} = require(`../../../utils/announcements.js`);
const { requireManageServer } = require(`../../../utils/commandPermissions.js`);
const { isConfiguredOwner } = require(`../../../utils/configValues.js`);
const { isUnknownInteractionError } = require(`../../../utils/interactionErrors.js`);
const { error: logError, info, warn } = require(`../../../utils/writeLog.js`);

const RESULT_MESSAGE_LIMIT = 1900;

function appendResultText(messages, text) {
	let remaining = text;

	while (remaining) {
		const current = messages.at(-1) || ``;
		const separator = current ? `\n` : ``;
		const available = RESULT_MESSAGE_LIMIT - current.length - separator.length;

		if (available <= 0) {
			messages.push(``);
			continue;
		}

		messages[messages.length - 1] = `${current}${separator}${remaining.slice(0, available)}`;
		remaining = remaining.slice(available);

		if (remaining) {
			messages.push(``);
		}
	}
}

function summarizeResults(results) {
	const sent = results.filter(result => result.ok && !result.skipped).length;
	const skipped = results.filter(result => result.skipped).length;
	const failed = results.filter(result => !result.ok).length;
	const exceptionalResults = results.filter(result => result.skipped || !result.ok);
	const messages = [`Patch-note broadcast complete.
- Sent: ${sent}
- Skipped: ${skipped}
- Failed: ${failed}`];

	if (!exceptionalResults.length) {
		appendResultText(messages, `\nAll deliveries succeeded.`);
		return messages;
	}

	appendResultText(messages, `\nSkipped and failed results:`);
	for (const result of exceptionalResults) {
		const status = result.skipped ? `skipped` : `failed`;
		const guildLabel = `${result.guildName || `Unknown Server`} (${result.guildId})`;

		// Keep every actionable result, splitting across Discord-safe messages when necessary.
		appendResultText(messages, `- ${guildLabel}: ${status}. ${result.message}`);
	}

	return messages;
}

async function deliverResultMessages(interaction, messages) {
	try {
		await interaction.editReply({ content: messages[0] });
		for (const content of messages.slice(1)) {
			await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
		}
	} catch (err) {
		if (isUnknownInteractionError(err)) {
			// The broadcast already finished; an expired token only prevents showing
			// its private summary, so do not report the broadcast as failed.
			warn(`Patch-note broadcast completed, but the interaction expired before its results could be shown.`);
			return;
		}
		throw err;
	}
}

module.exports = {
	deliverResultMessages,
	summarizeResults,
	data: new SlashCommandBuilder()
		.setName(`announce`)
		.setDescription(`Owner-only Hachi announcement tools.`)
		.setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
		.setContexts(InteractionContextType.Guild)
		.addSubcommand(subcommand =>
			subcommand
				.setName(`patch-notes`)
				.setDescription(`Manually send the latest user-facing Hachi patch notes.`)
				.addBooleanOption(option =>
					option
						.setName(`force`)
						.setDescription(`Send again even if this patch-note ID was already delivered.`),
				)
				.addStringOption(option =>
					option
						.setName(`version`)
						.setDescription(`Specific patch-note version to announce (for example v3.15.0).`)
						.setAutocomplete(true)
						.setMaxLength(40),
				),
		),

	help: {
		hidden: true,
	},

	async autocomplete(interaction) {
		if (!isConfiguredOwner(config, interaction.user.id)) {
			await interaction.respond([]);
			return;
		}

		const focused = interaction.options.getFocused(true);
		if (focused.name !== `version`) {
			await interaction.respond([]);
			return;
		}

		const query = String(focused.value || ``).trim().toLowerCase();
		const choices = listPatchNoteReleases()
			.filter(release => !query || release.id.toLowerCase().includes(query) || release.heading.toLowerCase().includes(query))
			.slice(0, 25)
			.map(release => ({
				name: release.heading.slice(0, 100),
				value: release.id,
			}));

		await interaction.respond(choices);
	},

	async execute(interaction) {
		if (!isConfiguredOwner(config, interaction.user.id)) {
			await interaction.reply({ content: `You are not authorized to use this command.`, flags: MessageFlags.Ephemeral });
			return;
		}
		if (!await requireManageServer(interaction)) {
			return;
		}

		const subcommand = interaction.options.getSubcommand();

		if (subcommand !== `patch-notes`) {
			await interaction.reply({ content: `Unknown announcement action.`, flags: MessageFlags.Ephemeral });
			return;
		}

		await interaction.deferReply({ flags: MessageFlags.Ephemeral });

		let resultMessages;
		try {
			const force = interaction.options.getBoolean(`force`) || false;
			const version = normalizePatchNoteVersionId(interaction.options.getString(`version`));
			const results = await broadcastLatestPatchNotes(interaction.client, { force, version });

			info(`Manual patch-note broadcast requested by ${interaction.user.username}.`, {
				meta: {
					force,
					version,
					results: results.map(result => ({
						guildId: result.guildId,
						guildName: result.guildName,
						message: result.message,
						ok: result.ok,
						sent: result.sent,
						skipped: result.skipped,
					})),
				},
				module: `announcements`,
			});

			resultMessages = summarizeResults(results);
		} catch (err) {
			logError(`Failed to broadcast patch notes:`, err);
			await deliverResultMessages(interaction, [`Failed to broadcast patch notes: ${err.message}`]);
			return;
		}

		await deliverResultMessages(interaction, resultMessages);
	},
};
