// Database schema audit and migration helpers.
//
// HachiGen uses this file to inspect existing SQLite/SQLCipher databases, compare
// tables/columns/indexes against expected schema, and apply safe compatibility
// migrations with backups.
const fs = require(`node:fs`);
const path = require(`node:path`);
const {
	closeDatabase,
	all,
	exec,
	get,
	openToolDatabase,
} = require(`./dbToolConnection.js`);
const { error: logError, info: logInfo, warn: logWarn } = require(`../utils/writeLog.js`);

// dbAudit.js is the single database schema audit/migration entry point.
// It can be run by a person from the console and by HachiGen through --json.
// Default mode audits only; --migrate repairs safe drift; --force may drop
// extra columns while preserving as much row data as SQLite constraints allow.

const DB_PATH = path.join(__dirname, `database.sqlite`);
const MAX_MIGRATION_BACKUPS = 5;

const EXPECTED_SCHEMA = [
	{
		name: `servers`,
		columns: [
			column(`guildId`, `VARCHAR(255)`, { primaryKey: true }),
			column(`leftAt`, `DATETIME`, { nullable: true }),
			column(`selfTwitchChannelId`, `VARCHAR(255)`, { nullable: true }),
			column(`selfKickChannelId`, `VARCHAR(255)`, { nullable: true }),
			column(`affiliateChannelId`, `VARCHAR(255)`, { nullable: true }),
			column(`selfTwitchRoleId`, `VARCHAR(255)`, { nullable: true }),
			column(`selfKickRoleId`, `VARCHAR(255)`, { nullable: true }),
			column(`affiliateRoleId`, `VARCHAR(255)`, { nullable: true }),
			column(`commandMonitoringEnabled`, `TINYINT(1)`, { defaultValue: `0` }),
			column(`commandMonitoringChannelId`, `VARCHAR(255)`, { nullable: true }),
			column(`socialLinkFixingEnabled`, `TINYINT(1)`, { defaultValue: `0` }),
			column(`hachiAnnouncementChannelId`, `VARCHAR(255)`, { nullable: true }),
			column(`hachiAnnouncementLastId`, `VARCHAR(255)`, { nullable: true }),
			column(`hachiAnnouncementWarningKey`, `VARCHAR(255)`, { nullable: true }),
			column(`hachiAnnouncementWarningCount`, `INTEGER`, { defaultValue: `0` }),
			column(`hachiAnnouncementWarningWindowStartedAt`, `DATETIME`, { nullable: true }),
			column(`hachiAnnouncementWarningLastSentAt`, `DATETIME`, { nullable: true }),
		],
		indexes: [],
	},
	{
		name: `announcementDeliveryProgress`,
		columns: [
			column(`guildId`, `VARCHAR(255)`, { primaryKey: true, references: `servers (guildId) ON DELETE CASCADE ON UPDATE CASCADE` }),
			column(`progressJson`, `TEXT`),
		],
		indexes: [],
	},
	{
		name: `authRequestAttempts`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`provider`, `VARCHAR(255)`),
			column(`attemptedAt`, `DATETIME`),
		],
		indexes: [index(`authRequestAttemptsProviderTime`, [`provider`, `attemptedAt`])],
	},
	{
		name: `streamPollHealth`,
		columns: [
			column(`provider`, `VARCHAR(255)`, { primaryKey: true }),
			column(`lastStartedAt`, `DATETIME`, { nullable: true }),
			column(`lastCompletedAt`, `DATETIME`, { nullable: true }),
			column(`lastDurationMs`, `INTEGER`, { nullable: true }),
			column(`lastStatus`, `VARCHAR(255)`, { defaultValue: `'idle'` }),
			column(`lastStage`, `VARCHAR(255)`, { nullable: true }),
			column(`lastDetail`, `TEXT`, { nullable: true }),
			column(`lastError`, `TEXT`, { nullable: true }),
			column(`configuredCount`, `INTEGER`, { defaultValue: `0` }),
			column(`liveCount`, `INTEGER`, { defaultValue: `0` }),
			column(`notificationCount`, `INTEGER`, { defaultValue: `0` }),
			column(`errorCount`, `INTEGER`, { defaultValue: `0` }),
		],
		indexes: [],
	},
	{
		name: `channels`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`channelName`, `VARCHAR(255)`),
			column(`twitchUsername`, `VARCHAR(255)`, { nullable: true }),
			column(`kickUsername`, `VARCHAR(255)`, { nullable: true }),
			column(`discordUrl`, `VARCHAR(255)`, { nullable: true }),
			column(`isSelf`, `TINYINT(1)`, { defaultValue: `0` }),
			column(`twitchStreamId`, `VARCHAR(255)`, { nullable: true }),
			column(`twitchMessageId`, `VARCHAR(255)`, { nullable: true }),
			column(`twitchNotif`, `TINYINT(1)`),
			column(`kickMessageId`, `VARCHAR(255)`, { nullable: true }),
			column(`kickIsLive`, `TINYINT(1)`, { defaultValue: `0` }),
			column(`kickNotif`, `TINYINT(1)`),
			column(`guildId`, `VARCHAR(255)`, { references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
		],
		indexes: [
			index(`compositeIndex`, [`channelName`, `guildId`], { unique: true }),
			index(`channelsGuildId`, [`guildId`]),
			index(`channelsTwitchMessageId`, [`twitchMessageId`], { unique: true }),
			index(`channelsKickMessageId`, [`kickMessageId`], { unique: true }),
		],
	},
	{
		name: `streamChannelIdentities`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`channelId`, `INTEGER`, { references: `channels (id) ON DELETE CASCADE ON UPDATE CASCADE` }),
			column(`provider`, `VARCHAR(255)`),
			column(`providerUserId`, `VARCHAR(255)`),
			column(`currentName`, `VARCHAR(255)`),
		],
		indexes: [
			index(`streamChannelIdentitiesChannelProvider`, [`channelId`, `provider`], { unique: true }),
		],
	},
	{
		name: `pendingStreamVods`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`channelId`, `INTEGER`, { references: `channels (id) ON DELETE CASCADE ON UPDATE CASCADE` }),
			column(`provider`, `VARCHAR(255)`),
			column(`discordChannelId`, `VARCHAR(255)`),
			column(`messageId`, `VARCHAR(255)`),
			column(`streamId`, `VARCHAR(255)`, { nullable: true }),
			column(`providerUserId`, `VARCHAR(255)`, { nullable: true }),
			column(`providerName`, `VARCHAR(255)`, { nullable: true }),
			column(`startLabel`, `VARCHAR(255)`, { nullable: true }),
			column(`providerStartTime`, `DATETIME`, { nullable: true }),
			column(`endedAt`, `DATETIME`),
		],
		indexes: [
			index(`pendingStreamVodsMessageId`, [`messageId`], { unique: true }),
			index(`pendingStreamVodsProviderChannel`, [`provider`, `channelId`]),
			index(`pendingStreamVodsChannelId`, [`channelId`]),
		],
	},
	{
		name: `kickLiveSessions`,
		columns: [
			column(`channelId`, `INTEGER`, { primaryKey: true, references: `channels (id) ON DELETE CASCADE ON UPDATE CASCADE` }),
			column(`messageId`, `VARCHAR(255)`),
			column(`startTime`, `DATETIME`),
		],
		indexes: [],
	},
	{
		name: `reactionRoleMessages`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`guildId`, `VARCHAR(255)`, { references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`channelId`, `VARCHAR(255)`),
			column(`messageId`, `VARCHAR(255)`),
			column(`title`, `VARCHAR(255)`),
			column(`description`, `TEXT`),
			column(`status`, `TEXT`, { defaultValue: `'active'`, expression: `CASE WHEN "status" IN ('active', 'disabled') THEN "status" ELSE 'disabled' END` }),
			column(`groupKey`, `VARCHAR(255)`, { nullable: true }),
			column(`panelIndex`, `INTEGER`, { defaultValue: `0` }),
			column(`imageUrl`, `TEXT`, { nullable: true }),
			column(`thumbnailUrl`, `TEXT`, { nullable: true }),
		],
		indexes: [
			index(`reactionRoleMessagesGuildId`, [`guildId`]),
			index(`reactionRoleMessagesMessageId`, [`messageId`], { unique: true }),
		],
	},
	{
		name: `reactionRoleItems`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`guildId`, `VARCHAR(255)`),
			column(`reactionRoleMessageId`, `INTEGER`, { references: `reactionRoleMessages (id) ON DELETE CASCADE ON UPDATE CASCADE` }),
			column(`messageId`, `VARCHAR(255)`, { nullable: true }),
			column(`roleId`, `VARCHAR(255)`),
			column(`label`, `VARCHAR(255)`),
			column(`emoji`, `VARCHAR(255)`, { nullable: true }),
			column(`sortOrder`, `INTEGER`, { defaultValue: `0` }),
			column(`category`, `VARCHAR(255)`, { nullable: true }),
		],
		indexes: [
			index(`reactionRoleItemsGuildId`, [`guildId`]),
			index(`reactionRoleItemsPanelId`, [`reactionRoleMessageId`]),
			index(`reactionRoleItemsMessageEmoji`, [`messageId`, `emoji`]),
			index(`reactionRoleItemsPanelEmoji`, [`reactionRoleMessageId`, `emoji`], { unique: true }),
		],
	},
	{
		name: `rulesVerificationMessages`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`guildId`, `VARCHAR(255)`, { references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`channelId`, `VARCHAR(255)`),
			column(`messageId`, `VARCHAR(255)`),
			column(`roleId`, `VARCHAR(255)`),
			column(`emoji`, `VARCHAR(255)`),
		],
		indexes: [
			index(`rulesVerificationMessagesGuildId`, [`guildId`]),
			index(`rulesVerificationMessagesChannelId`, [`channelId`]),
			index(`rulesVerificationMessagesMessageId`, [`messageId`], { unique: true }),
		],
	},
	{
		name: `birthdayUsers`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`guildId`, `VARCHAR(255)`, { references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`userId`, `VARCHAR(255)`),
			column(`month`, `INTEGER`),
			column(`day`, `INTEGER`),
			column(`lastUpcomingReminderDate`, `VARCHAR(255)`, { nullable: true }),
			column(`lastBirthdayAnnouncementDate`, `VARCHAR(255)`, { nullable: true }),
			column(`leftAt`, `DATETIME`, { nullable: true }),
		],
		indexes: [
			index(`birthdayUsersGuildUser`, [`guildId`, `userId`], { unique: true }),
			index(`birthdayUsersGuildDate`, [`guildId`, `month`, `day`]),
			index(`birthdayUsersLeftAt`, [`leftAt`]),
			index(`birthdayUsersUserId`, [`userId`]),
		],
	},
	{
		name: `birthdayConfigs`,
		columns: [
			column(`guildId`, `VARCHAR(255)`, { primaryKey: true, references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`channelId`, `VARCHAR(255)`),
			column(`boardChannelId`, `VARCHAR(255)`, { nullable: true }),
			column(`weekChannelId`, `VARCHAR(255)`, { nullable: true }),
			column(`dayChannelId`, `VARCHAR(255)`, { nullable: true }),
			column(`weekRoleId`, `VARCHAR(255)`, { nullable: true }),
			column(`dayRoleId`, `VARCHAR(255)`, { nullable: true }),
			column(`boardOnlyWhenUpcoming`, `TINYINT(1)`, { defaultValue: `0` }),
			column(`hour`, `INTEGER`),
			column(`timezone`, `VARCHAR(255)`),
			column(`lastWeekPostDate`, `VARCHAR(255)`, { nullable: true }),
			column(`lastDayPostDate`, `VARCHAR(255)`, { nullable: true }),
			column(`lastBoardPostDate`, `VARCHAR(255)`, { nullable: true }),
			column(`boardMessageId`, `VARCHAR(255)`, { nullable: true }),
			column(`boardRevision`, `INTEGER`, { defaultValue: `0` }),
			column(`boardPublishedRevision`, `INTEGER`, { defaultValue: `0` }),
		],
		indexes: [],
	},
	{
		name: `birthdayBoardRetiredMessages`,
		columns: [
			column(`messageId`, `VARCHAR(255)`, { primaryKey: true }),
			column(`guildId`, `VARCHAR(255)`, { references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`channelId`, `VARCHAR(255)`),
		],
		indexes: [index(`birthdayBoardRetiredMessagesGuildId`, [`guildId`])],
	},
	{
		name: `birthdayCards`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`guildId`, `VARCHAR(255)`, { nullable: true, references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`userId`, `VARCHAR(255)`),
			column(`year`, `INTEGER`),
			column(`url`, `TEXT`),
			column(`deliveryUrl`, `TEXT`, { nullable: true }),
			column(`createdBy`, `VARCHAR(255)`, { nullable: true }),
			column(`createdAt`, `DATETIME`),
			column(`updatedAt`, `DATETIME`, { nullable: true }),
			column(`deliveryGuildId`, `VARCHAR(255)`, { nullable: true }),
			column(`notificationDeliveredAt`, `DATETIME`, { nullable: true }),
		],
		indexes: [
			index(`birthdayCardsUserYear`, [`userId`, `year`], { unique: true }),
			index(`birthdayCardsDeliveryGuildYear`, [`deliveryGuildId`, `year`]),
			index(`birthdayCardsGuildId`, [`guildId`]),
		],
	},
	{
		name: `commandMonitorWhitelists`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`guildId`, `VARCHAR(255)`, { references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`type`, `VARCHAR(255)`),
			column(`targetId`, `VARCHAR(255)`),
			column(`label`, `VARCHAR(255)`, { nullable: true }),
			column(`createdBy`, `VARCHAR(255)`, { nullable: true }),
			column(`createdAt`, `DATETIME`),
		],
		indexes: [
			index(`commandMonitorWhitelistsGuildTypeTarget`, [`guildId`, `type`, `targetId`], { unique: true }),
			index(`commandMonitorWhitelistsGuildType`, [`guildId`, `type`]),
		],
	},
	{
		name: `linkConfigs`,
		columns: [
			column(`guildId`, `VARCHAR(255)`, { primaryKey: true, references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`fixingEnabled`, `TINYINT(1)`, { defaultValue: `0` }),
			column(`blockingEnabled`, `TINYINT(1)`, { defaultValue: `0` }),
			column(`autoModRuleId`, `VARCHAR(255)`, { nullable: true }),
		],
		indexes: [],
	},
	{
		name: `linkFixRules`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`guildId`, `VARCHAR(255)`, { references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`sourceDomain`, `VARCHAR(255)`),
			column(`targetDomain`, `VARCHAR(255)`),
			column(`createdBy`, `VARCHAR(255)`, { nullable: true }),
			column(`createdAt`, `DATETIME`),
		],
		indexes: [index(`linkFixRulesGuildSource`, [`guildId`, `sourceDomain`], { unique: true })],
	},
	{
		name: `linkFixWhitelists`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`guildId`, `VARCHAR(255)`, { references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`type`, `VARCHAR(255)`),
			column(`target`, `VARCHAR(255)`),
			column(`createdBy`, `VARCHAR(255)`, { nullable: true }),
			column(`createdAt`, `DATETIME`),
		],
		indexes: [
			index(`linkFixWhitelistsGuildTypeTarget`, [`guildId`, `type`, `target`], { unique: true }),
			index(`linkFixWhitelistsGuildType`, [`guildId`, `type`]),
		],
	},
	{
		name: `linkBlockRules`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`guildId`, `VARCHAR(255)`, { references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`domain`, `VARCHAR(255)`),
			column(`isGenerated`, `TINYINT(1)`, { defaultValue: `0` }),
			column(`createdBy`, `VARCHAR(255)`, { nullable: true }),
			column(`createdAt`, `DATETIME`),
		],
		indexes: [index(`linkBlockRulesGuildDomain`, [`guildId`, `domain`], { unique: true })],
	},
	{
		name: `twitchRoleConfigs`,
		columns: [
			column(`guildId`, `VARCHAR(255)`, { primaryKey: true, references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`broadcasterTwitchUserId`, `VARCHAR(255)`, { nullable: true }),
			column(`broadcasterLogin`, `VARCHAR(255)`, { nullable: true }),
			column(`broadcasterDisplayName`, `VARCHAR(255)`, { nullable: true }),
			column(`accessToken`, `TEXT`, { nullable: true }),
			column(`refreshToken`, `TEXT`, { nullable: true }),
			column(`tokenExpiresAt`, `DATETIME`, { nullable: true }),
			column(`scopes`, `TEXT`, { nullable: true }),
			column(`vipRoleId`, `VARCHAR(255)`, { nullable: true }),
			column(`moderatorRoleId`, `VARCHAR(255)`, { nullable: true }),
			column(`connectedBy`, `VARCHAR(255)`, { nullable: true }),
			column(`connectedAt`, `DATETIME`, { nullable: true }),
			column(`lastSyncAt`, `DATETIME`, { nullable: true }),
		],
		indexes: [index(`twitchRoleConfigsBroadcaster`, [`broadcasterTwitchUserId`])],
	},
	{
		name: `twitchRoleLinks`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`guildId`, `VARCHAR(255)`, { references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`discordUserId`, `VARCHAR(255)`),
			column(`twitchUserId`, `VARCHAR(255)`),
			column(`twitchLogin`, `VARCHAR(255)`),
			column(`twitchDisplayName`, `VARCHAR(255)`, { nullable: true }),
			column(`verifiedAt`, `DATETIME`),
		],
		indexes: [
			index(`twitchRoleLinksGuildDiscord`, [`guildId`, `discordUserId`], { unique: true }),
			index(`twitchRoleLinksGuildTwitch`, [`guildId`, `twitchUserId`]),
		],
	},
	{
		name: `twitchRoleEventMessages`,
		columns: [
			column(`messageId`, `VARCHAR(255)`, { primaryKey: true }),
			column(`subscriptionType`, `VARCHAR(255)`),
			column(`broadcasterTwitchUserId`, `VARCHAR(255)`),
			column(`twitchUserId`, `VARCHAR(255)`),
			column(`receivedAt`, `DATETIME`),
		],
		indexes: [index(`twitchRoleEventMessagesReceivedAt`, [`receivedAt`])],
	},
	{
		name: `twitchVerificationPanels`,
		columns: [
			column(`guildId`, `VARCHAR(255)`, { primaryKey: true, references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`channelId`, `VARCHAR(255)`),
			column(`messageId`, `VARCHAR(255)`, { nullable: true }),
			column(`failureCode`, `VARCHAR(255)`, { nullable: true }),
			column(`lastRepairAt`, `DATETIME`, { nullable: true }),
			column(`warningCount`, `INTEGER`, { defaultValue: `0` }),
			column(`warningWindowStartedAt`, `DATETIME`, { nullable: true }),
			column(`warningLastSentAt`, `DATETIME`, { nullable: true }),
		],
		indexes: [],
	},
	{
		name: `raidConfigs`,
		columns: [
			column(`guildId`, `VARCHAR(255)`, { primaryKey: true, references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`enabled`, `TINYINT(1)`, { defaultValue: `0` }),
			column(`quarantineRoleId`, `VARCHAR(255)`, { nullable: true }),
			column(`alertChannelId`, `VARCHAR(255)`, { nullable: true }),
			column(`reportChannelId`, `VARCHAR(255)`, { nullable: true }),
			column(`moderatorRoleId`, `VARCHAR(255)`, { nullable: true }),
			column(`messageSpamCount`, `INTEGER`, { defaultValue: `5` }),
			column(`messageSpamSeconds`, `INTEGER`, { defaultValue: `5` }),
			column(`joinSpikeCount`, `INTEGER`, { defaultValue: `5` }),
			column(`joinSpikeSeconds`, `INTEGER`, { defaultValue: `5` }),
			column(`actionQuarantine`, `TINYINT(1)`, { defaultValue: `1` }),
			column(`actionTimeout`, `TINYINT(1)`, { defaultValue: `0` }),
			column(`actionDelete`, `TINYINT(1)`, { defaultValue: `1` }),
			column(`timeoutMinutes`, `INTEGER`, { defaultValue: `60` }),
			column(`breakGlassRoleId`, `VARCHAR(255)`, { nullable: true }),
			column(`breakGlassUserIds`, `TEXT`, { nullable: true }),
			column(`staffSpamAction`, `VARCHAR(255)`, { defaultValue: `'alert_only'` }),
		],
		indexes: [],
	},
	{
		name: `raidIncidents`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`guildId`, `VARCHAR(255)`, { references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`triggerType`, `VARCHAR(255)`),
			column(`status`, `VARCHAR(255)`, { defaultValue: `'open'` }),
			column(`startedAt`, `DATETIME`),
			column(`endedAt`, `DATETIME`, { nullable: true }),
			column(`summary`, `TEXT`, { nullable: true }),
		],
		indexes: [
			index(`raidIncidentsGuildStarted`, [`guildId`, `startedAt`]),
			index(`raidIncidentsGuildStatus`, [`guildId`, `status`]),
		],
	},
	{
		name: `raidIncidentUsers`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`incidentId`, `INTEGER`, { references: `raidIncidents (id) ON DELETE CASCADE ON UPDATE CASCADE` }),
			column(`guildId`, `VARCHAR(255)`),
			column(`userId`, `VARCHAR(255)`),
			column(`displayName`, `VARCHAR(255)`, { nullable: true }),
			column(`username`, `VARCHAR(255)`, { nullable: true }),
			column(`joinedAt`, `DATETIME`, { nullable: true }),
			column(`actionTaken`, `TEXT`, { nullable: true }),
			column(`actionError`, `TEXT`, { nullable: true }),
			column(`releasedAt`, `DATETIME`, { nullable: true }),
		],
		indexes: [
			index(`raidIncidentUsersIncident`, [`incidentId`]),
			index(`raidIncidentUsersGuildUser`, [`guildId`, `userId`]),
		],
	},
	{
		name: `raidIncidentMessages`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`incidentId`, `INTEGER`, { references: `raidIncidents (id) ON DELETE CASCADE ON UPDATE CASCADE` }),
			column(`guildId`, `VARCHAR(255)`),
			column(`messageId`, `VARCHAR(255)`),
			column(`channelId`, `VARCHAR(255)`),
			column(`userId`, `VARCHAR(255)`),
			column(`content`, `TEXT`, { nullable: true }),
			column(`contentHash`, `VARCHAR(255)`, { nullable: true }),
			column(`attachmentsJson`, `TEXT`, { nullable: true }),
			column(`embedsJson`, `TEXT`, { nullable: true }),
			column(`linksJson`, `TEXT`, { nullable: true }),
			column(`deletedAt`, `DATETIME`, { nullable: true }),
			column(`createdAt`, `DATETIME`),
		],
		indexes: [
			index(`raidIncidentMessagesIncident`, [`incidentId`]),
			index(`raidIncidentMessagesIncidentMessage`, [`incidentId`, `messageId`], { unique: true }),
			index(`raidIncidentMessagesGuildUser`, [`guildId`, `userId`]),
		],
	},
	{
		name: `raidIncidentFiles`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`incidentId`, `INTEGER`, { references: `raidIncidents (id) ON DELETE CASCADE ON UPDATE CASCADE` }),
			column(`guildId`, `VARCHAR(255)`),
			column(`messageId`, `VARCHAR(255)`),
			column(`attachmentId`, `VARCHAR(255)`),
			column(`filename`, `VARCHAR(255)`),
			column(`contentType`, `VARCHAR(255)`, { nullable: true }),
			column(`size`, `INTEGER`, { defaultValue: `0` }),
			column(`hash`, `VARCHAR(255)`, { nullable: true }),
			column(`localPath`, `TEXT`, { nullable: true }),
			column(`originalUrl`, `TEXT`, { nullable: true }),
			column(`seenCount`, `INTEGER`, { defaultValue: `1` }),
		],
		indexes: [
			index(`raidIncidentFilesIncident`, [`incidentId`]),
			index(`raidIncidentFilesGuildHash`, [`guildId`, `hash`]),
			index(`raidIncidentFilesMessage`, [`messageId`]),
			index(`raidIncidentFilesIncidentHash`, [`incidentId`, `hash`]),
		],
	},
	{
		name: `modmailConfigs`,
		columns: [
			column(`guildId`, `VARCHAR(255)`, { primaryKey: true, references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`entryChannelId`, `VARCHAR(255)`, { nullable: true }),
			column(`panelMessageId`, `VARCHAR(255)`, { nullable: true }),
			column(`ticketCategoryId`, `VARCHAR(255)`, { nullable: true }),
			column(`pingRoleIdsJson`, `TEXT`, { defaultValue: `'[]'` }),
			column(`allowedRoleIdsJson`, `TEXT`, { defaultValue: `'[]'` }),
			column(`maxStoredTickets`, `INTEGER`, { defaultValue: `50` }),
			column(`nextTicketNumber`, `INTEGER`, { defaultValue: `1` }),
		],
		indexes: [],
	},
	{
		name: `modmailTickets`,
		columns: [
			column(`id`, `INTEGER`, { autoIncrement: true, primaryKey: true }),
			column(`guildId`, `VARCHAR(255)`, { references: `servers (guildId) ON DELETE RESTRICT ON UPDATE CASCADE` }),
			column(`ticketNumber`, `INTEGER`),
			column(`channelId`, `VARCHAR(255)`, { nullable: true }),
			column(`openerId`, `VARCHAR(255)`),
			column(`status`, `VARCHAR(255)`, { defaultValue: `'open'` }),
			column(`openedAt`, `DATETIME`),
			column(`closedAt`, `DATETIME`, { nullable: true }),
			column(`closedBy`, `VARCHAR(255)`, { nullable: true }),
			column(`deleteAt`, `DATETIME`, { nullable: true }),
			column(`storedAt`, `DATETIME`, { nullable: true }),
			column(`storedBy`, `VARCHAR(255)`, { nullable: true }),
			column(`transcript`, `TEXT`, { nullable: true }),
		],
		indexes: [
			index(`modmailTicketsGuildNumber`, [`guildId`, `ticketNumber`], { unique: true }),
			index(`modmailTicketsGuildOpenerStatus`, [`guildId`, `openerId`, `status`]),
			index(`modmailTicketsChannel`, [`channelId`], { unique: true }),
			index(`modmailTicketsStatusDeleteAt`, [`status`, `deleteAt`]),
			index(`modmailTicketsGuildStoredAt`, [`guildId`, `storedAt`]),
			index(`modmailTicketsOneOpenPerUser`, [`guildId`, `openerId`], {
				unique: true,
				where: `"status" = 'open'`,
			}),
		],
	},
];

