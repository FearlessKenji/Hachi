// Cron job factory.
//
// The ready event calls this once with the Discord client. Configured feature
// checks retain their schedules; independent cleanup runs later in the hour.
const { CronJob } = require(`cron`);
const { getKick } = require(`../modules/getKick.js`);
const { getTwitch } = require(`../modules/getTwitch.js`);
const config = require(`../config/config.json`);
const { ActivityType } = require(`discord.js`);
const { updateKick, updateTwitch } = require(`../auth/refreshAuthTokens.js`);
const { getAuthTokens } = require(`../auth/authTokens.js`);
const { runProviderPoll } = require(`../modules/streamPollSupervisor.js`);
const { checkBirthdays, runBirthdayMaintenance } = require(`./birthdays.js`);
const { syncAllTwitchRoles } = require(`../modules/twitchRoles.js`);
const { pruneOldEventMessages } = require(`../modules/twitchRoleEventSub.js`);
const { syncAllLinkBlockRules } = require(`./linkBlocking.js`);
const { cleanupClosedTickets } = require(`./modmail.js`);
const { deleteExpiredLeftServers } = require(`./serverLifecycle.js`);
const { pruneOldRaidEvidence } = require(`./raidProtection.js`);
const { error } = require(`./writeLog.js`);

const BIRTHDAY_MAINTENANCE_CRON = `7 * * * *`;
const MODMAIL_CLEANUP_CRON = `17 * * * *`;
const HOUSEKEEPING_CRON = `27 * * * *`;

function logCronFailure(jobName) {
	return failure => error(`${jobName} cron job failed.`, failure, {
		meta: {
			stage: failure?.pollStage || null,
			provider: failure?.pollProvider || null,
		},
		module: `cron`,
	});
}

function providerPollIntervalMs(job) {
	try {
		const dates = job.nextDates(2);
		return dates.length === 2 ? dates[1].toMillis() - dates[0].toMillis() : 60_000;
	} catch {
		return 60_000;
	}
}

function createProviderPollJob({ provider, cronTime, run }) {
	const job = CronJob.from({
		cronTime,
		onTick: async () => {
			await runProviderPoll({
				provider,
				intervalMs: providerPollIntervalMs(job),
				task: run,
			});
		},
		waitForCompletion: true,
		errorHandler: logCronFailure(provider),
	});
	return job;
}

module.exports = (client) => {
	let activityIndex = -1;

	return {
		// Slow provider or database calls must finish before the next tick starts;
		// overlapping stream polls amplify SQLite contention and API traffic.
		Twitch: createProviderPollJob({
			provider: `Twitch`,
			cronTime: config.twitchCron,
			run: async pollContext => {
				// OAuth retries own provider recovery. Polling without a token only
				// creates repeated unauthorized API requests.
				if (!getAuthTokens().twitchAuthToken) {
					await pollContext.stage(`waiting-auth`);
					return { status: `skipped` };
				}

				return getTwitch(client, pollContext);
			},
		}),

		Kick: createProviderPollJob({
			provider: `Kick`,
			cronTime: config.kickCron,
			run: async pollContext => {
				if (!getAuthTokens().kickAuthToken) {
					await pollContext.stage(`waiting-auth`);
					return { status: `skipped` };
				}

				return getKick(client, pollContext);
			},
		}),

		Birthday: CronJob.from({
			cronTime: config.birthdayCron,
			onTick: async () => {
				await checkBirthdays(client);
			},
			waitForCompletion: true,
			errorHandler: logCronFailure(`Birthday`),
		}),

		// Departure purges and pending board retries need no exact posting minute.
		BirthdayMaintenance: CronJob.from({
			cronTime: BIRTHDAY_MAINTENANCE_CRON,
			onTick: async () => {
				await runBirthdayMaintenance(client);
			},
			waitForCompletion: true,
			errorHandler: logCronFailure(`Birthday maintenance`),
		}),

		Modmail: CronJob.from({
			cronTime: MODMAIL_CLEANUP_CRON,
			onTick: async () => {
				await cleanupClosedTickets(client);
			},
			waitForCompletion: true,
			errorHandler: logCronFailure(`Modmail cleanup`),
		}),

		// Run expired-server deletion, raid evidence retention, and EventSub dedup
		// pruning continuously so long-running PM2 installs do not depend on restarts.
		Housekeeping: CronJob.from({
			cronTime: HOUSEKEEPING_CRON,
			onTick: async () => {
				const tasks = [
					[`expired server cleanup`, deleteExpiredLeftServers()],
					[`raid evidence retention`, pruneOldRaidEvidence()],
					[`Twitch EventSub dedup pruning`, pruneOldEventMessages()],
				];
				const settled = await Promise.allSettled(tasks.map(([, promise]) => promise));
				for (let index = 0; index < settled.length; index += 1) {
					if (settled[index].status === `rejected`) {
						error(`Housekeeping task failed (${tasks[index][0]}).`, settled[index].reason, { module: `cron` });
					}
				}
			},
			waitForCompletion: true,
			errorHandler: logCronFailure(`Housekeeping`),
		}),

		Status: CronJob.from({
			cronTime: config.statusCron,
			onTick: () => {
				if (!client.user) {
					return;
				}

				let totalMembers = 0;
				client.guilds.cache.forEach(guild => totalMembers += guild.memberCount);

				const activities = [
					{ type: ActivityType.Watching, name: `${client.guilds.cache.size} servers` },
					{ type: ActivityType.Watching, name: `${totalMembers} servants` },
					{ type: ActivityType.Playing, name: `Sid Meier's Civilization V` },
					{ type: ActivityType.Playing, name: `Grand Theft Auto VI` },
					{ type: ActivityType.Playing, name: `Final Fantasy X` },
					{ type: ActivityType.Playing, name: `Rocket League` },
					{ type: ActivityType.Playing, name: `hackmud` },
					{ type: ActivityType.Playing, name: `Stellaris` },
					{ type: ActivityType.Playing, name: `Clair Obscur: Expedition 33` },
					{ type: ActivityType.Watching, name: `Twitch.tv` },
					{ type: ActivityType.Competing, name: `Global Thermonuclear War` },
					{ type: ActivityType.Competing, name: `Galactic Domination` },
				];

				activityIndex = (activityIndex + 1) % activities.length;
				client.user.setActivity(activities[activityIndex]);
			},
			waitForCompletion: true,
			errorHandler: logCronFailure(`Status`),
		}),

		Auth: CronJob.from({
			cronTime: config.authCron,
			onTick: async () => {
				// Use allSettled so one task failure never releases waitForCompletion early
				// while sibling tasks are still writing to SQLite.
				const tasks = [
					[`Twitch token refresh`, updateTwitch()],
					[`Kick token refresh`, updateKick()],
					[`Twitch role sync`, syncAllTwitchRoles(client)],
					[`Link block sync`, syncAllLinkBlockRules(client)],
				];
				const settled = await Promise.allSettled(tasks.map(([, promise]) => promise));
				for (let index = 0; index < settled.length; index += 1) {
					if (settled[index].status === `rejected`) {
						error(`Auth cron task failed (${tasks[index][0]}).`, settled[index].reason, { module: `cron` });
					}
				}
			},
			waitForCompletion: true,
			errorHandler: logCronFailure(`Auth`),
		}),
	};
};
