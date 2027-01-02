#!/usr/bin/env node

// Smoke-test runner.
//
// Domain suites live under scripts/smoke/ (plus scripts/securityReliabilityTests.js).
// Smoke tests cover the integration failures most likely to break a self-hosted
// bot install: missing files, command export drift, database/schema drift,
// encrypted runtime support, and generated artifact hygiene.
const { requireFresh, results, test } = require(`./smoke/harness.js`);
const {
	assertComponentHandlersAreRoutable,
	assertHelpCatalogBuilds,
	collectCommands,
	validateAnnouncementChannelIdNormalization,
	validateBlankConfig,
	validateEventFiles,
	validateExpiredInteractionHandling,
	validateGitHygiene,
	validateHachiCommandSurfaces,
	validateManagedTwitchVerificationPanelLifecycle,
	validateManagerAnnouncementWarnings,
	validatePackageMetadata,
	validateProjectFiles,
	validateRaidAuditExplicitAllowFiltering,
	validateRuntimeDependencies,
	validateSetupHubOrdering,
	validateTwitchVerificationPanelPrivacyCopy,
	validateVipOnlyTwitchRoleSync,
} = require(`./smoke/commandsAndProjectTests.js`);
const {
	auditIsolatedDatabase,
	validateConfigCheckInIsolatedFixture,
	validateCronSchedulesAndErrors,
	validateDatabaseEncryptionConversion,
	validateDatabaseModels,
	validateDurableOAuthAttemptBudget,
	validateEncryptedSequelizeRuntime,
	validateGracefulShutdownDrain,
	validateLogArchiveRetention,
	validateOneOpenModmailTicketIndex,
	validateProviderAppTokenRequests,
	validateReusableChannelIds,
	validateSecretEncryptionHelpers,
	validateSqlcipherAdapterBindNormalization,
	validateSqliteBusyRetryConfiguration,
	validateSqliteForcedConnectionCleanup,
	validateToolDatabaseConnectionPromises,
	validateUnauthorizedAppTokenRecovery,
	validateWarningErrorLogging,
} = require(`./smoke/databaseAndRuntimeTests.js`);
const { validatePureHelpers } = require(`./smoke/pureHelperTests.js`);
const {
	validateConcurrentStreamIdentityWrites,
	validateKickChannelRouting,
	validateKickMissingSlugResponse,
	validateKickSharedProfilesAcrossGuilds,
	validateKickSlugBatching,
	validateKickUserBatching,
	validateKickVodLookup,
	validateProviderIdentityLookups,
	validateReplayFailureLogging,
	validateReplayWorkerBounds,
	validateStreamListProviderNames,
	validateStreamMessageFetch,
	validateStreamNameMonitoring,
	validateStreamPollWatchdog,
	validateStreamUpdateSuppression,
	validateTwitchPendingVodUpdate,
	validateTwitchStreamBatchLookup,
} = require(`./smoke/streamingTests.js`);
const {
	validateBirthdayMemberRetention,
	validateModmailCleanupRetry,
	validateModmailContracts,
	validateModmailCreateConfirmation,
	validateModmailEntryChannelCache,
	validateModmailTranscriptDelivery,
	validatePatchNoteBroadcastSnapshot,
	validatePatchNotePartialDelivery,
	validateServerCleanupDependencyOrder,
	validateStoredModmailReopenAndClose,
} = require(`./smoke/lifecycleAndModmailTests.js`);

