// Dry-run raid drill simulator.
const {
	canSendToChannel,
	fetchChannel,
	formatTriggerType,
	getRaidConfig,
	hashText,
	randomInt,
	serializeJson,
} = require(`./config.js`);
const { auditRaidConfiguration } = require(`./audit.js`);
const { buildIncidentReportEmbed } = require(`./evidence.js`);
const { buildRaidAlertEmbed } = require(`./incidents.js`);

function buildDrillIncidentId() {
	return `DRILL-${Date.now().toString(36).toUpperCase()}-${randomInt(100, 999)}`;
}

function buildDrillMessageContent(index, drillId) {
	const samples = [
		`Raid drill sample message ${index + 1} for ${drillId}.`,
		`Raid drill simulated application response ${index + 1}.`,
		`Raid drill repeated spam pattern ${index + 1}.`,
	];

	return samples[index % samples.length];
}

function buildDrillMessageRecords(guild, config, drillId, messageCount, uniqueContentCount, attachmentCount) {
	const channelId = config.alertChannelId || config.reportChannelId || guild.systemChannelId || guild.rulesChannelId || guild.id;
	const userId = guild.client.user?.id || guild.ownerId;
	const now = Date.now();

	return Array.from({ length: messageCount }, (_, index) => {
		const uniqueIndex = index % uniqueContentCount;
		const content = buildDrillMessageContent(uniqueIndex, drillId);
		const attachments = index < attachmentCount ?
			[
				{
					filename: `drill-evidence-${index + 1}.png`,
					id: `drill-attachment-${index + 1}`,
					size: randomInt(64 * 1024, 3 * 1024 * 1024),
				},
			] :
			[];
		const links = index === 0 ? [`https://example.com/raid-drill/${drillId.toLowerCase()}`] : [];

		return {
			attachmentsJson: serializeJson(attachments),
			channelId,
			content,
			contentHash: hashText(content),
			createdAt: new Date(now - ((messageCount - index) * 1000)),
			deletedAt: config.actionDelete ? new Date(now) : null,
			embedsJson: serializeJson([]),
			guildId: guild.id,
			id: index + 1,
			incidentId: drillId,
			linksJson: serializeJson(links),
			messageId: `drill-message-${index + 1}`,
			userId,
		};
	});
}

function buildDrillDetails(guild, config) {
	const drillId = buildDrillIncidentId();
	const triggerType = Math.random() < 0.5 ? `message_spam` : `join_spike`;
	const startedAt = new Date();
	const messageCount = triggerType === `message_spam` ?
		randomInt(config.messageSpamCount, config.messageSpamCount + 4) :
		0;
	const uniqueContentCount = triggerType === `message_spam` ?
		randomInt(1, Math.min(messageCount, 3)) :
		0;
	const attachmentCount = triggerType === `message_spam` ?
		randomInt(0, Math.min(messageCount, 2)) :
		0;
	const userCount = triggerType === `join_spike` ?
		randomInt(config.joinSpikeCount, config.joinSpikeCount + 5) :
		1;
	const messages = triggerType === `message_spam` ?
		buildDrillMessageRecords(guild, config, drillId, messageCount, uniqueContentCount, attachmentCount) :
		[];
	const files = Array.from({ length: attachmentCount }, (_, index) => ({
		attachmentId: `drill-attachment-${index + 1}`,
		filename: `drill-evidence-${index + 1}.png`,
		guildId: guild.id,
		id: index + 1,
		incidentId: drillId,
		messageId: `drill-message-${index + 1}`,
		seenCount: 1,
		size: randomInt(64 * 1024, 3 * 1024 * 1024),
	}));
	const summary = triggerType === `message_spam` ?
		{
			actionFailures: 0,
			archivedFiles: files.length,
			attachmentCount,
			deletedMessages: config.actionDelete ? messageCount : 0,
			messageCount,
			uniqueContentCount,
		} :
		{
			actionFailures: 0,
			userCount,
		};

	return {
		files,
		incident: {
			guildId: guild.id,
			id: drillId,
			startedAt,
			status: `drill`,
			summary: serializeJson(summary),
			triggerType,
		},
		messages,
		summary,
		users: Array.from({ length: userCount }, (_, index) => ({
			actionError: serializeJson([]),
			actionTaken: serializeJson([]),
			displayName: `Drill User ${index + 1}`,
			guildId: guild.id,
			id: index + 1,
			incidentId: drillId,
			joinedAt: triggerType === `join_spike` ? new Date(startedAt.getTime() - (index * 1000)) : null,
			userId: `drill-user-${index + 1}`,
			username: `drill-user-${index + 1}`,
		})),
	};
}

function buildDrillReportEmbed(details) {
	return buildIncidentReportEmbed(details)
		.setTitle(`Raid Drill Report #${details.incident.id}`)
		.setDescription(`Dry-run post-incident summary for ${formatTriggerType(details.incident.triggerType)}.`)
		.setFooter({ text: `Drill only. No roles, timeouts, deletions, pings, or database incidents were created.` });
}

async function buildRaidDrill(guild) {
	const config = await getRaidConfig(guild.id);
	const audit = await auditRaidConfiguration(guild, config);
	const details = buildDrillDetails(guild, config);
	const alertChannel = await fetchChannel(guild, config.alertChannelId);
	const reportChannel = await fetchChannel(guild, config.reportChannelId);

	if (!alertChannel || !canSendToChannel(guild, alertChannel)) {
		return {
			audit,
			config,
			ok: false,
			reason: `Alert channel is unavailable or not writable.`,
		};
	}

	if (!reportChannel || !canSendToChannel(guild, reportChannel)) {
		return {
			audit,
			config,
			ok: false,
			reason: `Report channel is unavailable or not writable.`,
		};
	}

	const alertContent = config.moderatorRoleId ? `<@&${config.moderatorRoleId}>` : null;
	const alertMessage = await alertChannel.send({
		allowedMentions: { parse: [] },
		content: alertContent,
		embeds: [buildRaidAlertEmbed(details.incident, config, details.summary, { drill: true })],
	});
	const reportMessage = await reportChannel.send({
		allowedMentions: { parse: [] },
		embeds: [buildDrillReportEmbed(details)],
	});

	return {
		audit,
		config,
		alertMessage,
		details,
		ok: true,
		reportMessage,
	};
}

module.exports = {
	buildRaidDrill,
};
