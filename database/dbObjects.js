// Sequelize model registry and association map.
//
// Every feature imports models from this file so there is exactly one Sequelize
// instance for the running process. When database encryption is enabled, the
// Sequelize sqlite dialect is pointed at the SQLCipher adapter before models are
// registered.
const Sequelize = require(`sequelize`);
const path = require(`path`);
const { isEncryptedDatabaseRuntimeEnabled } = require(`./dbEncryption.js`);
const { installSqliteConnectionCleanup } = require(`./sqliteConnectionCleanup.js`);

const sqlcipherSqlite3 = require(`./sqlcipherSqlite3.js`);
const dbPath = path.join(__dirname, `database.sqlite`);
const encryptedRuntimeEnabled = isEncryptedDatabaseRuntimeEnabled(process.env.HACHI_DB_ENCRYPTION);
const sequelizeOptions = {
	host: `localhost`,
	dialect: `sqlite`,
	// Always route Sequelize through Hachi's better-sqlite3-multiple-ciphers
	// adapter so both encrypted and plaintext runtimes work without sqlite3.
	dialectModule: encryptedRuntimeEnabled ?
		sqlcipherSqlite3 :
		sqlcipherSqlite3.createBetterSqliteSequelizeModule({ encrypted: false }),
	logging: false,
	storage: dbPath,
	// The SQLCipher adapter reports a busy writer as "database is locked" without
	// Sequelize's usual SQLITE_BUSY prefix. Retry only that failed SQL statement;
	// rerunning a whole birthday job could resend a Discord message.
	retry: {
		max: 3,
		match: [/SQLITE_BUSY|database is locked/iu],
	},
};

const sequelize = new Sequelize(`database`, ``, ``, sequelizeOptions);
installSqliteConnectionCleanup(sequelize);

// Models
// Every model is registered against the shared Sequelize instance before any
// associations are declared. This keeps sequelize.sync and schema reconciliation
// aware of the full table set on startup.
const Servers = require(`./models/servers.js`)(sequelize, Sequelize.DataTypes);
const AnnouncementDeliveryProgress = require(`./models/announcementDeliveryProgress.js`)(sequelize, Sequelize.DataTypes);
const AuthRequestAttempts = require(`./models/authRequestAttempts.js`)(sequelize, Sequelize.DataTypes);
const StreamPollHealth = require(`./models/streamPollHealth.js`)(sequelize, Sequelize.DataTypes);
const Channels = require(`./models/channels.js`)(sequelize, Sequelize.DataTypes);
const StreamChannelIdentities = require(`./models/streamChannelIdentities.js`)(sequelize, Sequelize.DataTypes);
const PendingStreamVods = require(`./models/pendingStreamVods.js`)(sequelize, Sequelize.DataTypes);
const KickLiveSessions = require(`./models/kickLiveSessions.js`)(sequelize, Sequelize.DataTypes);

const ReactionRoleMessages = require(`./models/reactionRoleMessages.js`)(
	sequelize,
	Sequelize.DataTypes,
);

