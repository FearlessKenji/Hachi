// Birthday constants, date/URL parsing, embed/message builders, and read-only lookups.
const {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	EmbedBuilder,
	escapeMarkdown,
} = require(`discord.js`);
const { URL } = require(`node:url`);
const { DateTime } = require(`luxon`);
// Read dbObjects dynamically so test fixtures that reload the registry share the live models.
function getDbObjects() {
	return require(`../../database/dbObjects.js`);
}
const { warn } = require(`../writeLog.js`);

const UPCOMING_BIRTHDAY_DAYS = 14;
const IMMEDIATE_BIRTHDAY_REMINDER_DAYS = 2;
const BIRTHDAY_MEMBER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MEMBERSHIP_FETCH_BATCH_SIZE = 100;
const BIRTHDAY_BOARD_COLOR = 0xf0b83a;
const RECOCARDS_CREATE_URL = `https://recocards.com/create-card/HAPPY_BIRTHDAY`;
const CARD_URL_HOSTS = new Set([
	`recocards.com`,
	`www.recocards.com`,
]);
const MAX_PENDING_BOARD_WARNINGS = 200;
const IMMEDIATE_ANNOUNCEMENT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const MAX_IMMEDIATE_ANNOUNCEMENT_RECORDS = 1000;
const DISCORD_CONTENT_LIMIT = 2000;

function clampDiscordContent(text, fallbackSuffix = `\n…(truncated)`) {
	if (text.length <= DISCORD_CONTENT_LIMIT) {
		return text;
	}

	const allowed = Math.max(0, DISCORD_CONTENT_LIMIT - fallbackSuffix.length);
	return `${text.slice(0, allowed).trimEnd()}${fallbackSuffix}`;
}

const MONTHS = [
	`january`,
	`february`,
	`march`,
	`april`,
	`may`,
	`june`,
	`july`,
	`august`,
	`september`,
	`october`,
	`november`,
	`december`,
];

const MONTH_ALIASES = new Map(
	MONTHS.flatMap((month, index) => [
		[month, index + 1],
		[month.slice(0, 3), index + 1],
	]),
);

function getMonthName(month) {
	return MONTHS[month - 1].replace(/^./, letter => letter.toUpperCase());
}

function stripOrdinal(value) {
	return value.replace(/\b(\d{1,2})(st|nd|rd|th)\b/gi, `$1`);
}

function isValidBirthday(month, day) {
	if (!Number.isInteger(month) || !Number.isInteger(day)) {
		return false;
	}

	if (month < 1 || month > 12 || day < 1) {
		return false;
	}

	// Use a known leap year for month-length validation so February 29 is accepted.
	// The scheduler later maps leap-day birthdays onto February 28 during non-leap years.
	const daysInMonth = DateTime.local(2024, month).daysInMonth;

	return day <= daysInMonth;
}

function parseBirthdayDate(input) {
	const value = stripOrdinal(input.trim().toLowerCase()).replace(/,/g, ``);
	let match = value.match(/^(\d{1,2})\s*[/-]\s*(\d{1,2})$/);

	if (match) {
		const month = Number.parseInt(match[1], 10);
		const day = Number.parseInt(match[2], 10);

		if (isValidBirthday(month, day)) {
			return { month, day };
		}

		return null;
	}

	match = value.match(/^([a-z]+)\s+(\d{1,2})$/);

	if (match) {
		const month = MONTH_ALIASES.get(match[1]);
		const day = Number.parseInt(match[2], 10);

		if (isValidBirthday(month, day)) {
			return { month, day };
		}
	}

	return null;
}

function parseMonth(input) {
	const value = input.trim().toLowerCase();

	if (/^\d{1,2}$/.test(value)) {
		const month = Number.parseInt(value, 10);

		return month >= 1 && month <= 12 ? month : null;
	}

	return MONTH_ALIASES.get(value) || null;
}

function parseHour(input) {
	const value = input.trim().toLowerCase().replace(/\s+/g, ``);

	if (value === `noon`) {
		return 12;
	}

	if (value === `midnight`) {
		return 0;
	}

	let match = value.match(/^(\d{1,2})(?::00)?(am|pm)$/);

	if (match) {
		let hour = Number.parseInt(match[1], 10);

		if (hour < 1 || hour > 12) {
			return null;
		}

		if (match[2] === `am`) {
			hour = hour === 12 ? 0 : hour;
		} else {
			hour = hour === 12 ? 12 : hour + 12;
		}

		return hour;
	}

	match = value.match(/^(\d{1,2})$/);

	if (match) {
		const hour = Number.parseInt(match[1], 10);

		return hour >= 0 && hour <= 23 ? hour : null;
	}

	return null;
}