const LEGACY_INTERNAL_TABLES = [`schemaMigrations`];

function column(name, type, options = {}) {
	return {
		autoIncrement: false,
		defaultValue: null,
		expression: null,
		nullable: false,
		primaryKey: false,
		references: null,
		type,
		...options,
		name,
	};
}

function index(name, columns, options = {}) {
	return {
		columns,
		name,
		unique: false,
		...options,
	};
}

function quoteIdentifier(value) {
	return `"${String(value).replace(/"/g, `""`)}"`;
}

function openDatabase(dbPath = DB_PATH) {
	return openToolDatabase({
		dbPath,
		readonly: false,
		root: process.cwd(),
	});
}

async function rowCount(db, tableName) {
	const row = await get(db, `SELECT COUNT(*) AS count FROM ${quoteIdentifier(tableName)}`);
	return Number(row?.count || 0);
}

async function nullCount(db, tableName, columnName) {
	const row = await get(db, `SELECT COUNT(*) AS count FROM ${quoteIdentifier(tableName)} WHERE ${quoteIdentifier(columnName)} IS NULL`);
	return Number(row?.count || 0);
}

function backupTimestamp() {
	return new Date()
		.toISOString()
		.replace(/\D/g, ``)
		.slice(0, 14);
}

function migrationBackupName() {
	return `migration-${backupTimestamp()}.sqlite`;
}

