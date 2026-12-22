// Raid incident evidence capture, bounded attachment archiving, and report posting.
const {
	AttachmentBuilder,
	EmbedBuilder,
} = require(`discord.js`);
const { Buffer } = require(`node:buffer`);
const crypto = require(`node:crypto`);
const fs = require(`node:fs`);
const path = require(`node:path`);
// Read dbObjects dynamically so test fixtures that reload the registry share the live models.
function getDbObjects() {
	return require(`../../database/dbObjects.js`);
}
const { warn } = require(`../writeLog.js`);
const {
	ARCHIVE_FETCH_TIMEOUT_MS,
	EVIDENCE_CONTENT_CHUNK_COUNT,
	EVIDENCE_CONTENT_CHUNK_LENGTH,
	EVIDENCE_RETENTION_MS,
	MAX_ARCHIVE_ATTACHMENT_BYTES,
	MAX_EVIDENCE_FILES_PER_MESSAGE,
	MAX_EVIDENCE_MESSAGES,
	MAX_INCIDENT_ARCHIVE_BYTES,
	MAX_TOTAL_EVIDENCE_BYTES,
	RAID_COLOR,
	RAID_OK_COLOR,
	RAID_WARN_COLOR,
	canAttachFilesToChannel,
	canSendToChannel,
	evidenceRoot,
	fetchChannel,
	formatTriggerType,
	formatYesNo,
	getEvidenceDirectory,
	hashText,
	parseJson,
	sanitizeFilename,
	serializeJson,
	trimForDiscord,
} = require(`./config.js`);

function extractLinks(content) {
	if (!content) {
		return [];
	}

	return [...content.matchAll(/https?:\/\/[^\s<>()]+/giu)]
		.map(match => match[0])
		.slice(0, 20);
}

function summarizeEmbed(embed) {
	return {
		title: embed.title || null,
		description: embed.description ? trimForDiscord(embed.description, 500) : null,
		url: embed.url || null,
		type: embed.type || null,
		author: embed.author?.name || null,
		provider: embed.provider?.name || null,
		imageUrl: embed.image?.url || null,
		thumbnailUrl: embed.thumbnail?.url || null,
		videoUrl: embed.video?.url || null,
		fields: embed.fields?.slice(0, 5).map(field => ({
			name: field.name,
			value: trimForDiscord(field.value, 300),
		})) || [],
	};
}

function summarizeAttachment(attachment) {
	return {
		id: attachment.id,
		filename: attachment.name,
		contentType: attachment.contentType || null,
		size: attachment.size || 0,
		url: attachment.url,
		proxyUrl: attachment.proxyURL || null,
		height: attachment.height || null,
		width: attachment.width || null,
	};
}

function getTriggeringUserId(message, metadata = null) {
	return metadata?.user?.id || message.author?.id || null;
}

function getTriggeringUser(message, metadata = null) {
	return metadata?.user || message.author || null;
}

function getDisplayName(message, userId, user = null) {
	const member = userId ? message.guild.members.cache.get(userId) : null;

	return member?.displayName ||
		user?.globalName ||
		user?.displayName ||
		user?.username ||
		userId ||
		null;
}

function buildMessageFingerprint(entry) {
	const content = entry.content?.trim().toLowerCase() || ``;
	// Different uploads may share a filename and byte count. Keep their Discord
	// attachment identities in the evidence key without downloading in this path.
	const attachments = entry.attachments.map(attachment =>
		`${attachment.id || attachment.url || ``}:${attachment.filename}:${attachment.size}`).join(`|`);
	const embeds = entry.embeds.map(embed => `${embed.title || ``}:${embed.url || embed.imageUrl || embed.videoUrl || ``}`).join(`|`);

	return [content, attachments, embeds].filter(Boolean).join(`\n`);
}

