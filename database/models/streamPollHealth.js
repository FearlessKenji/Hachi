// Durable provider-poll health. Two rows identify the last Twitch and Kick poll,
// including the stage that was active if the process stopped responding.
module.exports = (sequelize, DataTypes) => {
	return sequelize.define(`streamPollHealth`, {
		provider: {
			type: DataTypes.STRING,
			primaryKey: true,
		},
		lastStartedAt: {
			type: DataTypes.DATE,
			allowNull: true,
		},
		lastCompletedAt: {
			type: DataTypes.DATE,
			allowNull: true,
		},
		lastDurationMs: {
			type: DataTypes.INTEGER,
			allowNull: true,
		},
		lastStatus: {
			type: DataTypes.STRING,
			allowNull: false,
			defaultValue: `idle`,
		},
		lastStage: {
			type: DataTypes.STRING,
			allowNull: true,
		},
		lastDetail: {
			type: DataTypes.TEXT,
			allowNull: true,
		},
		lastError: {
			type: DataTypes.TEXT,
			allowNull: true,
		},
		configuredCount: {
			type: DataTypes.INTEGER,
			allowNull: false,
			defaultValue: 0,
		},
		liveCount: {
			type: DataTypes.INTEGER,
			allowNull: false,
			defaultValue: 0,
		},
		notificationCount: {
			type: DataTypes.INTEGER,
			allowNull: false,
			defaultValue: 0,
		},
		errorCount: {
			type: DataTypes.INTEGER,
			allowNull: false,
			defaultValue: 0,
		},
	}, {
		tableName: `streamPollHealth`,
		timestamps: false,
	});
};
