// Message delete event.
//
// Reaction-role and rules-verification records point at Discord messages. When
// those messages disappear, the database must stop treating them as live panels.
const { Events } = require(`discord.js`);
const {
	ReactionRoleMessages,
	RulesVerificationMessages,
	TwitchVerificationPanels,
} = require(`../database/dbObjects.js`);
const { deletePanelRecords } = require(`../utils/reactionRoles.js`);
const { error, info, warn } = require(`../utils/writeLog.js`);
const { restoreDeletedPanel } = require(`../utils/modmail.js`);
const { isIntentionalPanelDeletion, repairVerificationPanel } = require(`../utils/twitchVerificationPanels.js`);

async function runCleanup(label, operation) {
	try {
		await operation();
	} catch (err) {
		error(`Failed message deletion cleanup (${label}):`, err);
	}
}

module.exports = {
	name: Events.MessageDelete,

	async execute(message) {
		if (!message?.guildId || !message?.id) {
			return;
		}

		await runCleanup(`modmail-panel`, async () => {
			if (await restoreDeletedPanel(message)) {
				info(`Restored deleted Modmail panel ${message.id} in guild ${message.guildId}.`);
			}
		});

		await runCleanup(`twitch-verification-panel`, async () => {
			const twitchPanel = await TwitchVerificationPanels.findByPk(message.guildId);
			if (twitchPanel?.messageId === message.id && !isIntentionalPanelDeletion(message.guildId, message.id)) {
				await twitchPanel.update({ messageId: null });
				const result = await repairVerificationPanel(message.client, twitchPanel, { force: true });
				if (result?.ok) {
					info(`Repaired deleted Twitch verification panel ${message.id} in guild ${message.guildId}.`);
				} else {
					warn(`Could not repair deleted Twitch verification panel ${message.id} in guild ${message.guildId}: ${result?.reason || `unknown error`}.`);
				}
			}
		});

		await runCleanup(`reaction-roles`, async () => {
			const panel = await ReactionRoleMessages.findOne({
				where: {
					guildId: message.guildId,
					messageId: message.id,
					status: `active`,
				},
			});

			if (panel) {
				await deletePanelRecords([panel.id]);
				info(`Deleted reaction-role panel data for deleted message ${message.id} in guild ${message.guildId}.`);
			}
		});

		await runCleanup(`rules-verification`, async () => {
			const existing = await RulesVerificationMessages.findOne({
				attributes: [`guildId`],
				raw: true,
				where: {
					guildId: message.guildId,
					messageId: message.id,
				},
			});
			if (!existing) {
				return;
			}

			const removedRulesVerifications = await RulesVerificationMessages.destroy({
				where: {
					guildId: message.guildId,
					messageId: message.id,
				},
			});

			if (removedRulesVerifications) {
				info(`Deleted ${removedRulesVerifications} rules verification record(s) for deleted message ${message.id} in guild ${message.guildId}.`);
			}
		});
	},
};