function buildMessageEvidence(message, metadata = null) {
	if (!message.guild || !message.channel || message.system) {
		return null;
	}

	if (message.author?.bot && !metadata) {
		return null;
	}

	const userId = getTriggeringUserId(message, metadata);
	const user = getTriggeringUser(message, metadata);

	if (!userId) {
		return null;
	}

	const entry = {
		message,
		guildId: message.guild.id,
		messageId: message.id,
		channelId: message.channel.id,
		userId,
		displayName: getDisplayName(message, userId, user),
		username: user?.tag || user?.username || null,
		content: message.content || null,
		attachments: [...message.attachments.values()].map(summarizeAttachment),
		embeds: message.embeds.map(summarizeEmbed),
		links: extractLinks(message.content),
		createdAt: message.createdAt || new Date(),
		metadata: metadata ?
			{
				applicationId: message.applicationId || message.author?.id || null,
				commandName: message.interaction?.commandName || null,
				interactionId: metadata.id || null,
			} :
			null,
	};

	entry.contentHash = hashText(buildMessageFingerprint(entry));
	return entry;
}

function getUserLabel(user) {
	const tag = user.username || user.displayName || user.userId;

	return `${tag} (${user.userId})`;
}

async function fileExistsAsync(filePath) {
	try {
		await fs.promises.access(filePath);
		return true;
	} catch {
		return false;
	}
}

async function getDirectorySizeBytes(directoryPath) {
	let total = 0;

	try {
		const entries = await fs.promises.readdir(directoryPath, { withFileTypes: true });
		for (const entry of entries) {
			const fullPath = path.join(directoryPath, entry.name);
			if (entry.isDirectory()) {
				total += await getDirectorySizeBytes(fullPath);
			} else if (entry.isFile()) {
				const stats = await fs.promises.stat(fullPath).catch(() => null);
				total += stats?.size || 0;
			}
		}
	} catch {
		return 0;
	}

	return total;
}

async function downloadBoundedBuffer(url, maxBytes) {
	const response = await fetch(url, {
		signal: globalThis.AbortSignal.timeout(ARCHIVE_FETCH_TIMEOUT_MS),
	});

	if (!response.ok) {
		throw new Error(`HTTP ${response.status} while downloading attachment`);
	}

	const declaredLength = Number(response.headers?.get?.(`content-length`) || 0);
	if (declaredLength > maxBytes) {
		await response.body?.cancel?.().catch(() => null);
		return null;
	}

	if (!response.body?.getReader) {
		const buffer = Buffer.from(await response.arrayBuffer());
		return buffer.length <= maxBytes ? buffer : null;
	}

	const reader = response.body.getReader();
	const chunks = [];
	let receivedBytes = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}

			receivedBytes += value.byteLength;
			if (receivedBytes > maxBytes) {
				await reader.cancel().catch(() => null);
				return null;
			}

			chunks.push(Buffer.from(value));
		}
	} finally {
		reader.releaseLock?.();
	}

	return Buffer.concat(chunks, receivedBytes);
}

async function pruneOldRaidEvidence(now = Date.now()) {
	if (!await fileExistsAsync(evidenceRoot)) {
		return 0;
	}

	let removed = 0;
	const cutoff = now - EVIDENCE_RETENTION_MS;
	const guildEntries = await fs.promises.readdir(evidenceRoot, { withFileTypes: true }).catch(() => []);

	for (const guildEntry of guildEntries) {
		if (!guildEntry.isDirectory()) {
			continue;
		}
		const guildDir = path.join(evidenceRoot, guildEntry.name);
		const incidentEntries = await fs.promises.readdir(guildDir, { withFileTypes: true }).catch(() => []);

		for (const incidentEntry of incidentEntries) {
			if (!incidentEntry.isDirectory()) {
				continue;
			}
			const incidentDir = path.join(guildDir, incidentEntry.name);
			const stats = await fs.promises.stat(incidentDir).catch(() => null);
			if (stats && stats.mtimeMs < cutoff) {
				await fs.promises.rm(incidentDir, { force: true, recursive: true }).catch(() => null);
				removed += 1;
			}
		}
	}

	return removed;
}

