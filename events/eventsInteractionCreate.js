// Central interaction router.
//
// Discord sends slash commands, autocomplete requests, buttons, select menus,
// modals, and context-menu commands through the same InteractionCreate event.
// This file classifies the interaction and delegates to the command module that
// owns the matching command/component/modal behavior.
const { Events, MessageFlags } = require(`discord.js`);
const { warn, error } = require(`../utils/writeLog.js`);
const { autocompletes } = require(`../utils/autocompletes.js`);
const { sendAnnouncementWarningToManager } = require(`../utils/announcements.js`);
const { sendVerificationPanelWarningToManager } = require(`../utils/twitchVerificationPanels.js`);
const { isInteractionResponseClosedError, isUnknownInteractionError } = require(`../utils/interactionErrors.js`);

async function sendInteractionError(interaction) {
	const payload = {
		content: `Something went wrong.`,
		flags: MessageFlags.Ephemeral,
	};

	try {
		if (interaction.replied || interaction.deferred) {
			await interaction.followUp(payload);
		} else {
			await interaction.reply(payload);
		}
	} catch (err) {
		if (isInteractionResponseClosedError(err)) {
			warn(`Could not send an interaction error response because the interaction is no longer available.`);
			return;
		}
		error(`Failed to send interaction error response:`, err);
	}
}

async function runInteractionHandler(interaction, { errorMessage, expiredMessage, handler }) {
	try {
		await handler();
	} catch (err) {
		if (isUnknownInteractionError(err)) {
			warn(expiredMessage);
		} else {
			error(errorMessage, err);
			if (!isInteractionResponseClosedError(err)) {
				await sendInteractionError(interaction);
			}
		}
	}
}

module.exports = {
	name: Events.InteractionCreate,

	async execute(interaction) {
		// Autocomplete interactions are handled before command dispatch because
		// Discord expects an autocomplete response, not a normal slash reply.
		if (interaction.isAutocomplete()) {
			try {
				const command = interaction.client?.commands?.get?.(interaction.commandName);
				// Prefer a command-owned autocomplete handler (e.g. /announce version)
				// before falling back to the shared static autocomplete tables.
				if (typeof command?.autocomplete === `function`) {
					await command.autocomplete(interaction);
				} else {
					await interaction.respond(autocompletes(interaction));
				}
			} catch (err) {
				if (isUnknownInteractionError(err)) {
					warn(`Autocomplete interaction for ${interaction.commandName} expired before Hachi could respond.`);
				} else {
					error(`Error responding to autocomplete for ${interaction.commandName}:`, err);
				}
			}
			return;
		}

		// Slash commands
		if (interaction.isChatInputCommand()) {
			const command = interaction.client.commands.get(interaction.commandName);

			if (!command) {
				warn(`No command matching ${interaction.commandName} was found.`);
				return;
			}

			await runInteractionHandler(interaction, {
				errorMessage: `Error executing ${interaction.commandName}`,
				expiredMessage: `Interaction for ${interaction.commandName} expired before Hachi could respond.`,
				handler: async () => {
					await command.execute(interaction);
					// Delivery warnings remain private and isolated from each other.
					for (const [label, sendWarning] of [
						[`update-channel`, sendAnnouncementWarningToManager],
						[`Twitch verification panel`, sendVerificationPanelWarningToManager],
					]) {
						try {
							await sendWarning(interaction);
						} catch (warningError) {
							warn(`Could not send a ${label} warning after ${interaction.commandName}.`, warningError);
						}
					}
				},
			});
			return;
		}

		// Message context menus
		if (interaction.isMessageContextMenuCommand()) {
			const command = interaction.client.commands.get(interaction.commandName);

			if (!command) {
				warn(`No context command matching ${interaction.commandName} was found.`);
				return;
			}

			await runInteractionHandler(interaction, {
				errorMessage: `Error executing ${interaction.commandName}`,
				expiredMessage: `Interaction for ${interaction.commandName} expired before Hachi could respond.`,
				handler: () => command.execute(interaction),
			});
			return;
		}

		// Message components route by the first customId segment, which matches the
		// command name that created the buttons or select menus.
		if (
			interaction.isButton() ||
			interaction.isStringSelectMenu() ||
			interaction.isChannelSelectMenu() ||
			interaction.isRoleSelectMenu() ||
			interaction.isUserSelectMenu?.()
		) {
			const [commandName] = interaction.customId.split(`:`);
			const command = interaction.client.commands.get(commandName);

			if (!command?.handleComponent) {
				return;
			}

			await runInteractionHandler(interaction, {
				errorMessage: `Error handling interaction:`,
				expiredMessage: `Interaction expired before Hachi could handle it.`,
				handler: () => command.handleComponent(interaction),
			});
			return;
		}

		// Modal submissions route by the first customId segment, which matches the
		// command name that opened the modal.
		if (interaction.isModalSubmit()) {
			const [commandName] = interaction.customId.split(`:`);
			const command = interaction.client.commands.get(commandName);

			if (!command?.handleModalSubmit) {
				return;
			}

			await runInteractionHandler(interaction, {
				errorMessage: `Error handling modal submit:`,
				expiredMessage: `Interaction expired before Hachi could handle it.`,
				handler: () => command.handleModalSubmit(interaction),
			});
		}
	},
};
