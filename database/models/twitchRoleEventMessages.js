// Deduplication ledger for processed Twitch EventSub VIP notifications.
//
// Stores recently received EventSub message IDs so duplicate deliveries do not
// re-apply the same role change. Old entries are pruned periodically.
module.exports = (sequelize, DataTypes) => {
	return sequelize.define(`twitchRoleEventMessages`, {
		messageId: {
			type: DataTypes.STRING,
			primaryKey: true,
		},
		subscriptionType: {
			type: DataTypes.STRING,
			allowNull: false,
		},
		broadcasterTwitchUserId: {
			type: DataTypes.STRING,
			allowNull: false,
		},
		twitchUserId: {
			type: DataTypes.STRING,
			allowNull: false,
		},
		receivedAt: {
			type: DataTypes.DATE,
			allowNull: false,
		},
	}, {
		timestamps: false,
		indexes: [
			{
				fields: [`receivedAt`],
				name: `twitchRoleEventMessagesReceivedAt`,
			},
		],
	});
};