async function archiveAttachment(incident, entry, attachment) {
	const existingAttachmentRecord = await getDbObjects().RaidIncidentFiles.findOne({
		where: {
			incidentId: incident.id,
			messageId: entry.messageId,
			attachmentId: attachment.id,
		},
	});
	if (existingAttachmentRecord &&
		(!attachment.url || attachment.size > MAX_ARCHIVE_ATTACHMENT_BYTES ||
			(existingAttachmentRecord.localPath && await fileExistsAsync(existingAttachmentRecord.localPath)))) {
		return existingAttachmentRecord;
	}

	const incidentBytes = await getDirectorySizeBytes(getEvidenceDirectory(incident.guildId, incident.id));
	const totalBytes = incidentBytes < MAX_INCIDENT_ARCHIVE_BYTES ? await getDirectorySizeBytes(evidenceRoot) : MAX_TOTAL_EVIDENCE_BYTES;
	const remainingBudget = Math.min(
		MAX_ARCHIVE_ATTACHMENT_BYTES,
		MAX_INCIDENT_ARCHIVE_BYTES - incidentBytes,
		MAX_TOTAL_EVIDENCE_BYTES - totalBytes,
	);

	if (!attachment.url || attachment.size > MAX_ARCHIVE_ATTACHMENT_BYTES || remainingBudget <= 0 || attachment.size > remainingBudget) {
		return getDbObjects().RaidIncidentFiles.create({
			incidentId: incident.id,
			guildId: incident.guildId,
			messageId: entry.messageId,
			attachmentId: attachment.id,
			filename: attachment.filename || `attachment`,
			contentType: attachment.contentType,
			size: attachment.size || 0,
			hash: null,
			localPath: null,
			originalUrl: attachment.url,
			seenCount: 1,
		});
	}

	const buffer = await downloadBoundedBuffer(attachment.url, remainingBudget);
	if (!buffer) {
		return getDbObjects().RaidIncidentFiles.create({
			incidentId: incident.id,
			guildId: incident.guildId,
			messageId: entry.messageId,
			attachmentId: attachment.id,
			filename: attachment.filename || `attachment`,
			contentType: attachment.contentType,
			size: attachment.size || 0,
			hash: null,
			localPath: null,
			originalUrl: attachment.url,
			seenCount: 1,
		});
	}

	const hash = crypto.createHash(`sha256`).update(buffer).digest(`hex`);
	const existingFile = await getDbObjects().RaidIncidentFiles.findOne({
		where: {
			incidentId: incident.id,
			hash,
		},
	});
	let localPath = existingFile?.localPath;
	if (!localPath || !await fileExistsAsync(localPath)) {
		const directory = path.join(getEvidenceDirectory(incident.guildId, incident.id), `files`);
		await fs.promises.mkdir(directory, { recursive: true });
		const filename = `${hash.slice(0, 12)}-${sanitizeFilename(attachment.filename)}`;
		localPath = path.join(directory, filename);
		await fs.promises.writeFile(localPath, buffer);
		if (existingFile) {
			await existingFile.update({ localPath });
		}
	}
	if (existingAttachmentRecord) {
		await existingAttachmentRecord.update({ hash, localPath });
		return existingAttachmentRecord;
	}
	if (existingFile) {
		await existingFile.increment(`seenCount`);
	}

	// Reuse the bytes on disk, but keep one ledger row per message attachment so
	// every incident report can locate that message's archived evidence.
	return getDbObjects().RaidIncidentFiles.create({
		incidentId: incident.id,
		guildId: incident.guildId,
		messageId: entry.messageId,
		attachmentId: attachment.id,
		filename: attachment.filename || path.basename(localPath),
		contentType: attachment.contentType,
		size: attachment.size || buffer.length,
		hash,
		localPath,
		originalUrl: attachment.url,
		seenCount: 1,
	});
}