const ReactionRoleItems = require(`./models/reactionRoleItems.js`)(
	sequelize,
	Sequelize.DataTypes,
);
const RulesVerificationMessages = require(`./models/rulesVerificationMessages.js`)(
	sequelize,
	Sequelize.DataTypes,
);
const BirthdayUsers = require(`./models/birthdayUsers.js`)(
	sequelize,
	Sequelize.DataTypes,
);
const BirthdayConfigs = require(`./models/birthdayConfigs.js`)(
	sequelize,
	Sequelize.DataTypes,
);
const BirthdayBoardRetiredMessages = require(`./models/birthdayBoardRetiredMessages.js`)(
	sequelize,
	Sequelize.DataTypes,
);
const BirthdayCards = require(`./models/birthdayCards.js`)(
	sequelize,
	Sequelize.DataTypes,
);
const CommandMonitorWhitelists = require(`./models/commandMonitorWhitelists.js`)(
	sequelize,
	Sequelize.DataTypes,
);
const LinkConfigs = require(`./models/linkConfigs.js`)(sequelize, Sequelize.DataTypes);
const LinkFixRules = require(`./models/linkFixRules.js`)(sequelize, Sequelize.DataTypes);
const LinkFixWhitelists = require(`./models/linkFixWhitelists.js`)(sequelize, Sequelize.DataTypes);
const LinkBlockRules = require(`./models/linkBlockRules.js`)(sequelize, Sequelize.DataTypes);
const TwitchRoleConfigs = require(`./models/twitchRoleConfigs.js`)(
	sequelize,
	Sequelize.DataTypes,
);
const TwitchRoleLinks = require(`./models/twitchRoleLinks.js`)(
	sequelize,
	Sequelize.DataTypes,
);
const TwitchRoleEventMessages = require(`./models/twitchRoleEventMessages.js`)(
	sequelize,
	Sequelize.DataTypes,
);
const TwitchVerificationPanels = require(`./models/twitchVerificationPanels.js`)(
	sequelize,
	Sequelize.DataTypes,
);
const RaidConfigs = require(`./models/raidConfigs.js`)(
	sequelize,
	Sequelize.DataTypes,
);
const RaidIncidents = require(`./models/raidIncidents.js`)(
	sequelize,
	Sequelize.DataTypes,
);
const RaidIncidentUsers = require(`./models/raidIncidentUsers.js`)(
	sequelize,
	Sequelize.DataTypes,
);
const RaidIncidentMessages = require(`./models/raidIncidentMessages.js`)(
	sequelize,
	Sequelize.DataTypes,
);
const RaidIncidentFiles = require(`./models/raidIncidentFiles.js`)(
	sequelize,
	Sequelize.DataTypes,
);
const ModmailConfigs = require(`./models/modmailConfigs.js`)(sequelize, Sequelize.DataTypes);
const ModmailTickets = require(`./models/modmailTickets.js`)(sequelize, Sequelize.DataTypes);

// A checkpoint belongs to its guild and survives process restarts while a
// multi-message patch-note release is still being delivered.
Servers.hasOne(AnnouncementDeliveryProgress, {
	foreignKey: `guildId`, sourceKey: `guildId`, onDelete: `CASCADE`, onUpdate: `CASCADE`,
});
AnnouncementDeliveryProgress.belongsTo(Servers, {
	foreignKey: `guildId`, targetKey: `guildId`, onDelete: `CASCADE`, onUpdate: `CASCADE`,
});