async function checkpointWalBeforeBackup(dbPath) {
	let db;
	try {
		db = await openDatabase(dbPath);
		// Flush any uncheckpointed WAL pages into the main database file so
		// copyFile produces a self-contained backup snapshot.
		await exec(db, `PRAGMA wal_checkpoint(TRUNCATE)`);
	} catch (err) {
		logWarn(`Could not checkpoint WAL before migration backup:`, err);
	} finally {
		if (db) {
			await closeDatabase(db).catch(() => null);
		}
	}
}

async function backupDatabase(dbPath = DB_PATH) {
	if (!fs.existsSync(dbPath)) {
		return null;
	}

	await checkpointWalBeforeBackup(dbPath);

	const backupDir = path.join(path.dirname(dbPath), `backups`, `migrations`);
	fs.mkdirSync(backupDir, { recursive: true });

	const backupPath = path.join(backupDir, migrationBackupName());
	await fs.promises.copyFile(dbPath, backupPath);
	await rotateMigrationBackups(backupDir);
	return backupPath;
}

async function rotateMigrationBackups(backupDir) {
	if (!fs.existsSync(backupDir)) {
		return;
	}

	const backups = fs.readdirSync(backupDir)
		.filter(file => /^migration-\d{14}\.sqlite$/u.test(file))
		.map(file => {
			const fullPath = path.join(backupDir, file);
			return {
				file,
				fullPath,
				mtimeMs: fs.statSync(fullPath).mtimeMs,
			};
		})
		.sort((left, right) => right.mtimeMs - left.mtimeMs);

	for (const backup of backups.slice(MAX_MIGRATION_BACKUPS)) {
		fs.rmSync(backup.fullPath, { force: true });
	}
}