function normalizeRecoCardsUrl(input, pathPrefix) {
	const value = input.trim();

	let parsed;

	try {
		parsed = new URL(value);
	} catch {
		return null;
	}

	if (parsed.protocol !== `https:` || !CARD_URL_HOSTS.has(parsed.hostname.toLowerCase())) {
		return null;
	}

	if (!parsed.pathname.startsWith(pathPrefix)) {
		return null;
	}

	parsed.hash = ``;

	return parsed.toString();
}

function normalizeBirthdayCardUrl(input) {
	return normalizeRecoCardsUrl(input, `/board/`);
}

function deriveBirthdayDeliveryUrl(input) {
	const normalizedUrl = normalizeBirthdayCardUrl(input);

	if (!normalizedUrl) {
		return null;
	}

	const parsed = new URL(normalizedUrl);

	parsed.pathname = parsed.pathname.replace(/^\/board\//u, `/view/b/`);

	return parsed.toString();
}

function isValidTimezone(timezone) {
	return DateTime.now().setZone(timezone).isValid;
}

function formatBirthday(month, day) {
	return `${getMonthName(month)} ${day}`;
}

function formatMemberList(userIds, displayNamesByUserId = null, pingUserIds = null) {
	const formatOne = userId => {
		const shouldPing = !pingUserIds || pingUserIds.has(userId);
		if (!shouldPing && displayNamesByUserId?.has(userId)) {
			return escapeMarkdown(displayNamesByUserId.get(userId));
		}
		if (displayNamesByUserId?.has(userId) && !pingUserIds) {
			return escapeMarkdown(displayNamesByUserId.get(userId));
		}
		return `<@${userId}>`;
	};

	if (userIds.length === 1) {
		return formatOne(userIds[0]);
	}

	if (userIds.length === 2) {
		return `${formatOne(userIds[0])} and ${formatOne(userIds[1])}`;
	}

	return `${userIds.slice(0, -1).map(formatOne).join(`, `)}, and ${formatOne(userIds[userIds.length - 1])}`;
}

function getAdjustedBirthdayDate(now, month, day) {
	// When a stored birthday is February 29, non-leap years need a real calendar date
	// for reminder matching. This bot celebrates those birthdays on February 28.
	if (month === 2 && day === 29 && !DateTime.local(now.year, 2, 29).isValid) {
		return DateTime.fromObject({ day: 28, month: 2, year: now.year }, { zone: now.zoneName });
	}

	return DateTime.fromObject({ day, month, year: now.year }, { zone: now.zoneName });
}

function getBirthdayDateForYear(timezone, year, month, day) {
	const anchor = DateTime.fromObject({ day: 1, month: 1, year }, { zone: timezone });

	return getAdjustedBirthdayDate(anchor, month, day).startOf(`day`);
}

function getNextBirthdayDate(now, birthday) {
	const today = now.startOf(`day`);
	let nextBirthday = getBirthdayDateForYear(now.zoneName, now.year, birthday.month, birthday.day);

	if (nextBirthday < today) {
		nextBirthday = getBirthdayDateForYear(now.zoneName, now.year + 1, birthday.month, birthday.day);
	}

	return nextBirthday;
}

function groupBirthdaysByDay(birthdays) {
	const groups = new Map();

	for (const birthday of birthdays) {
		const key = `${birthday.month}-${birthday.day}`;

		if (!groups.has(key)) {
			groups.set(key, {
				day: birthday.day,
				month: birthday.month,
				userIds: [],
			});
		}

		groups.get(key).userIds.push(birthday.userId);
	}

	return [...groups.values()].sort((earlierBirthday, laterBirthday) =>
		earlierBirthday.month - laterBirthday.month || earlierBirthday.day - laterBirthday.day);
}

async function fetchBirthdaysForDate(guildId, target) {
	const rows = await getDbObjects().BirthdayUsers.findAll({
		order: [[`day`, `ASC`], [`userId`, `ASC`]],
		raw: true,
		where: {
			guildId,
			leftAt: null,
			month: target.month,
			day: target.day,
		},
	});

	if (target.month === 2 && target.day === 28 && !DateTime.local(target.year, 2, 29).isValid) {
		// The direct February 28 query does not find stored February 29 rows, so merge
		// them into the result only in non-leap years.
		const leapRows = await getDbObjects().BirthdayUsers.findAll({
			order: [[`day`, `ASC`], [`userId`, `ASC`]],
			raw: true,
			where: {
				guildId,
				leftAt: null,
				month: 2,
				day: 29,
			},
		});

		return [...rows, ...leapRows];
	}

	return rows;
}

function buildUpcomingReminderContent(config, entries, displayNamesByUserId = null) {
	const roleMention = config.weekRoleId ? `<@&${config.weekRoleId}> ` : ``;
	const namesByUserId = displayNamesByUserId ? new Map(displayNamesByUserId) : new Map();
	for (const entry of entries) {
		if (entry.displayName && !namesByUserId.has(entry.userId)) {
			namesByUserId.set(entry.userId, entry.displayName);
		}
	}
	const groups = groupBirthdaysByDay(entries);
	const lines = groups.map(group => {
		const daysAway = entries.find(entry => entry.month === group.month && entry.day === group.day).daysAway;

		return `${formatBirthday(group.month, group.day)} (${formatDaysAway(daysAway)}): ${formatMemberList(group.userIds, namesByUserId)}`;
	});

	return clampDiscordContent(`${roleMention}Upcoming birthday${groups.length === 1 ? `` : `s`}:\n${lines.join(`\n`)}`);
}

function buildCreateCardButton() {
	return new ActionRowBuilder().addComponents(
		new ButtonBuilder()
			.setLabel(`Create a Card`)
			.setStyle(ButtonStyle.Link)
			.setURL(RECOCARDS_CREATE_URL),
	);
}

function formatDaysAway(daysAway) {
	if (daysAway === 0) {
		return `today`;
	}

	if (daysAway === 1) {
		return `tomorrow`;
	}

	return `in ${daysAway} days`;
}

function truncateFieldValue(value) {
	if (value.length <= 1000) {
		return value;
	}

	return `${value.slice(0, 997)}...`;
}

async function fetchMemberDisplay(guild, userId) {
	const member = guild.members.cache.get(userId) || await guild.members.fetch(userId).catch(() => null);

	return {
		displayName: member?.displayName || member?.user?.username || userId,
		mention: `<@${userId}>`,
	};
}

async function getUpcomingBirthdayEntries(guild, config, options = {}) {
	const timezone = config.timezone || `UTC`;
	const now = options.now || DateTime.now().setZone(timezone);
	const days = options.days ?? UPCOMING_BIRTHDAY_DAYS;
	const today = now.startOf(`day`);
	const cutoff = today.plus({ days });
	const birthdays = await getDbObjects().BirthdayUsers.findAll({
		order: [[`month`, `ASC`], [`day`, `ASC`], [`userId`, `ASC`]],
		raw: true,
		where: {
			guildId: config.guildId,
			leftAt: null,
		},
	});

	const entries = birthdays
		.map(birthday => {
			const date = getNextBirthdayDate(now, birthday);
			const daysAway = Math.floor(date.diff(today, `days`).days);

			return {
				...birthday,
				date,
				daysAway,
				year: date.year,
			};
		})
		.filter(entry => entry.date <= cutoff)
		.sort((left, right) => left.date.toMillis() - right.date.toMillis() || left.userId.localeCompare(right.userId));

	if (!entries.length) {
		return [];
	}

	const years = [...new Set(entries.map(entry => entry.year))];
	const cards = await getDbObjects().BirthdayCards.findAll({
		raw: true,
		where: {
			userId: entries.map(entry => entry.userId),
			year: years,
		},
	});
	const cardByUserYear = new Map(cards.map(card => [`${card.userId}:${card.year}`, card]));

	return Promise.all(entries.map(async entry => {
		const display = await fetchMemberDisplay(guild, entry.userId);

		return {
			...entry,
			...display,
			card: cardByUserYear.get(`${entry.userId}:${entry.year}`) || null,
		};
	}));
}

function formatBoardEntry(entry) {
	const dateLabel = entry.daysAway === 0 ?
		`Today` :
		`${entry.date.toFormat(`MMM d`)} (${formatDaysAway(entry.daysAway)})`;
	const cardStatus = entry.daysAway > 0 ? ` ${entry.card ? `(has card)` : `(no card set)`}` : ``;
	// Non-pinging embeds are not populated in Discord's message.mentions payload,
	// so raw <@id> mentions often show as snowflakes on Discord mobile.
	const displayLabel = entry.displayName ?
		escapeMarkdown(entry.displayName) :
		entry.mention;

	return `**${dateLabel}** - ${displayLabel}${cardStatus}`;
}

function buildBirthdayBoardEmbed(guild, now, entries) {
	const todayEntries = entries.filter(entry => entry.daysAway === 0);
	const upcomingEntries = entries.filter(entry => entry.daysAway > 0);
	const hasUpcomingCard = upcomingEntries.some(entry => entry.card);
	const hasUncardedUpcoming = upcomingEntries.some(entry => !entry.card);
	const todayText = todayEntries.length ?
		todayEntries.map(formatBoardEntry).join(`\n`) :
		`No birthdays today.`;
	const upcomingText = upcomingEntries.length ?
		upcomingEntries.map(formatBoardEntry).join(`\n`) :
		`No upcoming birthdays.`;
	let description = `Use the buttons below to add or update your birthday.`;
	if (hasUpcomingCard && hasUncardedUpcoming) {
		description = `Use the buttons below to update your birthday, sign a card, or create and attach a card for an upcoming birthday.`;
	} else if (hasUpcomingCard) {
		description = `Use the buttons below to update your birthday or sign an upcoming card.`;
	} else if (hasUncardedUpcoming) {
		description = `Use the buttons below to update your birthday or create and attach a card for an upcoming birthday.`;
	}

	return new EmbedBuilder()
		.setColor(BIRTHDAY_BOARD_COLOR)
		.setTitle(`Birthday Board`)
		.setDescription(description)
		.addFields(
			{ name: `Today`, value: truncateFieldValue(todayText) },
			{ name: `Next Two Weeks`, value: truncateFieldValue(upcomingText) },
		)
		.setFooter({
			text: `${guild.name} - Updated ${now.toFormat(`MMM d, h:mm a ZZZZ`)}`,
		});
}

function buildBirthdayPanelComponents(config, entries = []) {
	const upcomingEntries = entries.filter(entry => entry.daysAway > 0);
	const hasUpcomingCard = upcomingEntries.some(entry => entry.card);
	const hasUncardedUpcoming = upcomingEntries.some(entry => !entry.card);
	const buttons = [
		new ButtonBuilder()
			.setCustomId(`birthday:panel:set`)
			.setLabel(`Set / Update Your Birthday`)
			.setStyle(ButtonStyle.Primary),
	];

	if (hasUpcomingCard) {
		buttons.push(
			new ButtonBuilder()
				.setCustomId(`birthday:panel:sign`)
				.setLabel(`Sign Upcoming Card`)
				.setStyle(ButtonStyle.Secondary),
		);
	}

	if (hasUncardedUpcoming) {
		buttons.push(
			new ButtonBuilder()
				.setLabel(`Create a Card`)
				.setStyle(ButtonStyle.Link)
				.setURL(RECOCARDS_CREATE_URL),
			new ButtonBuilder()
				.setCustomId(`birthday:panel:setCard`)
				.setLabel(`Set Upcoming Card`)
				.setStyle(ButtonStyle.Secondary),
		);
	}

	if (config.dayRoleId) {
		buttons.push(
			new ButtonBuilder()
				.setCustomId(`birthday:panel:toggleDayRole`)
				.setLabel(`Toggle Birthday Pings`)
				.setStyle(ButtonStyle.Secondary),
		);
	}

	return new ActionRowBuilder().addComponents(buttons);
}

async function buildBirthdayBoardPayload(guild, config, options = {}) {
	const now = options.now || DateTime.now().setZone(config.timezone || `UTC`);
	const entries = options.entries || await getUpcomingBirthdayEntries(guild, config, {
		days: options.days ?? UPCOMING_BIRTHDAY_DAYS,
		now,
	});

	return {
		allowedMentions: { parse: [] },
		components: [buildBirthdayPanelComponents(config, entries)],
		embeds: [buildBirthdayBoardEmbed(guild, now, entries)],
	};
}

async function fetchBirthdayCardsForUsers(year, userIds) {
	if (!userIds.length) {
		return new Map();
	}

	const cards = await getDbObjects().BirthdayCards.findAll({
		where: {
			userId: userIds,
			year,
		},
	});

	return new Map(cards.map(card => [card.userId, card]));
}

function buildDayContent(config, birthdays, cardsByUserId = new Map(), { displayNamesByUserId = null, notifyingUserIds = null } = {}) {
	const roleMention = config.dayRoleId ? `<@&${config.dayRoleId}> ` : ``;
	const userIds = birthdays.map(birthday => birthday.userId);
	const pingSet = notifyingUserIds ? new Set(notifyingUserIds) : null;
	const labelForUser = userId => {
		if (pingSet && !pingSet.has(userId) && displayNamesByUserId?.has(userId)) {
			return escapeMarkdown(displayNamesByUserId.get(userId));
		}
		return `<@${userId}>`;
	};
	const deliveryLines = birthdays
		.map(birthday => {
			const card = cardsByUserId.get(birthday.userId);

			const deliveryUrl = card?.deliveryUrl || (card?.url && deriveBirthdayDeliveryUrl(card.url));

			return deliveryUrl ? `${labelForUser(birthday.userId)}: ${deliveryUrl}` : null;
		})
		.filter(Boolean);
	const deliveryText = deliveryLines.length ? `\n\nBirthday card${deliveryLines.length === 1 ? `` : `s`}:\n${deliveryLines.join(`\n`)}` : ``;

	return clampDiscordContent(`${roleMention}Happy birthday to ${formatMemberList(userIds, displayNamesByUserId, pingSet)}!${deliveryText}`);
}

function getBirthdayNotificationUserIds(birthdays, cardsByUserId, guildId) {
	return birthdays
		.filter(birthday => {
			const card = cardsByUserId.get(birthday.userId);

			return !card || (!card.notificationDeliveredAt && card.deliveryGuildId === guildId);
		})
		.map(birthday => birthday.userId);
}

function getBirthdayChannelId(config, purpose) {
	if (purpose === `board`) {
		return config.boardChannelId || config.channelId;
	}

	if (purpose === `week`) {
		return config.weekChannelId || config.boardChannelId || config.channelId;
	}

	if (purpose === `day`) {
		return config.dayChannelId || config.boardChannelId || config.channelId;
	}

	return config.channelId;
}

async function getBirthdayGuild(client, guildId) {
	const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);

	if (!guild) {
		warn(`Skipping birthday post for unavailable guild ${guildId}`);
		return null;
	}

	return guild;
}