async function archiveMessageAttachments(incident, entry) {
	const archived = [];

	for (const attachment of entry.attachments) {
		try {
			archived.push(await archiveAttachment(incident, entry, attachment));
		} catch (err) {
			warn(`Failed to archive raid attachment ${attachment.id}: ${err.message}`, {
				meta: {
					guildId: incident.guildId,
					incidentId: incident.id,
					messageId: entry.messageId,
				},
				module: `raid`,
			});
		}
	}

	return archived;
}

async function recordIncidentMessage(incident, entry, deletedAt = null) {
	const [record] = await getDbObjects().RaidIncidentMessages.findOrCreate({
		defaults: {
			incidentId: incident.id,
			guildId: incident.guildId,
			messageId: entry.messageId,
			channelId: entry.channelId,
			userId: entry.userId,
			content: entry.content,
			contentHash: entry.contentHash,
			attachmentsJson: serializeJson(entry.attachments),
			embedsJson: serializeJson(entry.embeds),
			linksJson: serializeJson(entry.links),
			deletedAt,
			createdAt: entry.createdAt,
		},
		where: {
			incidentId: incident.id,
			messageId: entry.messageId,
		},
	});

	return record;
}

function summarizeMessageEntries(entries) {
	const uniqueContent = new Set(entries.map(entry => entry.contentHash).filter(Boolean));
	const attachmentCount = entries.reduce((total, entry) => total + entry.attachments.length, 0);
	const embedCount = entries.reduce((total, entry) => total + entry.embeds.length, 0);

	return {
		messageCount: entries.length,
		uniqueContentCount: uniqueContent.size,
		attachmentCount,
		embedCount,
	};
}

async function listRecentIncidents(guildId, limit = 10) {
	return getDbObjects().RaidIncidents.findAll({
		limit,
		order: [[`startedAt`, `DESC`]],
		raw: true,
		where: { guildId },
	});
}

async function getIncidentDetails(guildId, incidentId) {
	const incident = await getDbObjects().RaidIncidents.findOne({
		raw: true,
		where: {
			guildId,
			id: incidentId,
		},
	});

	if (!incident) {
		return null;
	}

	const [users, messages, files] = await Promise.all([
		getDbObjects().RaidIncidentUsers.findAll({
			order: [[`id`, `ASC`]],
			raw: true,
			where: { incidentId: incident.id },
		}),
		getDbObjects().RaidIncidentMessages.findAll({
			order: [[`createdAt`, `ASC`]],
			raw: true,
			where: { incidentId: incident.id },
		}),
		getDbObjects().RaidIncidentFiles.findAll({
			order: [[`id`, `ASC`]],
			raw: true,
			where: { incidentId: incident.id },
		}),
	]);

	return {
		incident,
		users,
		messages,
		files,
		summary: parseJson(incident.summary, {}),
	};
}

function buildIncidentEmbed(details) {
	const { incident, users, messages, files, summary } = details;
	const userLines = users.slice(0, 10).map(user => `- ${getUserLabel(user)}`);

	return new EmbedBuilder()
		.setColor(RAID_COLOR)
		.setTitle(`Raid Incident #${incident.id}`)
		.setDescription(formatTriggerType(incident.triggerType))
		.addFields(
			{ name: `Status`, value: incident.status, inline: true },
			{ name: `Started`, value: `<t:${Math.floor(new Date(incident.startedAt).getTime() / 1000)}:F>`, inline: true },
			{ name: `Users`, value: String(users.length || summary.userCount || 0), inline: true },
			{ name: `Messages`, value: String(messages.length || summary.messageCount || 0), inline: true },
			{ name: `Files`, value: String(files.length || summary.archivedFiles || 0), inline: true },
			{ name: `Deleted`, value: String(summary.deletedMessages || 0), inline: true },
			{ name: `Affected Users`, value: userLines.length ? trimForDiscord(userLines.join(`\n`)) : `None recorded`, inline: false },
		);
}