async function main() {
	let dbObjects = null;

	await test(`package metadata and lockfile are consistent`, validatePackageMetadata);
	await test(`required project files exist`, validateProjectFiles);
	await test(`blank config cron fields are valid`, validateBlankConfig);
	await test(`runtime dependencies can be required`, validateRuntimeDependencies);
	await test(`commands load and serialize for Discord deployment`, collectCommands);
	await test(`/setup hub uses expected panel order`, validateSetupHubOrdering);
	await test(`/twitch panel includes privacy subtext`, validateTwitchVerificationPanelPrivacyCopy);
	await test(`Twitch role linking is VIP-only and retires legacy Moderator roles`, validateVipOnlyTwitchRoleSync);
	await test(`managed Twitch verification panels move, repair, and remove safely`, validateManagedTwitchVerificationPanelLifecycle);
	await test(`/setup Hachi Updates stores primitive channel IDs`, validateAnnouncementChannelIdNormalization);
	await test(`failed Hachi Updates deliveries warn server managers privately`, validateManagerAnnouncementWarnings);
	await test(`expired interactions do not trigger cascading error replies`, validateExpiredInteractionHandling);
	await test(`/raid audit filters non-risky explicit allows`, validateRaidAuditExplicitAllowFiltering);
	await test(`component handlers have routable customId prefixes`, assertComponentHandlersAreRoutable);
	await test(`Modmail panels, numbering, and role access expose valid contracts`, validateModmailContracts);
	await test(`Modmail Create Ticket prompts for confirmation based on ping role configuration`, validateModmailCreateConfirmation);
	await test(`Modmail transcripts page, compress, and split without losing text`, validateModmailTranscriptDelivery);
	await test(`stored Modmail tickets refresh transcripts and recover failed closes`, validateStoredModmailReopenAndClose);
	await test(`failed Modmail channel deletion remains retryable`, validateModmailCleanupRetry);
	await test(`Modmail entry-channel cache preserves deletion safety`, validateModmailEntryChannelCache);
	await test(`partial patch-note delivery resumes without duplicating messages`, validatePatchNotePartialDelivery);
	await test(`patch-note broadcasts use one fresh release snapshot`, validatePatchNoteBroadcastSnapshot);
	await test(`events load with valid handlers`, validateEventFiles);
	await test(`help catalog builds from loaded commands`, assertHelpCatalogBuilds);
	await test(`Hachi command surfaces expose valid contracts`, validateHachiCommandSurfaces);
	await test(`database models match audited schema columns`, () => {
		dbObjects = validateDatabaseModels();
	});
	await test(`new streamer IDs reuse only safe gaps`, validateReusableChannelIds);
	await test(`Modmail index rejects new duplicates but preserves legacy tickets`, validateOneOpenModmailTicketIndex);
	await test(`SQLCipher adapter normalizes Sequelize bind values`, validateSqlcipherAdapterBindNormalization);
	await test(`SQLCipher lock failures use a bounded database retry`, validateSqliteBusyRetryConfiguration);
	await test(`shutdown drains active work before closing SQLite`, validateGracefulShutdownDrain);
	await test(`encrypted Sequelize runtime opens SQLCipher databases`, validateEncryptedSequelizeRuntime);
	await test(`forced SQLite cleanup releases a failed transaction's lock`, validateSqliteForcedConnectionCleanup);
	await test(`database encryption conversion preserves SQLite data`, validateDatabaseEncryptionConversion);
	await test(`encrypted tool database helpers remain promise-based`, validateToolDatabaseConnectionPromises);
	await test(`database migration and audit use an isolated schema`, auditIsolatedDatabase);
	await test(`secret encryption helpers round-trip env values`, validateSecretEncryptionHelpers);
	await test(`Twitch and Kick app tokens use form-encoded request bodies`, validateProviderAppTokenRequests);
	await test(`OAuth request limits persist across concurrent calls and restarts`, validateDurableOAuthAttemptBudget);
	await test(`parallel app-token 401s refresh once without discarding a newer token`, validateUnauthorizedAppTokenRecovery);
	await test(`configCheck validates isolated config and rejects bad cron expressions`, validateConfigCheckInIsolatedFixture);
	await test(`log cleanup removes only old valid-date archives`, validateLogArchiveRetention);
	await test(`warning logs retain Error details and metadata`, validateWarningErrorLogging);
	await test(`cron errors name their jobs and configured schedules stay intact`, validateCronSchedulesAndErrors);
	await test(`pure utility helpers return expected values`, validatePureHelpers);
	await test(`Kick VoD lookup handles missing channels without error floods`, validateKickVodLookup);
	await test(`replay outages suppress duplicate errors and log recovery`, validateReplayFailureLogging);
	await test(`Kick HTTP 404 slugs stay unresolved without repeated errors`, validateKickMissingSlugResponse);
	await test(`Twitch stream lookups batch logins and contain batch failures`, validateTwitchStreamBatchLookup);
	await test(`stream announcement fetches distinguish deletion from transient errors`, validateStreamMessageFetch);
	await test(`unchanged live alerts skip Discord edits while viewer changes remain visible`, validateStreamUpdateSuppression);
	await test(`replay work rotates through bounded batches with limited concurrency`, validateReplayWorkerBounds);
	await test(`stream poll watchdog records stalled stages and resumes`, validateStreamPollWatchdog);
	await test(`Twitch announcements end before replay availability and preserve end times`, validateTwitchPendingVodUpdate);
	await test(`Kick VoD lookup uses resolved slugs and preserves missing-channel state`, validateKickChannelRouting);
	await test(`stream renames preserve one alias and independent provider names`, validateStreamNameMonitoring);
	await test(`concurrent Twitch identity capture persists every channel`, validateConcurrentStreamIdentityWrites);
	await test(`expired server cleanup removes dependents before IDs and preserves rejoins`, validateServerCleanupDependencyOrder);
	await test(`birthday departures retain, restore, and purge server data and orphaned cards`, validateBirthdayMemberRetention);
	await test(`/stream list shows independent Twitch and Kick names on one row`, validateStreamListProviderNames);
	await test(`Kick and Twitch resolve renamed accounts by stable provider ID`, validateProviderIdentityLookups);
	await test(`Kick channel slugs batch without cross-matching or retry storms`, validateKickSlugBatching);
	await test(`Kick user profiles batch by exact ID and isolate bad requests`, validateKickUserBatching);
	await test(`Kick shares live user profiles across servers`, validateKickSharedProfilesAcrossGuilds);
	await requireFresh(`scripts`, `securityReliabilityTests.js`).runSecurityReliabilityTests(test);
	await test(`git hygiene checks pass`, validateGitHygiene);

	if (dbObjects?.sequelize) {
		await dbObjects.sequelize.close().catch(() => null);
	}

	console.log(``);
	console.log(`Smoke test complete: ${results.passed} passed, ${results.warned} warning(s), ${results.failed} failed.`);

	if (results.failed) {
		process.exitCode = 1;
	}
}

main().catch(error => {
	console.error(`[fail] smoke test crashed`);
	console.error(error);
	process.exitCode = 1;
});