async function sendBirthdayMessage(client, config, channelId, payload) {
	if (!channelId) {
		return false;
	}

	const guild = await getBirthdayGuild(client, config.guildId);

	if (!guild) {
		return false;
	}

	const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);

	if (!channel?.send) {
		warn(`Skipping birthday post for guild ${config.guildId}; channel ${channelId} is unavailable`);
		return false;
	}

	await channel.send(payload);
	return true;
}

function getPendingUpcomingBirthdayEntries(birthdays, now, maxDays = UPCOMING_BIRTHDAY_DAYS) {
	const today = now.startOf(`day`);

	return birthdays
		.map(birthday => {
			const date = getNextBirthdayDate(now, birthday);
			const daysAway = Math.floor(date.diff(today, `days`).days);

			return { ...birthday, date, daysAway };
		})
		.filter(entry =>
			entry.daysAway > 0 &&
			entry.daysAway <= maxDays &&
			entry.lastUpcomingReminderDate !== entry.date.toISODate(),
		)
		.sort((left, right) => left.date.toMillis() - right.date.toMillis() || left.userId.localeCompare(right.userId));
}

function getNewBirthdayAnnouncementAction(daysAway, currentHour, postingHour) {
	if (daysAway === 0 && currentHour >= postingHour) {
		return `birthday`;
	}

	if (daysAway > 0 && daysAway <= IMMEDIATE_BIRTHDAY_REMINDER_DAYS) {
		return `upcoming`;
	}

	return null;
}