function getUniqueMessageSummaries(messages) {
	const seen = new Set();
	const summaries = [];

	for (const message of messages) {
		const attachments = parseJson(message.attachmentsJson, []);
		const links = parseJson(message.linksJson, []);
		const fingerprint = getMessageEvidenceFingerprint(message);

		if (seen.has(fingerprint)) {
			continue;
		}

		seen.add(fingerprint);
		summaries.push({
			content: message.content || `[No text content]`,
			attachmentCount: attachments.length,
			linkCount: links.length,
			channelId: message.channelId,
			messageId: message.messageId,
		});
	}

	return summaries;
}

function buildIncidentReportEmbed(details) {
	const { incident, users, messages, files, summary } = details;
	const uniqueMessages = getUniqueMessageSummaries(messages);
	const messageLines = uniqueMessages.slice(0, 5).map(message => {
		const extras = [
			message.attachmentCount ? `${message.attachmentCount} attachment(s)` : null,
			message.linkCount ? `${message.linkCount} link(s)` : null,
		].filter(Boolean).join(`, `);

		return trimForDiscord(`- ${message.content}${extras ? ` (${extras})` : ``}`, 300);
	});

	return new EmbedBuilder()
		.setColor(RAID_COLOR)
		.setTitle(`Raid Report #${incident.id}`)
		.setDescription(`Post-incident summary for ${formatTriggerType(incident.triggerType)}.`)
		.addFields(
			{ name: `Status`, value: incident.status, inline: true },
			{ name: `Started`, value: `<t:${Math.floor(new Date(incident.startedAt).getTime() / 1000)}:F>`, inline: true },
			{ name: `Users`, value: String(users.length || summary.userCount || 0), inline: true },
			{ name: `Messages`, value: String(messages.length || summary.messageCount || 0), inline: true },
			{ name: `Unique Message Types`, value: String(uniqueMessages.length), inline: true },
			{ name: `Archived Files`, value: String(files.length || summary.archivedFiles || 0), inline: true },
			{ name: `Sampled Unique Messages`, value: messageLines.length ? trimForDiscord(messageLines.join(`\n`)) : `No message evidence recorded.`, inline: false },
		)
		.setFooter({ text: `Duplicate spam is collapsed in this report, but individual evidence rows remain stored.` });
}

function getMessageEvidenceFingerprint(message) {
	const attachments = parseJson(message.attachmentsJson, []);
	const embeds = parseJson(message.embedsJson, []);

	// Recompute from stored metadata so older rows that used only filename and
	// size do not collapse two distinct uploads in later evidence reports.
	return hashText(buildMessageFingerprint({
		content: message.content,
		attachments,
		embeds,
	})) || message.messageId;
}

function getIncidentEvidenceGroups(messages) {
	const groups = [];
	const seen = new Map();

	for (const message of messages) {
		const fingerprint = getMessageEvidenceFingerprint(message);
		const parsedMessage = {
			...message,
			attachments: parseJson(message.attachmentsJson, []),
			embeds: parseJson(message.embedsJson, []),
			links: parseJson(message.linksJson, []),
		};
		let group = seen.get(fingerprint);

		if (!group) {
			group = {
				fingerprint,
				messages: [],
				representative: parsedMessage,
			};
			seen.set(fingerprint, group);
			groups.push(group);
		}

		group.messages.push(parsedMessage);
	}

	return groups;
}

function formatBytes(size) {
	const value = Number(size) || 0;

	if (value >= 1024 * 1024) {
		return `${(value / (1024 * 1024)).toFixed(1)} MB`;
	}

	if (value >= 1024) {
		return `${(value / 1024).toFixed(1)} KB`;
	}

	return `${value} B`;
}