function createColumnSql(spec) {
	const parts = [quoteIdentifier(spec.name), spec.type];

	if (spec.primaryKey) {
		parts.push(`PRIMARY KEY`);
	}

	if (spec.autoIncrement) {
		parts.push(`AUTOINCREMENT`);
	}

	if (!spec.primaryKey && !spec.nullable) {
		parts.push(`NOT NULL`);
	}

	if (spec.defaultValue !== null) {
		parts.push(`DEFAULT ${spec.defaultValue}`);
	}

	if (spec.references) {
		parts.push(`REFERENCES ${spec.references}`);
	}

	return parts.join(` `);
}

function createTableSql(tableSpec, extraColumns = []) {
	const columnSql = [
		...tableSpec.columns.map(createColumnSql),
		...extraColumns.map(createPreservedColumnSql),
	];

	return `CREATE TABLE ${quoteIdentifier(tableSpec.name)} (${columnSql.join(`, `)})`;
}

function createPreservedColumnSql(columnInfo) {
	const parts = [quoteIdentifier(columnInfo.name), columnInfo.type || `TEXT`];

	if (columnInfo.notnull) {
		parts.push(`NOT NULL`);
	}

	if (columnInfo.dflt_value !== null && columnInfo.dflt_value !== undefined) {
		parts.push(`DEFAULT ${columnInfo.dflt_value}`);
	}

	return parts.join(` `);
}

