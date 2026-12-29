// UserUpdate event handler.
//
// Refreshes active Birthday Boards in place when a user currently listed on a
// board changes their global display name or username.
const { Events } = require(`discord.js`);
const { refreshBirthdayBoardsForUserDisplayNameChange } = require(`../utils/birthdays.js`);
const { warn } = require(`../utils/writeLog.js`);

module.exports = {
	name: Events.UserUpdate,

	async execute(oldUser, newUser) {
		if (!oldUser || oldUser.partial || !newUser?.id) {
			return;
		}
		if (oldUser.globalName === newUser.globalName && oldUser.username === newUser.username) {
			return;
		}
		try {
			await refreshBirthdayBoardsForUserDisplayNameChange(newUser.client, newUser.id);
		} catch (err) {
			warn(`Failed to handle UserUpdate birthday board refresh for ${newUser.id}:`, err);
		}
	},
};