function splitEvidenceContent(content) {
	const value = content || `[No text content]`;
	const chunks = [];
	let index = 0;

	while (index < value.length && chunks.length < EVIDENCE_CONTENT_CHUNK_COUNT) {
		chunks.push(value.slice(index, index + EVIDENCE_CONTENT_CHUNK_LENGTH));
		index += EVIDENCE_CONTENT_CHUNK_LENGTH;
	}

	if (!chunks.length) {
		chunks.push(`[No text content]`);
	}

	if (index < value.length) {
		const lastIndex = chunks.length - 1;
		chunks[lastIndex] = trimForDiscord(`${chunks[lastIndex]}\n[Content truncated]`, EVIDENCE_CONTENT_CHUNK_LENGTH);
	}

	return chunks;
}

function addEvidenceContentFields(embed, content) {
	const chunks = splitEvidenceContent(content);

	chunks.forEach((chunk, index) => {
		embed.addFields({
			name: index === 0 ? `Original Content` : `Original Content Continued`,
			value: chunk || `[Empty]`,
			inline: false,
		});
	});
}

function getIncidentFilesForMessage(files, messageId) {
	return files.filter(file => file.messageId === messageId);
}

function hasLocalEvidenceFile(file) {
	return file.localPath && fs.existsSync(file.localPath);
}

function buildEvidenceFileAttachments(files) {
	return files
		.filter(hasLocalEvidenceFile)
		.slice(0, MAX_EVIDENCE_FILES_PER_MESSAGE)
		.map(file => new AttachmentBuilder(file.localPath, {
			name: sanitizeFilename(file.filename),
		}));
}

function formatAttachmentEvidence(attachments, files, includeFiles) {
	if (!attachments.length && !files.length) {
		return `None`;
	}

	const filesByAttachmentId = new Map(files.map(file => [file.attachmentId, file]));
	const lines = attachments.map(attachment => {
		const archivedFile = filesByAttachmentId.get(attachment.id);
		const archivedLabel = archivedFile && hasLocalEvidenceFile(archivedFile) ?
			(includeFiles ? `attached` : `archived`) :
			`metadata only`;

		return `- ${attachment.filename || attachment.id || `attachment`} (${formatBytes(attachment.size)}) - ${archivedLabel}`;
	});
	const unmatchedFiles = files.filter(file => !attachments.some(attachment => attachment.id === file.attachmentId));

	for (const file of unmatchedFiles) {
		const archivedLabel = hasLocalEvidenceFile(file) ?
			(includeFiles ? `attached` : `archived`) :
			`metadata only`;

		lines.push(`- ${file.filename || file.attachmentId || `attachment`} (${formatBytes(file.size)}) - ${archivedLabel}`);
	}

	return trimForDiscord(lines.join(`\n`));
}

function formatStoredEmbeds(embeds) {
	if (!embeds.length) {
		return null;
	}

	const lines = embeds.map((embed, index) => {
		const parts = [
			embed.title ? `title: ${embed.title}` : null,
			embed.description ? `description: ${embed.description}` : null,
			embed.url ? `url: ${embed.url}` : null,
			embed.imageUrl ? `image: ${embed.imageUrl}` : null,
			embed.thumbnailUrl ? `thumbnail: ${embed.thumbnailUrl}` : null,
			embed.videoUrl ? `video: ${embed.videoUrl}` : null,
			embed.provider ? `provider: ${embed.provider}` : null,
		].filter(Boolean);

		return `- Embed ${index + 1}: ${parts.length ? parts.join(` | `) : embed.type || `stored embed`}`;
	});

	return trimForDiscord(lines.join(`\n`));
}

function buildIncidentEvidenceSummaryEmbed(details) {
	const embed = buildIncidentReportEmbed(details);

	return embed
		.setTitle(`Raid Evidence Summary #${details.incident.id}`)
		.setDescription(`Stored evidence summary for ${formatTriggerType(details.incident.triggerType)}.`);
}

