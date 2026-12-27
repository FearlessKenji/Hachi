// "Edit Rules" message context command.
//
// Opens an in-place modal editor for an existing Hachi-posted rules message
// without reposting it or disturbing its verification reactions.
const {
	ApplicationCommandType,
	ContextMenuCommandBuilder,
	InteractionContextType,
	MessageFlags,
	PermissionFlagsBits,
} = require(`discord.js`);
const { ReactionRoleMessages } = require(`../../../database/dbObjects.js`);
const { requireManageServer } = require(`../../../utils/commandPermissions.js`);
const { error } = require(`../../../utils/writeLog.js`);

module.exports = {
	data: new ContextMenuCommandBuilder()
		.setName(`Edit Rules`)
		.setType(ApplicationCommandType.Message)
		.setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
		.setContexts(InteractionContextType.Guild),

	help: {
		category: `management`,
		permissions: [PermissionFlagsBits.ManageGuild],
		entries: [
			{
				command: `Edit Rules`,
				description: `message context menu for editing existing rules messages in place.`,
			},
		],
	},

	async execute(interaction) {
		if (!await requireManageServer(interaction)) {
			return;
		}

		try {
			const targetMessage = interaction.targetMessage;
			const botId = interaction.client?.user?.id;
			const firstEmbed = targetMessage?.embeds?.[0];

			if (!targetMessage || (botId && targetMessage.author?.id !== botId) || !firstEmbed ||
				(!firstEmbed.title && !firstEmbed.description) || targetMessage.components?.length) {
				await interaction.reply({
					content: `That message is not an editable Hachi rules embed.`,
					flags: MessageFlags.Ephemeral,
				});
				return;
			}

			const reactionPanel = await ReactionRoleMessages.findOne({
				raw: true,
				where: {
					guildId: interaction.guild.id,
					messageId: targetMessage.id,
				},
			});
			if (reactionPanel) {
				await interaction.reply({
					content: `That message is a reaction-role panel. Use **Edit Reaction Roles** instead.`,
					flags: MessageFlags.Ephemeral,
				});
				return;
			}

			const rulesCommand = interaction.client.commands?.get?.(`rules`) || require(`../admin/rules.js`);
			await rulesCommand.startEditFromContext(interaction, targetMessage);
		} catch (err) {
			error(`Failed to edit rules from context menu:`, err);

			const payload = {
				content: `Failed to open that rules message for editing: ${err.message}`,
				flags: MessageFlags.Ephemeral,
			};

			if (interaction.replied || interaction.deferred) {
				await interaction.followUp(payload);
			} else {
				await interaction.reply(payload);
			}
		}
	},
};
