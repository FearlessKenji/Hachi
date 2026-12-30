// Database startup initialization.
//
// The ready event calls dbInit() after config validation has selected the correct
// SQLite/SQLCipher runtime. Syncing here ensures tables exist before cron jobs or
// commands query them.
const { sequelize } = require(`./dbObjects.js`);
const { auditDatabaseStartup } = require(`./dbAudit.js`);
const { info, warn } = require(`../utils/writeLog.js`);
const path = require(`node:path`);
const fs = require(`node:fs`);
const { DataTypes, QueryTypes } = require(`sequelize`);

async function ensureBirthdayMemberLeaveColumn(database = sequelize, existingTables = null) {
	const queryInterface = database.getQueryInterface();
	const tables = existingTables || await queryInterface.showAllTables();
	const birthdayColumns = tables.includes(`birthdayUsers`) ?
		await queryInterface.describeTable(`birthdayUsers`) :
		null;

	if (birthdayColumns && !birthdayColumns.leftAt) {
		// This nullable addition preserves existing birthdays without rebuilding the table.
		await queryInterface.addColumn(`birthdayUsers`, `leftAt`, {
			allowNull: true,
			type: DataTypes.DATE,
		});
		await database.query(`CREATE INDEX IF NOT EXISTS "birthdayUsersLeftAt" ON "birthdayUsers" ("leftAt")`);
	}
}

async function ensureBirthdayBoardRevisionColumns(database = sequelize, existingTables = null) {
	const queryInterface = database.getQueryInterface();
	const tables = existingTables || await queryInterface.showAllTables();
	if (!tables.includes(`birthdayConfigs`)) {
		return;
	}
	const columns = await queryInterface.describeTable(`birthdayConfigs`);
	for (const columnName of [`boardRevision`, `boardPublishedRevision`]) {
		if (!columns[columnName]) {
			// Existing boards begin clean; later membership changes advance the revision.
			await queryInterface.addColumn(`birthdayConfigs`, columnName, {
				allowNull: false,
				defaultValue: 0,
				type: DataTypes.INTEGER,
			});
		}
	}
}

async function ensureRaidAdminPolicyColumns(database = sequelize, existingTables = null) {
	const queryInterface = database.getQueryInterface();
	const tables = existingTables || await queryInterface.showAllTables();
	if (!tables.includes(`raidConfigs`)) {
		return;
	}
	const columns = await queryInterface.describeTable(`raidConfigs`);
	if (!columns.breakGlassRoleId) {
		await queryInterface.addColumn(`raidConfigs`, `breakGlassRoleId`, {
			allowNull: true,
			type: DataTypes.STRING,
		});
	}
	if (!columns.breakGlassUserIds) {
		await queryInterface.addColumn(`raidConfigs`, `breakGlassUserIds`, {
			allowNull: true,
			type: DataTypes.TEXT,
		});
	}
	if (!columns.staffSpamAction) {
		await queryInterface.addColumn(`raidConfigs`, `staffSpamAction`, {
			allowNull: false,
			defaultValue: `alert_only`,
			type: DataTypes.STRING,
		});
	}
}

async function ensureChannelPlatformUsernameColumns(database = sequelize, existingTables = null) {
	const queryInterface = database.getQueryInterface();
	const tables = existingTables || await queryInterface.showAllTables();
	if (!tables.includes(`channels`)) {
		return;
	}
	const columns = await queryInterface.describeTable(`channels`);
	for (const columnName of [`twitchUsername`, `kickUsername`]) {
		if (!columns[columnName]) {
			// Nullable platform username overrides preserve existing rows without rebuilding channels.
			await queryInterface.addColumn(`channels`, columnName, {
				allowNull: true,
				type: DataTypes.STRING,
			});
		}
	}
}

async function ensureOneOpenModmailTicketIndex(database = sequelize) {
	// Existing installs may already have duplicate open tickets. Keep the bot
	// running and report those rows for manual resolution instead of silently
	// deleting a ticket or failing startup while creating the new constraint.
	const duplicates = await database.query(`
		SELECT guildId, openerId, COUNT(*) AS ticketCount
		FROM modmailTickets
		WHERE status = 'open'
		GROUP BY guildId, openerId
		HAVING COUNT(*) > 1
		LIMIT 1
	`, { type: QueryTypes.SELECT });
	if (duplicates.length) {
		warn(`Modmail has duplicate open tickets; resolve them before the one-open-ticket database constraint can be installed.`);
		return;
	}

	await database.query(`
		CREATE UNIQUE INDEX IF NOT EXISTS "modmailTicketsOneOpenPerUser"
		ON "modmailTickets" ("guildId", "openerId")
		WHERE "status" = 'open'
	`);
}

async function dbInit() {
	// Match database/dbObjects.js resolution relative to __dirname rather than cwd.
	const dbPath = path.join(__dirname, `database.sqlite`);
	const exists = fs.existsSync(dbPath);
	if (exists) {
		// Apply lossless safe migrations (with a WAL-checkpointed backup) BEFORE
		// Sequelize opens a connection so Windows SQLite handles do not contend.
		await auditDatabaseStartup({ autoMigrateSafe: true, dbPath });
	}
	const existingTables = await sequelize.getQueryInterface().showAllTables();
	await ensureBirthdayMemberLeaveColumn(sequelize, existingTables);
	await ensureBirthdayBoardRevisionColumns(sequelize, existingTables);
	await ensureRaidAdminPolicyColumns(sequelize, existingTables);
	await ensureChannelPlatformUsernameColumns(sequelize, existingTables);

	// sequelize.sync creates missing tables for a brand-new database. Install the
	// Modmail uniqueness guard after legacy duplicate review, then audit fresh
	// databases without silently running destructive migrations.
	await sequelize.sync();
	await ensureOneOpenModmailTicketIndex();
	if (!exists) {
		await auditDatabaseStartup({ dbPath });
	}

	info(
		exists ?
			`Database synced` :
			`Database created and synced`,
	);
}

module.exports = {
	dbInit,
	ensureBirthdayBoardRevisionColumns,
	ensureBirthdayMemberLeaveColumn,
	ensureChannelPlatformUsernameColumns,
	ensureOneOpenModmailTicketIndex,
	ensureRaidAdminPolicyColumns,
};