function buildIncidentEvidenceHeaderEmbed(details, groups, options) {
	const { incident, messages, files, summary } = details;
	const limitedCount = Math.min(groups.length, options.limit);

	return new EmbedBuilder()
		.setColor(RAID_COLOR)
		.setTitle(`Raid Evidence #${incident.id}`)
		.setDescription(`Sensitive evidence reconstruction. Duplicate spam is collapsed to one post per unique message type.`)
		.addFields(
			{ name: `Mode`, value: options.mode, inline: true },
			{ name: `Messages Stored`, value: String(messages.length || summary.messageCount || 0), inline: true },
			{ name: `Unique Message Types`, value: String(groups.length), inline: true },
			{ name: `Posting`, value: `${limitedCount} of ${groups.length}`, inline: true },
			{ name: `Files`, value: `${files.length || summary.archivedFiles || 0} archived record(s)`, inline: true },
			{ name: `Include Files`, value: formatYesNo(options.includeFiles), inline: true },
		)
		.setFooter({ text: `Only locally archived files can be re-uploaded. Evidence is posted by Hachi, not the original sender.` });
}

function buildEvidenceMessageEmbed(details, group, index, total, files, includeFiles) {
	const message = group.representative;
	const started = Math.floor(new Date(message.createdAt).getTime() / 1000);
	const embedSummary = formatStoredEmbeds(message.embeds);
	const evidenceEmbed = new EmbedBuilder()
		.setColor(RAID_WARN_COLOR)
		.setTitle(`Raid Evidence #${details.incident.id} - Message Type ${index + 1}/${total}`)
		.setDescription(`Verbatim stored message evidence. This is a reconstruction posted by Hachi.`)
		.addFields(
			{ name: `Original User`, value: `<@${message.userId}> (${message.userId})`, inline: true },
			{ name: `Original Channel`, value: `<#${message.channelId}>`, inline: true },
			{ name: `Original Message ID`, value: message.messageId, inline: true },
			{ name: `Original Time`, value: `<t:${started}:F>`, inline: true },
			{ name: `Duplicate Count`, value: String(group.messages.length), inline: true },
			{ name: `Deleted`, value: message.deletedAt ? `Yes` : `No/unknown`, inline: true },
		);

	addEvidenceContentFields(evidenceEmbed, message.content);

	evidenceEmbed.addFields({
		name: `Attachments`,
		value: formatAttachmentEvidence(message.attachments, files, includeFiles),
		inline: false,
	});

	if (embedSummary) {
		evidenceEmbed.addFields({
			name: `Stored Embed Summary`,
			value: embedSummary,
			inline: false,
		});
	}

	return evidenceEmbed;
}

function buildEvidenceCompletionEmbed(details, stats) {
	const lines = [];

	if (stats.truncatedMessages > 0) {
		lines.push(`- ${stats.truncatedMessages} unique message type(s) were not posted because of the limit.`);
	}

	if (stats.skippedFiles > 0) {
		lines.push(`- ${stats.skippedFiles} archived file(s) were not attached because of Discord's per-message file limit.`);
	}

	if (stats.fileSendFailures > 0) {
		lines.push(`- ${stats.fileSendFailures} file attachment(s) failed to upload; the evidence embeds were still posted.`);
	}

	return new EmbedBuilder()
		.setColor(lines.length ? RAID_WARN_COLOR : RAID_OK_COLOR)
		.setTitle(`Raid Evidence Complete #${details.incident.id}`)
		.setDescription(lines.length ? lines.join(`\n`) : `All selected evidence entries were posted.`);
}

async function sendEvidencePayload(channel, payload, stats, fileCount = 0) {
	try {
		await channel.send(payload);
		stats.postedMessages += 1;
		stats.postedFiles += fileCount;
	} catch (err) {
		if (!fileCount) {
			throw err;
		}

		stats.fileSendFailures += fileCount;
		warn(`Failed to upload raid evidence files: ${err.message}`, { module: `raid` });

		await channel.send({
			...payload,
			files: [],
		});
		stats.postedMessages += 1;
	}
}