// Live Notification Associations
// Channel rows are tied to a server record, but server deletion is restricted so
// notification settings cannot disappear through an accidental cascading delete.
Channels.belongsTo(Servers, {
	foreignKey: `guildId`,
	targetKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

Servers.hasMany(Channels, {
	foreignKey: `guildId`,
	sourceKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

// Identity records belong to a configured stream row and disappear with it.
Channels.hasMany(StreamChannelIdentities, {
	foreignKey: `channelId`,
	sourceKey: `id`,
	onDelete: `CASCADE`,
	onUpdate: `CASCADE`,
});

StreamChannelIdentities.belongsTo(Channels, {
	foreignKey: `channelId`,
	targetKey: `id`,
	onDelete: `CASCADE`,
	onUpdate: `CASCADE`,
});

// Pending replay lookups outlive each stream, but not its notification config.
Channels.hasMany(PendingStreamVods, {
	foreignKey: `channelId`,
	sourceKey: `id`,
	onDelete: `CASCADE`,
	onUpdate: `CASCADE`,
});

PendingStreamVods.belongsTo(Channels, {
	foreignKey: `channelId`,
	targetKey: `id`,
	onDelete: `CASCADE`,
	onUpdate: `CASCADE`,
});

// A configured channel owns one active Kick session; older ones move into the
// per-message replay queue before this exact start time is replaced.
Channels.hasOne(KickLiveSessions, {
	foreignKey: `channelId`,
	sourceKey: `id`,
	onDelete: `CASCADE`,
	onUpdate: `CASCADE`,
});

KickLiveSessions.belongsTo(Channels, {
	foreignKey: `channelId`,
	targetKey: `id`,
	onDelete: `CASCADE`,
	onUpdate: `CASCADE`,
});

// Reaction Role Associations
// Reaction-role panels own their role items. Deleting a panel cascades to its
// items, while server deletion remains restricted like the notification tables.
Servers.hasMany(ReactionRoleMessages, {
	foreignKey: `guildId`,
	sourceKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

ReactionRoleMessages.belongsTo(Servers, {
	foreignKey: `guildId`,
	targetKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

ReactionRoleMessages.hasMany(ReactionRoleItems, {
	foreignKey: `reactionRoleMessageId`,
	sourceKey: `id`,
	onDelete: `CASCADE`,
	onUpdate: `CASCADE`,
});

ReactionRoleItems.belongsTo(ReactionRoleMessages, {
	foreignKey: `reactionRoleMessageId`,
	targetKey: `id`,
	onDelete: `CASCADE`,
	onUpdate: `CASCADE`,
});

// Rules Verification Associations
// Rules verification rows are lightweight reaction gates for a guild's rules
// message. They are deleted when no longer valid rather than soft-disabled.
Servers.hasMany(RulesVerificationMessages, {
	foreignKey: `guildId`,
	sourceKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

RulesVerificationMessages.belongsTo(Servers, {
	foreignKey: `guildId`,
	targetKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

// Birthday Associations
// Birthday user rows and posting config are guild-scoped. They intentionally
// share the same restricted server relationship used by the other guild data.
Servers.hasMany(BirthdayUsers, {
	foreignKey: `guildId`,
	sourceKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

BirthdayUsers.belongsTo(Servers, {
	foreignKey: `guildId`,
	targetKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

Servers.hasOne(BirthdayConfigs, {
	foreignKey: `guildId`,
	sourceKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

BirthdayConfigs.belongsTo(Servers, {
	foreignKey: `guildId`,
	targetKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

Servers.hasMany(BirthdayBoardRetiredMessages, {
	foreignKey: `guildId`, sourceKey: `guildId`, onDelete: `RESTRICT`, onUpdate: `CASCADE`,
});
BirthdayBoardRetiredMessages.belongsTo(Servers, {
	foreignKey: `guildId`, targetKey: `guildId`, onDelete: `RESTRICT`, onUpdate: `CASCADE`,
});

Servers.hasMany(BirthdayCards, {
	foreignKey: `guildId`,
	sourceKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

BirthdayCards.belongsTo(Servers, {
	foreignKey: `guildId`,
	targetKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

// Command Monitoring Associations
// Whitelist rows are guild-scoped and suppress only command-monitoring reports.
Servers.hasMany(CommandMonitorWhitelists, {
	foreignKey: `guildId`,
	sourceKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

CommandMonitorWhitelists.belongsTo(Servers, {
	foreignKey: `guildId`,
	targetKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

Servers.hasOne(LinkConfigs, {
	foreignKey: `guildId`, sourceKey: `guildId`, onDelete: `RESTRICT`, onUpdate: `CASCADE`,
});
LinkConfigs.belongsTo(Servers, {
	foreignKey: `guildId`, targetKey: `guildId`, onDelete: `RESTRICT`, onUpdate: `CASCADE`,
});

for (const LinkModel of [LinkFixRules, LinkFixWhitelists, LinkBlockRules]) {
	Servers.hasMany(LinkModel, {
		foreignKey: `guildId`, sourceKey: `guildId`, onDelete: `RESTRICT`, onUpdate: `CASCADE`,
	});
	LinkModel.belongsTo(Servers, {
		foreignKey: `guildId`, targetKey: `guildId`, onDelete: `RESTRICT`, onUpdate: `CASCADE`,
	});
}

// Twitch Role Sync Associations
// Broadcaster auth and per-member Twitch links are guild-scoped. Server deletion
// remains restricted so role-sync credentials cannot disappear silently.
Servers.hasOne(TwitchRoleConfigs, {
	foreignKey: `guildId`,
	sourceKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

TwitchRoleConfigs.belongsTo(Servers, {
	foreignKey: `guildId`,
	targetKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

Servers.hasMany(TwitchRoleLinks, {
	foreignKey: `guildId`,
	sourceKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

TwitchRoleLinks.belongsTo(Servers, {
	foreignKey: `guildId`,
	targetKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

Servers.hasOne(TwitchVerificationPanels, {
	foreignKey: `guildId`, sourceKey: `guildId`, onDelete: `RESTRICT`, onUpdate: `CASCADE`,
});
TwitchVerificationPanels.belongsTo(Servers, {
	foreignKey: `guildId`, targetKey: `guildId`, onDelete: `RESTRICT`, onUpdate: `CASCADE`,
});

// Raid Protection Associations
// Configuration is guild-scoped, while incidents own their captured users,
// messages, and archived attachment records.
Servers.hasOne(RaidConfigs, {
	foreignKey: `guildId`,
	sourceKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

RaidConfigs.belongsTo(Servers, {
	foreignKey: `guildId`,
	targetKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

Servers.hasMany(RaidIncidents, {
	foreignKey: `guildId`,
	sourceKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

RaidIncidents.belongsTo(Servers, {
	foreignKey: `guildId`,
	targetKey: `guildId`,
	onDelete: `RESTRICT`,
	onUpdate: `CASCADE`,
});

RaidIncidents.hasMany(RaidIncidentUsers, {
	foreignKey: `incidentId`,
	sourceKey: `id`,
	onDelete: `CASCADE`,
	onUpdate: `CASCADE`,
});

RaidIncidentUsers.belongsTo(RaidIncidents, {
	foreignKey: `incidentId`,
	targetKey: `id`,
	onDelete: `CASCADE`,
	onUpdate: `CASCADE`,
});

RaidIncidents.hasMany(RaidIncidentMessages, {
	foreignKey: `incidentId`,
	sourceKey: `id`,
	onDelete: `CASCADE`,
	onUpdate: `CASCADE`,
});

RaidIncidentMessages.belongsTo(RaidIncidents, {
	foreignKey: `incidentId`,
	targetKey: `id`,
	onDelete: `CASCADE`,
	onUpdate: `CASCADE`,
});

RaidIncidents.hasMany(RaidIncidentFiles, {
	foreignKey: `incidentId`,
	sourceKey: `id`,
	onDelete: `CASCADE`,
	onUpdate: `CASCADE`,
});

RaidIncidentFiles.belongsTo(RaidIncidents, {
	foreignKey: `incidentId`,
	targetKey: `id`,
	onDelete: `CASCADE`,
	onUpdate: `CASCADE`,
});

// Modmail configuration is guild-scoped and owns an independently retained
// ticket ledger. Ticket rows remain queryable after their channels are removed.
Servers.hasOne(ModmailConfigs, { foreignKey: `guildId`, sourceKey: `guildId`, onDelete: `RESTRICT`, onUpdate: `CASCADE` });
ModmailConfigs.belongsTo(Servers, { foreignKey: `guildId`, targetKey: `guildId`, onDelete: `RESTRICT`, onUpdate: `CASCADE` });
Servers.hasMany(ModmailTickets, { foreignKey: `guildId`, sourceKey: `guildId`, onDelete: `RESTRICT`, onUpdate: `CASCADE` });
ModmailTickets.belongsTo(Servers, { foreignKey: `guildId`, targetKey: `guildId`, onDelete: `RESTRICT`, onUpdate: `CASCADE` });

module.exports = {
	AuthRequestAttempts,
	StreamPollHealth,
	sequelize,
	Servers,
	AnnouncementDeliveryProgress,
	Channels,
	StreamChannelIdentities,
	PendingStreamVods,
	KickLiveSessions,
	ReactionRoleMessages,
	ReactionRoleItems,
	RulesVerificationMessages,
	BirthdayUsers,
	BirthdayConfigs,
	BirthdayBoardRetiredMessages,
	BirthdayCards,
	CommandMonitorWhitelists,
	LinkConfigs,
	LinkFixRules,
	LinkFixWhitelists,
	LinkBlockRules,
	TwitchRoleConfigs,
	TwitchRoleLinks,
	TwitchRoleEventMessages,
	TwitchVerificationPanels,
	RaidConfigs,
	RaidIncidents,
	RaidIncidentUsers,
	RaidIncidentMessages,
	RaidIncidentFiles,
	ModmailConfigs,
	ModmailTickets,
};
