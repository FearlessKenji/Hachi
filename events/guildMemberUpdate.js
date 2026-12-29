// GuildMemberUpdate event handler.
//
// Refreshes a guild's Birthday Board in place when a member currently listed
// on the board changes their server nickname or display name.
const { Events } = require(`discord.js`);
const { refreshBirthdayBoardForDisplayNameChange } = require(`../utils/birthdays.js`);
const { warn } = require(`../utils/writeLog.js`);

module.exports = {
	name: Events.GuildMemberUpdate,

	async execute(oldMember, newMember) {
		if (!oldMember || oldMember.partial || !newMember?.guild?.id) {
			return;
		}
		if (oldMember.displayName === newMember.displayName) {
			return;
		}
		try {
			await refreshBirthdayBoardForDisplayNameChange(newMember.client, newMember.guild.id, newMember.id);
		} catch (err) {
			warn(`Failed to handle GuildMemberUpdate birthday board refresh for ${newMember.id} in ${newMember.guild.id}:`, err);
		}
	},
};