function createIndexSql(tableName, indexSpec) {
	const unique = indexSpec.unique ? `UNIQUE ` : ``;
	const columns = indexSpec.columns.map(quoteIdentifier).join(`, `);
	const predicate = indexSpec.where ? ` WHERE ${indexSpec.where}` : ``;
	return `CREATE ${unique}INDEX IF NOT EXISTS ${quoteIdentifier(indexSpec.name)} ON ${quoteIdentifier(tableName)} (${columns})${predicate}`;
}

function fallbackExpression(spec) {
	if (spec.defaultValue !== null) {
		return spec.defaultValue;
	}

	if (spec.nullable) {
		return `NULL`;
	}

	if (/INT|REAL|NUM|BOOL|TINYINT/iu.test(spec.type)) {
		return `0`;
	}

	return `''`;
}

function copyExpression(spec, existingColumnNames, force) {
	if (!existingColumnNames.includes(spec.name)) {
		return `${fallbackExpression(spec)} AS ${quoteIdentifier(spec.name)}`;
	}

	if (spec.expression) {
		return `${spec.expression} AS ${quoteIdentifier(spec.name)}`;
	}

	if (force && !spec.nullable && !spec.primaryKey) {
		return `COALESCE(${quoteIdentifier(spec.name)}, ${fallbackExpression(spec)}) AS ${quoteIdentifier(spec.name)}`;
	}

	return quoteIdentifier(spec.name);
}

function columnsByName(columns) {
	return new Map(columns.map(currentColumn => [currentColumn.name, currentColumn]));
}

async function tableInfo(db, tableName) {
	return all(db, `PRAGMA table_info(${quoteIdentifier(tableName)})`);
}

async function tableExists(db, tableName) {
	const row = await get(
		db,
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
		[tableName],
	);

	return Boolean(row);
}

async function listTables(db) {
	const rows = await all(db, `
		SELECT name
		FROM sqlite_master
		WHERE type = 'table'
			AND name NOT LIKE 'sqlite_%'
	`);

	return rows.map(row => row.name);
}

async function getIndexes(db, tableName) {
	const indexes = await all(db, `PRAGMA index_list(${quoteIdentifier(tableName)})`);
	const details = [];

	for (const currentIndex of indexes) {
		const columns = await all(db, `PRAGMA index_info(${quoteIdentifier(currentIndex.name)})`);
		const definition = await get(db,
			`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`,
			[currentIndex.name]);
		const predicate = definition?.sql?.match(/\bWHERE\s+([\s\S]+)$/iu)?.[1] || null;

		details.push({
			columns: columns.map(columnInfo => columnInfo.name),
			name: currentIndex.name,
			where: predicate,
			unique: Boolean(currentIndex.unique),
		});
	}

	return details;
}

async function uniqueConflictCount(db, tableName, columns, predicate = null) {
	const nonNullColumns = columns
		.map(columnName => `${quoteIdentifier(columnName)} IS NOT NULL`)
		.join(` AND `);
	const where = predicate ? `${nonNullColumns} AND (${predicate})` : nonNullColumns;
	const groupedColumns = columns.map(quoteIdentifier).join(`, `);
	const row = await get(db, `
		SELECT COUNT(*) AS count
		FROM (
			SELECT ${groupedColumns}
			FROM ${quoteIdentifier(tableName)}
			WHERE ${where}
			GROUP BY ${groupedColumns}
			HAVING COUNT(*) > 1
		)
	`);

	return Number(row?.count || 0);
}

