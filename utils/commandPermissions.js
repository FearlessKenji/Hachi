const { MessageFlags, PermissionFlagsBits } = require(`discord.js`);
const { isInteractionResponseClosedError } = require(`./interactionErrors.js`);

async function sendEphemeralNotice(interaction, content) {
	const payload = {
		content,
		flags: MessageFlags.Ephemeral,
	};

	try {
		if (interaction.deferred && !interaction.replied) {
			await interaction.editReply({ content });
		} else if (interaction.replied || interaction.deferred) {
			await interaction.followUp(payload);
		} else {
			await interaction.reply(payload);
		}
	} catch (err) {
		if (!isInteractionResponseClosedError(err)) {
			throw err;
		}
	}
}

// Guild command defaults can be overridden in Discord, so check the member's
// current permission again before running an administrative command.
async function requireManageServer(interaction) {
	const memberPermissions = interaction.memberPermissions;
	if (memberPermissions?.has(PermissionFlagsBits.ManageGuild) ||
		memberPermissions?.has(PermissionFlagsBits.Administrator)) {
		return true;
	}

	await sendEphemeralNotice(interaction, `You need Manage Server to use this command.`);
	return false;
}

module.exports = {
	requireManageServer,
	sendEphemeralNotice,
};
