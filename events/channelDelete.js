// Channel delete event.
//
// Several features store channel IDs. This cleanup path prevents deleted
// channels from being reused as notification, birthday, rules, or report targets.
const { Events } = require(`discord.js`);
const {
	BirthdayBoardRetiredMessages,
	BirthdayConfigs,
	LinkFixWhitelists,
	ModmailConfigs,
	ModmailTickets,
	RaidConfigs,
	RulesVerificationMessages,
	Servers,
	TwitchVerificationPanels,
} = require(`../database/dbObjects.js`);
const { disablePanelsForDeletedChannel } = require(`../utils/reactionRoles.js`);
const { invalidateEntryChannelCache } = require(`../utils/modmail.js`);
const { clearRaidConfigCache } = require(`../utils/raidProtection.js`);
const { error, info } = require(`../utils/writeLog.js`);

async function runIsolatedCleanup(label, operation) {
	try {
		return await operation();
	} catch (err) {
		error(`Failed channel deletion cleanup (${label}):`, err);
		return null;
	}
}

module.exports = {
	name: Events.ChannelDelete,

	async execute(channel) {
		if (!channel.guild) {
			return;
		}

		const guildId = channel.guild.id;
		const channelId = channel.id;

		// Isolate each feature so a single cleanup failure never skips other tables.
		await runIsolatedCleanup(`birthdays`, async () => {
			await BirthdayBoardRetiredMessages.destroy({ where: { channelId, guildId } });
			const config = await BirthdayConfigs.findByPk(guildId);
			if (!config) {
				return;
			}
			if (config.channelId === channelId || config.boardChannelId === channelId) {
				await config.destroy();
				info(`Removed birthday config after board channel deletion ${channelId} in guild ${guildId}.`);
				return;
			}
			const updates = {};
			if (config.weekChannelId === channelId) {
				updates.weekChannelId = null;
			}
			if (config.dayChannelId === channelId) {
				updates.dayChannelId = null;
			}
			if (Object.keys(updates).length) {
				await config.update(updates);
				info(`Cleared deleted birthday notification channel ${channelId} in guild ${guildId}.`);
			}
		});

		await runIsolatedCleanup(`reaction-roles`, async () => {
			const panels = await disablePanelsForDeletedChannel(guildId, channelId);
			if (panels.length) {
				info(`Disabled ${panels.length} reaction-role panel(s) after channel deletion ${channelId}.`);
			}
		});

		await runIsolatedCleanup(`rules-verification`, async () => {
			const removed = await RulesVerificationMessages.destroy({ where: { channelId, guildId } });
			if (removed) {
				info(`Removed ${removed} rules verification record(s) after channel deletion ${channelId}.`);
			}
		});

		await runIsolatedCleanup(`modmail`, async () => {
			const clearedEntries = await ModmailConfigs.update(
				{ entryChannelId: null, panelMessageId: null },
				{ where: { guildId, entryChannelId: channelId } },
			);
			if (clearedEntries[0]) {
				invalidateEntryChannelCache(guildId);
			}
			const clearedCategories = await ModmailConfigs.update(
				{ ticketCategoryId: null },
				{ where: { guildId, ticketCategoryId: channelId } },
			);
			const removedTickets = await ModmailTickets.findAll({
				where: { guildId, channelId },
			});
			for (const ticket of removedTickets) {
				await ticket.update({
					channelId: null,
					deleteAt: null,
					status: ticket.storedAt ? `stored` : `deleted`,
				});
			}
			if (clearedEntries[0] || clearedCategories[0] || removedTickets.length) {
				info(`Reconciled Modmail state after channel deletion ${channelId}.`);
			}
		});

		await runIsolatedCleanup(`twitch-verification-panel`, async () => {
			const twitchPanel = await TwitchVerificationPanels.findByPk(guildId);
			if (twitchPanel?.channelId === channelId) {
				await twitchPanel.update({ failureCode: `unavailable`, messageId: null });
			}
		});

		await runIsolatedCleanup(`link-fix-whitelist`, async () => {
			await LinkFixWhitelists.destroy({ where: { guildId, target: channelId, type: `channel` } });
		});

		await runIsolatedCleanup(`server-channels`, async () => {
			const server = await Servers.findByPk(guildId);
			if (!server) {
				return;
			}
			const updates = {};
			for (const field of [
				`selfTwitchChannelId`,
				`selfKickChannelId`,
				`affiliateChannelId`,
				`commandMonitoringChannelId`,
				`hachiAnnouncementChannelId`,
			]) {
				if (server[field] === channelId) {
					updates[field] = null;
				}
			}
			if (Object.keys(updates).length) {
				await server.update(updates);
				info(`Cleared deleted server target channel ${channelId} in guild ${guildId}.`);
			}
		});

		await runIsolatedCleanup(`raid-channels`, async () => {
			const raidConfig = await RaidConfigs.findByPk(guildId);
			if (!raidConfig) {
				return;
			}
			const updates = {};
			if (raidConfig.alertChannelId === channelId) {
				updates.alertChannelId = null;
			}
			if (raidConfig.reportChannelId === channelId) {
				updates.reportChannelId = null;
			}
			if (Object.keys(updates).length) {
				await raidConfig.update(updates);
				clearRaidConfigCache(guildId);
				info(`Cleared deleted raid channel ${channelId} in guild ${guildId}.`);
			}
		});
	},
};
