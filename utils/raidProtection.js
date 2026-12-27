// Raid-protection engine facade.
//
// Domain helpers live under utils/raid/ (config, audit, evidence, incidents, drill).
// This module preserves the single public import surface used by commands, events,
// crons, and tests.
const {
	STAFF_SPAM_ACTIONS,
	buildRaidStatusEmbed,
	clearRaidConfigCache,
	formatChannel,
	formatRole,
	formatStaffSpamAction,
	formatTriggerType,
	formatYesNo,
	getDefaultRaidConfig,
	getRaidConfig,
	isBreakGlassResponder,
	parseBreakGlassUserIds,
	saveRaidConfig,
	serializeBreakGlassUserIds,
	validateQuarantineRole,
} = require(`./raid/config.js`);
const {
	auditRaidConfiguration,
	buildRaidAuditEmbed,
	syncQuarantineOverwrites,
} = require(`./raid/audit.js`);
const {
	buildIncidentEmbed,
	buildIncidentReportEmbed,
	getIncidentDetails,
	listRecentIncidents,
	postIncidentEvidence,
	postIncidentReport,
	pruneOldRaidEvidence,
} = require(`./raid/evidence.js`);
const {
	buildRaidAlertEmbed,
	observeGuildMemberAdd,
	observeMessageForRaid,
	quarantineUser,
	releaseUser,
	stripRemovableRolesForAdminContainment,
} = require(`./raid/incidents.js`);
const { buildRaidDrill } = require(`./raid/drill.js`);

module.exports = {
	STAFF_SPAM_ACTIONS,
	auditRaidConfiguration,
	buildIncidentEmbed,
	buildIncidentReportEmbed,
	buildRaidAlertEmbed,
	buildRaidAuditEmbed,
	buildRaidDrill,
	buildRaidStatusEmbed,
	clearRaidConfigCache,
	formatChannel,
	formatRole,
	formatStaffSpamAction,
	formatTriggerType,
	formatYesNo,
	getDefaultRaidConfig,
	getIncidentDetails,
	getRaidConfig,
	isBreakGlassResponder,
	listRecentIncidents,
	observeGuildMemberAdd,
	observeMessageForRaid,
	parseBreakGlassUserIds,
	postIncidentEvidence,
	postIncidentReport,
	pruneOldRaidEvidence,
	quarantineUser,
	releaseUser,
	saveRaidConfig,
	serializeBreakGlassUserIds,
	stripRemovableRolesForAdminContainment,
	syncQuarantineOverwrites,
	validateQuarantineRole,
};