function normalizeIndexPredicate(predicate) {
	// SQLite preserves the predicate's spelling in sqlite_master. Ignore quote
	// and whitespace differences while keeping the actual condition significant.
	return String(predicate || ``)
		.replace(/[\s"`()]/gu, ``)
		.replaceAll(`[`, ``)
		.replaceAll(`]`, ``)
		.replace(/;$/u, ``)
		.toLowerCase();
}

function hasMatchingIndex(indexes, expectedIndex) {
	return indexes.some(currentIndex =>
		currentIndex.unique === expectedIndex.unique &&
		currentIndex.columns.length === expectedIndex.columns.length &&
		currentIndex.columns.every((columnName, position) => columnName === expectedIndex.columns[position]) &&
		normalizeIndexPredicate(currentIndex.where) === normalizeIndexPredicate(expectedIndex.where),
	);
}

async function getForeignKeys(db, tableName) {
	return all(db, `PRAGMA foreign_key_list(${quoteIdentifier(tableName)})`);
}

function expectedForeignKey(columnSpec) {
	if (!columnSpec.references) {
		return null;
	}

	const match = columnSpec.references.match(
		/^(\w+)\s+\((\w+)\)\s+ON DELETE\s+(NO ACTION|RESTRICT|SET NULL|SET DEFAULT|CASCADE)\s+ON UPDATE\s+(NO ACTION|RESTRICT|SET NULL|SET DEFAULT|CASCADE)$/iu,
	);

	if (!match) {
		return null;
	}

	return {
		from: columnSpec.name,
		onDelete: match[3].toUpperCase(),
		onUpdate: match[4].toUpperCase(),
		table: match[1],
		to: match[2],
	};
}

function hasExpectedForeignKey(foreignKeys, columnSpec) {
	const expected = expectedForeignKey(columnSpec);

	if (!expected) {
		return true;
	}

	return foreignKeys.some(currentForeignKey =>
		currentForeignKey.from === expected.from &&
		currentForeignKey.table === expected.table &&
		currentForeignKey.to === expected.to &&
		String(currentForeignKey.on_delete || ``).toUpperCase() === expected.onDelete &&
		String(currentForeignKey.on_update || ``).toUpperCase() === expected.onUpdate,
	);
}

function addIssue(collection, issue) {
	collection.push({
		count: 1,
		...issue,
	});
}

async function auditTable(db, tableSpec, report) {
	if (!await tableExists(db, tableSpec.name)) {
		addIssue(report.safeIssues, {
			id: `${tableSpec.name}:missing-table`,
			message: `Missing table ${tableSpec.name}.`,
			table: tableSpec.name,
			type: `missing-table`,
		});
		return;
	}

	const currentColumns = await tableInfo(db, tableSpec.name);
	const currentColumnNames = currentColumns.map(currentColumn => currentColumn.name);
	const currentColumnMap = columnsByName(currentColumns);
	const count = await rowCount(db, tableSpec.name);

	for (const expectedColumn of tableSpec.columns) {
		const currentColumn = currentColumnMap.get(expectedColumn.name);

		if (!currentColumn) {
			const safe = expectedColumn.nullable || expectedColumn.defaultValue !== null || count === 0;
			addIssue(safe ? report.safeIssues : report.forceIssues, {
				id: `${tableSpec.name}:${expectedColumn.name}:missing-column`,
				message: `Missing column ${tableSpec.name}.${expectedColumn.name}.`,
				table: tableSpec.name,
				type: `missing-column`,
			});
			continue;
		}

		if (!expectedColumn.nullable && !expectedColumn.primaryKey && !currentColumn.notnull) {
			const nulls = await nullCount(db, tableSpec.name, expectedColumn.name);
			addIssue(nulls ? report.forceIssues : report.safeIssues, {
				count: Math.max(1, nulls),
				id: `${tableSpec.name}:${expectedColumn.name}:nullable-column`,
				message: `${tableSpec.name}.${expectedColumn.name} should be NOT NULL.`,
				table: tableSpec.name,
				type: `nullable-column`,
			});
		}

		if (expectedColumn.nullable && currentColumn.notnull) {
			addIssue(report.safeIssues, {
				id: `${tableSpec.name}:${expectedColumn.name}:nullable-column`,
				message: `${tableSpec.name}.${expectedColumn.name} should allow NULL.`,
				table: tableSpec.name,
				type: `nullable-column`,
			});
		}

		const currentDefault = currentColumn.dflt_value === null || currentColumn.dflt_value === undefined ?
			null :
			String(currentColumn.dflt_value);

		if (currentDefault !== expectedColumn.defaultValue) {
			addIssue(report.safeIssues, {
				id: `${tableSpec.name}:${expectedColumn.name}:default-mismatch`,
				message: `${tableSpec.name}.${expectedColumn.name} default does not match the expected schema.`,
				table: tableSpec.name,
				type: `default-mismatch`,
			});
		}
	}

	for (const columnName of currentColumnNames) {
		if (!tableSpec.columns.some(expectedColumn => expectedColumn.name === columnName)) {
			addIssue(report.driftIssues, {
				id: `${tableSpec.name}:${columnName}:extra-column`,
				message: `Extra column ${tableSpec.name}.${columnName} will be left alone unless force migration is used.`,
				table: tableSpec.name,
				type: `extra-column`,
			});
		}
	}

	const indexes = await getIndexes(db, tableSpec.name);

	for (const expectedIndex of tableSpec.indexes) {
		if (hasMatchingIndex(indexes, expectedIndex)) {
			continue;
		}

		const indexColumnsExist = expectedIndex.columns.every(col => currentColumnNames.includes(col));
		const conflicts = expectedIndex.unique && indexColumnsExist ?
			await uniqueConflictCount(db, tableSpec.name, expectedIndex.columns, expectedIndex.where) :
			0;

		addIssue(conflicts ? report.forceIssues : report.safeIssues, {
			count: Math.max(1, conflicts),
			id: `${tableSpec.name}:${expectedIndex.name}:index-mismatch`,
			message: `Missing or incorrect index ${expectedIndex.name} on ${tableSpec.name}.`,
			table: tableSpec.name,
			type: `index-mismatch`,
		});
	}

	const foreignKeys = await getForeignKeys(db, tableSpec.name);

	for (const expectedColumn of tableSpec.columns) {
		if (!hasExpectedForeignKey(foreignKeys, expectedColumn)) {
			addIssue(report.safeIssues, {
				id: `${tableSpec.name}:${expectedColumn.name}:foreign-key-mismatch`,
				message: `${tableSpec.name}.${expectedColumn.name} foreign key does not match the expected schema.`,
				table: tableSpec.name,
				type: `foreign-key-mismatch`,
			});
		}
	}
}

async function auditOpenModmailTickets(db, report) {
	if (!await tableExists(db, `modmailTickets`)) {
		return;
	}

	const columns = await tableInfo(db, `modmailTickets`);
	if (![`guildId`, `openerId`, `status`].every(name => columns.some(columnInfo => columnInfo.name === name))) {
		return;
	}

	// Creating the runtime partial unique index would fail on legacy duplicate
	// open tickets. Surface that conflict for review without discarding tickets.
	const duplicateGroups = await get(db, `
		SELECT COUNT(*) AS count FROM (
			SELECT guildId, openerId
			FROM modmailTickets
			WHERE status = 'open'
			GROUP BY guildId, openerId
			HAVING COUNT(*) > 1
		)
	`);
	if (Number(duplicateGroups?.count || 0) > 0) {
		addIssue(report.errorIssues, {
			count: Number(duplicateGroups.count),
			id: `modmailTickets:duplicate-open-tickets`,
			message: `Multiple open Modmail tickets exist for the same user in a server; resolve them before enabling the uniqueness constraint.`,
			table: `modmailTickets`,
			type: `duplicate-open-tickets`,
		});
	}
}

function summarizeReport(report) {
	if (report.errorIssues.length) {
		return {
			detail: `${report.errorIssues.length} database error issue(s).`,
			dot: `bad`,
			label: `Error`,
			status: `error`,
		};
	}

	if (!report.exists) {
		return {
			detail: `No database file found.`,
			dot: `muted`,
			label: `Not Created`,
			status: `missing`,
		};
	}

	if (report.forceIssues.length) {
		return {
			detail: `${report.forceIssues.length} destructive migration issue(s).`,
			dot: `bad`,
			label: `Force Needed`,
			status: `force-required`,
		};
	}

	if (report.safeIssues.length) {
		return {
			detail: `${report.safeIssues.length} safe migration issue(s).`,
			dot: `warn`,
			label: `Needs Migration`,
			status: `migration-required`,
		};
	}

	if (report.driftIssues.length) {
		return {
			detail: `Compatible extra schema ignored.`,
			dot: `good`,
			label: `Ready`,
			status: `compatible-drift`,
		};
	}

	return {
		detail: `Schema compatible.`,
		dot: `good`,
		label: `Ready`,
		status: `ok`,
	};
}

async function auditDatabase({ dbPath = DB_PATH, quickCheck = false } = {}) {
	const report = {
		backupPath: null,
		checkedAt: new Date().toISOString(),
		dbPath,
		driftIssues: [],
		errorIssues: [],
		exists: fs.existsSync(dbPath),
		forceIssues: [],
		ok: true,
		safeIssues: [],
	};

	if (!report.exists) {
		return {
			...report,
			...summarizeReport(report),
			forceMigrationAvailable: false,
			migrationAvailable: false,
		};
	}

	const db = await openDatabase(dbPath);

	try {
		const integrityRows = await all(db, quickCheck ? `PRAGMA quick_check` : `PRAGMA integrity_check`);
		const integrityProblems = integrityRows
			.map(row => Object.values(row)[0])
			.filter(value => value && value !== `ok`);

		for (const problem of integrityProblems) {
			addIssue(report.errorIssues, {
				id: `integrity-check`,
				message: `SQLite integrity check failed: ${problem}`,
				type: `integrity`,
			});
		}

		for (const tableSpec of EXPECTED_SCHEMA) {
			await auditTable(db, tableSpec, report);
		}
		await auditOpenModmailTickets(db, report);

		const tables = await listTables(db);

		for (const legacyTable of LEGACY_INTERNAL_TABLES) {
			if (tables.includes(legacyTable)) {
				addIssue(report.safeIssues, {
					id: `${legacyTable}:legacy-internal-table`,
					message: `Legacy internal table ${legacyTable} can be removed.`,
					table: legacyTable,
					type: `legacy-internal-table`,
				});
			}
		}
	} finally {
		await closeDatabase(db);
	}

	const summary = summarizeReport(report);

	return {
		...report,
		...summary,
		forceMigrationAvailable: report.forceIssues.length > 0,
		migrationAvailable: report.safeIssues.length > 0 && report.errorIssues.length === 0 && report.forceIssues.length === 0,
	};
}

function needsTableRebuild(report, tableSpec, force) {
	if (force) {
		return true;
	}

	return report.safeIssues.some(issue => {
		if (issue.table !== tableSpec.name) {
			return false;
		}

		if ([`nullable-column`, `default-mismatch`, `foreign-key-mismatch`, `index-mismatch`].includes(issue.type)) {
			return true;
		}

		if (issue.type !== `missing-column`) {
			return false;
		}

		const expectedColumn = tableSpec.columns.find(columnSpec => issue.id === `${tableSpec.name}:${columnSpec.name}:missing-column`);
		return Boolean(expectedColumn && !expectedColumn.nullable && expectedColumn.defaultValue === null);
	});
}

async function createMissingTable(db, tableSpec) {
	await exec(db, createTableSql(tableSpec));

	for (const expectedIndex of tableSpec.indexes) {
		await exec(db, createIndexSql(tableSpec.name, expectedIndex));
	}
}

async function addMissingColumns(db, tableSpec, report) {
	const missingColumnIssues = report.safeIssues.filter(issue =>
		issue.table === tableSpec.name &&
		issue.type === `missing-column`,
	);

	if (!missingColumnIssues.length) {
		return;
	}

	const columns = await tableInfo(db, tableSpec.name);
	const existingColumnNames = columns.map(currentColumn => currentColumn.name);

	for (const issue of missingColumnIssues) {
		const expectedColumn = tableSpec.columns.find(columnSpec => issue.id === `${tableSpec.name}:${columnSpec.name}:missing-column`);

		if (!expectedColumn || existingColumnNames.includes(expectedColumn.name)) {
			continue;
		}

		if (!expectedColumn.nullable && expectedColumn.defaultValue === null) {
			continue;
		}

		await exec(db, `ALTER TABLE ${quoteIdentifier(tableSpec.name)} ADD COLUMN ${createColumnSql(expectedColumn)}`);
	}
}

async function rebuildTable(db, tableSpec, { force = false } = {}) {
	const rebuildName = `${tableSpec.name}_audit_rebuild`;
	const currentColumns = await tableInfo(db, tableSpec.name);
	const existingColumnNames = currentColumns.map(currentColumn => currentColumn.name);
	const expectedColumnNames = tableSpec.columns.map(columnSpec => columnSpec.name);
	const extraColumns = force ?
		[] :
		currentColumns.filter(currentColumn => !expectedColumnNames.includes(currentColumn.name));
	const insertColumns = [
		...expectedColumnNames,
		...extraColumns.map(currentColumn => currentColumn.name),
	];
	const selectColumns = [
		...tableSpec.columns.map(columnSpec => copyExpression(columnSpec, existingColumnNames, force)),
		...extraColumns.map(currentColumn => quoteIdentifier(currentColumn.name)),
	];

	await exec(db, `DROP TABLE IF EXISTS ${quoteIdentifier(rebuildName)}`);
	await exec(db, createTableSql({ ...tableSpec, name: rebuildName }, extraColumns));

	// During force migrations, install temporary unique indexes on the rebuild
	// table BEFORE INSERT OR IGNORE so duplicate rows are actually skipped instead
	// of failing later when final unique indexes are created.
	const tempUniqueIndexNames = [];
	if (force) {
		for (let indexPosition = 0; indexPosition < tableSpec.indexes.length; indexPosition += 1) {
			const expectedIndex = tableSpec.indexes[indexPosition];
			if (!expectedIndex.unique) {
				continue;
			}
			const tempIndexName = `${rebuildName}_uniq_${indexPosition}`;
			tempUniqueIndexNames.push(tempIndexName);
			await exec(db, createIndexSql(rebuildName, { ...expectedIndex, name: tempIndexName }));
		}
	}

	if (existingColumnNames.length) {
		await exec(db, `
			INSERT OR ${force ? `IGNORE` : `ABORT`} INTO ${quoteIdentifier(rebuildName)} (${insertColumns.map(quoteIdentifier).join(`, `)})
			SELECT ${selectColumns.join(`, `)}
			FROM ${quoteIdentifier(tableSpec.name)}
		`);
	}

	for (const tempIndexName of tempUniqueIndexNames) {
		await exec(db, `DROP INDEX IF EXISTS ${quoteIdentifier(tempIndexName)}`);
	}

	await exec(db, `DROP TABLE ${quoteIdentifier(tableSpec.name)}`);
	await exec(db, `ALTER TABLE ${quoteIdentifier(rebuildName)} RENAME TO ${quoteIdentifier(tableSpec.name)}`);

	for (const expectedIndex of tableSpec.indexes) {
		await exec(db, createIndexSql(tableSpec.name, expectedIndex));
	}
}

async function applyMigration({ force = false, dbPath = DB_PATH } = {}) {
	const report = await auditDatabase({ dbPath });

	if (!report.exists) {
		return {
			...report,
			message: `No database exists to migrate.`,
			ok: false,
		};
	}

	if (report.errorIssues.length) {
		return {
			...report,
			message: `Database errors must be repaired before migration.`,
			ok: false,
		};
	}

	if (report.forceIssues.length && !force) {
		return {
			...report,
			forceMigrationAvailable: true,
			message: `Safe migration cannot continue because destructive changes are required. Run npm run db:migrate:force to force migration.`,
			ok: false,
		};
	}

	if (!force && !report.safeIssues.length) {
		return {
			...report,
			message: report.driftIssues.length ?
				`Database is functionally compatible. Extra schema was left alone.` :
				`Database schema is already compatible.`,
			ok: true,
		};
	}

	const backupPath = await backupDatabase(dbPath);
	const db = await openDatabase(dbPath);

	try {
		await exec(db, `PRAGMA foreign_keys = OFF`);
		await exec(db, `BEGIN IMMEDIATE TRANSACTION`);

		for (const tableSpec of EXPECTED_SCHEMA) {
			if (!await tableExists(db, tableSpec.name)) {
				await createMissingTable(db, tableSpec);
				continue;
			}

			if (needsTableRebuild(report, tableSpec, force)) {
				await rebuildTable(db, tableSpec, { force });
			} else {
				await addMissingColumns(db, tableSpec, report);

				const currentIndexes = await getIndexes(db, tableSpec.name);
				for (const expectedIndex of tableSpec.indexes) {
					if (!hasMatchingIndex(currentIndexes, expectedIndex)) {
						await exec(db, createIndexSql(tableSpec.name, expectedIndex));
					}
				}
			}
		}

		for (const legacyTable of LEGACY_INTERNAL_TABLES) {
			if (await tableExists(db, legacyTable)) {
				await exec(db, `DROP TABLE ${quoteIdentifier(legacyTable)}`);
			}
		}

		const fkViolations = await all(db, `PRAGMA foreign_key_check`);
		if (fkViolations.length && !force) {
			throw new Error(`Migration aborted because ${fkViolations.length} foreign key violation(s) remain.`);
		}

		await exec(db, `COMMIT`);
	} catch (error) {
		await exec(db, `ROLLBACK`).catch(() => null);
		throw error;
	} finally {
		await exec(db, `PRAGMA foreign_keys = ON`).catch(() => null);
		await closeDatabase(db);
	}

	const updatedReport = await auditDatabase({ dbPath });
	const migrationOk = !updatedReport.errorIssues.length &&
		!updatedReport.safeIssues.length &&
		!updatedReport.forceIssues.length;

	return {
		...updatedReport,
		backupPath,
		message: force ?
			`Force migration complete. Backup created at ${backupPath}.` :
			`Safe migration complete. Backup created at ${backupPath}.`,
		ok: migrationOk,
	};
}

async function auditDatabaseStartup({ autoMigrateSafe = false, dbPath = DB_PATH } = {}) {
	const report = await auditDatabase({ dbPath, quickCheck: true });

	const integrityErrors = report.errorIssues.filter(issue => issue.type === `integrity`);
	if (integrityErrors.length) {
		const detail = integrityErrors.map(issue => issue.message).join(`; `);
		logError(`SQLite integrity check failed during startup: ${detail}`);
		throw new Error(`Database integrity check failed: ${detail}`);
	}

	if (autoMigrateSafe && report.status === `migration-required`) {
		logInfo(`Applying ${report.safeIssues.length} safe database migration(s) automatically...`);
		const migrated = await applyMigration({ force: false, dbPath });
		if (!migrated.ok) {
			logError(`Automatic safe database migration failed: ${migrated.message}`);
			throw new Error(`Automatic safe database migration failed: ${migrated.message}`);
		}
		logInfo(migrated.message);
		return migrated;
	}

	if ([`migration-required`, `force-required`, `error`].includes(report.status)) {
		const command = report.status === `force-required` ? `npm run db:migrate:force` : `npm run db:migrate`;
		logWarn(`Database schema mismatch (${report.status}). Run ${command} to migrate.`);
	}

	return report;
}

function cliArgs(argv) {
	return {
		force: argv.includes(`--force`),
		json: argv.includes(`--json`),
		migrate: argv.includes(`--migrate`) || argv.includes(`--force`),
	};
}

function humanIssueList(title, issues) {
	if (!issues.length) {
		return [];
	}

	return [
		`${title}:`,
		...issues.map(issue => `- ${issue.message}`),
	];
}

function printHumanResult(result) {
	const lines = [
		`Database audit: ${result.label || (result.ok === false ? `Failed` : `Complete`)}`,
		result.detail || result.error,
		...humanIssueList(`Safe migration issues`, result.safeIssues || []),
		...humanIssueList(`Force migration issues`, result.forceIssues || []),
		...humanIssueList(`Compatible drift`, result.driftIssues || []),
		...humanIssueList(`Errors`, result.errorIssues || []),
		result.backupPath ? `Backup: ${result.backupPath}` : null,
		result.message || null,
	].filter(Boolean);

	console.log(lines.join(`\n`));
}

function setFailureExitCode() {
	process.exitCode = 1;
}

async function runCli() {
	const args = cliArgs(process.argv.slice(2));
	let result;

	try {
		result = args.migrate ?
			await applyMigration({ force: args.force }) :
			await auditDatabase();
	} catch (error) {
		result = {
			error: error.message || String(error),
			ok: false,
		};
	}

	if (args.json) {
		process.stdout.write(JSON.stringify(result));
	} else {
		printHumanResult(result);
	}

	if (result?.ok === false) {
		setFailureExitCode();
	}
}

if (require.main === module) {
	runCli();
}

module.exports = {
	auditDatabase,
	auditDatabaseStartup,
	applyMigration,
	EXPECTED_SCHEMA,
};
