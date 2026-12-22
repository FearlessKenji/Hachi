// Per-guild link-fixing whitelist entries (URL/path, channel, user, or role).
// Matching entries skip automatic social-link rewriting and Instagram reposting.
module.exports = (sequelize, DataTypes) => sequelize.define(`linkFixWhitelists`, {
	id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
	guildId: { type: DataTypes.STRING, allowNull: false },
	type: { type: DataTypes.STRING, allowNull: false },
	target: { type: DataTypes.STRING, allowNull: false },
	createdBy: { type: DataTypes.STRING, allowNull: true },
	createdAt: { type: DataTypes.DATE, allowNull: false },
}, {
	timestamps: false,
	indexes: [
		{ unique: true, fields: [`guildId`, `type`, `target`], name: `linkFixWhitelistsGuildTypeTarget` },
		{ fields: [`guildId`, `type`], name: `linkFixWhitelistsGuildType` },
	],
});