module.exports = {
	BIRTHDAY_MEMBER_RETENTION_MS,
	IMMEDIATE_ANNOUNCEMENT_COOLDOWN_MS,
	IMMEDIATE_BIRTHDAY_REMINDER_DAYS,
	MAX_IMMEDIATE_ANNOUNCEMENT_RECORDS,
	MAX_PENDING_BOARD_WARNINGS,
	MEMBERSHIP_FETCH_BATCH_SIZE,
	UPCOMING_BIRTHDAY_DAYS,
	buildBirthdayBoardPayload,
	buildBirthdayPanelComponents,
	buildCreateCardButton,
	buildDayContent,
	buildUpcomingReminderContent,
	deriveBirthdayDeliveryUrl,
	fetchBirthdayCardsForUsers,
	fetchBirthdaysForDate,
	fetchMemberDisplay,
	formatBirthday,
	formatBoardEntry,
	formatDaysAway,
	getBirthdayChannelId,
	getBirthdayDateForYear,
	getBirthdayGuild,
	getBirthdayNotificationUserIds,
	getMonthName,
	getNewBirthdayAnnouncementAction,
	getNextBirthdayDate,
	getPendingUpcomingBirthdayEntries,
	getUpcomingBirthdayEntries,
	isValidTimezone,
	normalizeBirthdayCardUrl,
	parseBirthdayDate,
	parseHour,
	parseMonth,
	sendBirthdayMessage,
};
