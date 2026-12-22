// Bulk message delete event.
//
// Moderator purges emit MESSAGE_DELETE_BULK rather than individual MessageDelete
// events. Forward each deleted message through messageDelete so managed panels,
// reaction roles, and rules verification records stay synchronized.
const { Events } = require(`discord.js`);
const messageDelete = require(`./messageDelete.js`);

module.exports = {
	name: Events.MessageBulkDelete,

	async execute(messages, channel) {
		const guildId = channel?.guildId || channel?.guild?.id || null;
		const client = channel?.client || null;

		for (const message of messages.values()) {
			const normalized = message?.guildId ?
				message :
				{
					channel,
					channelId: channel?.id || null,
					client,
					guild: channel?.guild || null,
					guildId,
					id: message?.id,
				};
			if (!normalized.id || !normalized.guildId) {
				continue;
			}
			await messageDelete.execute(normalized);
		}
	},
};