async function postIncidentEvidence(guild, config, incidentId, options = {}) {
	const details = await getIncidentDetails(guild.id, incidentId);

	if (!details) {
		return { ok: false, reason: `Incident not found.` };
	}

	const channel = await fetchChannel(guild, config.reportChannelId);

	if (!channel || !canSendToChannel(guild, channel)) {
		return { ok: false, reason: `Report channel is unavailable or not writable.` };
	}

	const mode = options.mode === `verbatim` ? `verbatim` : `summary`;
	const includeFiles = Boolean(options.includeFiles);
	const limit = Math.min(Math.max(Number(options.limit) || MAX_EVIDENCE_MESSAGES, 1), MAX_EVIDENCE_MESSAGES);

	if (mode === `verbatim` && includeFiles && !canAttachFilesToChannel(guild, channel)) {
		return { ok: false, reason: `Report channel does not allow Hachi to attach files.` };
	}

	if (mode === `summary`) {
		const message = await channel.send({
			allowedMentions: { parse: [] },
			embeds: [buildIncidentEvidenceSummaryEmbed(details)],
		});

		return {
			ok: true,
			message,
			mode,
			postedFiles: 0,
			postedMessages: 1,
			truncatedMessages: 0,
			uniqueMessages: getIncidentEvidenceGroups(details.messages).length,
		};
	}

	const groups = getIncidentEvidenceGroups(details.messages);

	if (!groups.length) {
		return { ok: false, reason: `Incident has no stored message evidence to post.` };
	}

	const selectedGroups = groups.slice(0, limit);
	const stats = {
		fileSendFailures: 0,
		mode,
		postedFiles: 0,
		postedMessages: 0,
		skippedFiles: 0,
		truncatedMessages: groups.length - selectedGroups.length,
		uniqueMessages: groups.length,
	};

	await sendEvidencePayload(channel, {
		allowedMentions: { parse: [] },
		embeds: [buildIncidentEvidenceHeaderEmbed(details, groups, { includeFiles, limit, mode })],
	}, stats);

	for (let index = 0; index < selectedGroups.length; index += 1) {
		const group = selectedGroups[index];
		const files = getIncidentFilesForMessage(details.files, group.representative.messageId);
		const attachments = includeFiles ? buildEvidenceFileAttachments(files) : [];
		const skippedFiles = includeFiles ?
			Math.max(files.filter(hasLocalEvidenceFile).length - attachments.length, 0) :
			0;

		stats.skippedFiles += skippedFiles;

		await sendEvidencePayload(channel, {
			allowedMentions: { parse: [] },
			embeds: [buildEvidenceMessageEmbed(details, group, index, selectedGroups.length, files, includeFiles)],
			files: attachments,
		}, stats, attachments.length);
	}

	await sendEvidencePayload(channel, {
		allowedMentions: { parse: [] },
		embeds: [buildEvidenceCompletionEmbed(details, stats)],
	}, stats);

	return {
		ok: true,
		...stats,
	};
}

async function postIncidentReport(guild, config, incidentId) {
	const details = await getIncidentDetails(guild.id, incidentId);

	if (!details) {
		return { ok: false, reason: `Incident not found.` };
	}

	const channel = await fetchChannel(guild, config.reportChannelId);

	if (!channel || !canSendToChannel(guild, channel)) {
		return { ok: false, reason: `Report channel is unavailable or not writable.` };
	}

	const message = await channel.send({
		allowedMentions: { parse: [] },
		embeds: [buildIncidentReportEmbed(details)],
	});

	return {
		ok: true,
		message,
	};
}

module.exports = {
	archiveMessageAttachments,
	buildIncidentEmbed,
	buildIncidentReportEmbed,
	buildMessageEvidence,
	getIncidentDetails,
	listRecentIncidents,
	postIncidentEvidence,
	postIncidentReport,
	pruneOldRaidEvidence,
	recordIncidentMessage,
	summarizeMessageEntries,
};
