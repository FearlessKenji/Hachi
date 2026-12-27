// /links manages per-guild link rewriting, link-fixing whitelists, and Discord AutoMod domain blocking.
const {
	EmbedBuilder,
	InteractionContextType,
	MessageFlags,
	PermissionFlagsBits,
	SlashCommandBuilder,
} = require(`discord.js`);
const { LinkBlockRules, LinkConfigs, LinkFixRules, LinkFixWhitelists, Servers } = require(`../../../database/dbObjects.js`);
const {
	expandAffiliateDomains,
	MAX_BLOCKED_DOMAIN_LENGTH,
	MAX_BLOCKED_DOMAINS,
	reconcileBlockDomains,
	syncBlockRule,
} = require(`../../../utils/linkBlocking.js`);
const { normalizeDomain, normalizeWhitelistUrl, RECOMMENDED_FIX_RULES } = require(`../../../utils/socialLinks.js`);
const { requireManageServer, sendEphemeralNotice } = require(`../../../utils/commandPermissions.js`);

const COLOR = 0xffb020;
const EMBED_DESCRIPTION_LIMIT = 4096;

function clampEmbedDescription(text) {
	if (text.length <= EMBED_DESCRIPTION_LIMIT) {
		return text;
	}
	const suffix = `\n…(truncated)`;
	return `${text.slice(0, EMBED_DESCRIPTION_LIMIT - suffix.length).trimEnd()}${suffix}`;
}

async function configFor(guildId) {
	await Servers.upsert({ guildId });
	const [config] = await LinkConfigs.findOrCreate({ where: { guildId } });
	return config;
}

function domainOption(option, name, description, maxLength = MAX_BLOCKED_DOMAIN_LENGTH) {
	return option.setName(name).setDescription(description).setRequired(true).setMaxLength(maxLength);
}

function addActionOption(option) {
	return option
		.setName(`action`)
		.setDescription(`Add or remove this whitelist entry.`)
		.setRequired(true)
		.addChoices(
			{ name: `Add`, value: `add` },
			{ name: `Remove`, value: `remove` },
		);
}

async function setEnabled(interaction, feature, enabled) {
	await interaction.deferReply({ flags: MessageFlags.Ephemeral });
	const config = await configFor(interaction.guild.id);
	if (feature === `block`) {
		const domains = await reconcileBlockDomains(interaction.guild.id);
		if (enabled && !domains.length) {
			throw new Error(`Add at least one blocked domain before enabling link blocking.`);
		}
		await syncBlockRule(interaction.guild, domains, enabled);
	} else {
		await config.update({ fixingEnabled: enabled });
	}
	await interaction.editReply({ content: `Link ${feature === `fix` ? `fixing` : `blocking`} is now **${enabled ? `enabled` : `disabled`}**.` });
}

async function reconcileAfterFixChange(interaction) {
	const config = await configFor(interaction.guild.id);
	const domains = await reconcileBlockDomains(interaction.guild.id);

	if (config.blockingEnabled) {
		await syncBlockRule(interaction.guild, domains, true);
	}
}

async function addFix(interaction) {
	await interaction.deferReply({ flags: MessageFlags.Ephemeral });
	const sourceDomain = normalizeDomain(interaction.options.getString(`source`, true));
	const targetDomain = normalizeDomain(interaction.options.getString(`replacement`, true));
	if (!sourceDomain || !targetDomain) {
		throw new Error(`Source and replacement must be plain domain names.`);
	}
	if (sourceDomain === targetDomain) {
		throw new Error(`Source and replacement domains must be different.`);
	}

	await Servers.upsert({ guildId: interaction.guild.id });
	const existing = await LinkFixRules.findOne({
		raw: true,
		where: { guildId: interaction.guild.id, sourceDomain },
	});
	await LinkFixRules.upsert({ guildId: interaction.guild.id, sourceDomain, targetDomain, createdBy: interaction.user.id, createdAt: new Date() });

	try {
		await reconcileAfterFixChange(interaction);
	} catch (err) {
		// Restore prior mapping if AutoMod reconciliation rejects the expanded domain set.
		if (existing) {
			await LinkFixRules.upsert(existing);
		} else {
			await LinkFixRules.destroy({ where: { guildId: interaction.guild.id, sourceDomain } });
		}
		await reconcileBlockDomains(interaction.guild.id).catch(() => null);
		throw err;
	}

	const facebookWarning = sourceDomain === `facebook.com` || sourceDomain.endsWith(`.facebook.com`) ?
		`\n\n⚠️ Facebook share links may disclose the sharer's profile identity. This mapping is not considered privacy-safe.` :
		``;
	await interaction.editReply({ content: `Added **${sourceDomain}** → **${targetDomain}**.${facebookWarning}` });
}

async function removeFix(interaction) {
	await interaction.deferReply({ flags: MessageFlags.Ephemeral });
	const sourceDomain = normalizeDomain(interaction.options.getString(`source`, true));
	if (!sourceDomain) {
		throw new Error(`Source must be a plain domain name.`);
	}
	const removed = await LinkFixRules.destroy({ where: { guildId: interaction.guild.id, sourceDomain } });
	if (removed) {
		await reconcileAfterFixChange(interaction);
	}
	await interaction.editReply({ content: removed ? `Removed the **${sourceDomain}** mapping.` : `No mapping exists for **${sourceDomain}**.` });
}

async function fixStatus(interaction) {
	const config = await configFor(interaction.guild.id);
	const [rules, whitelistCount] = await Promise.all([
		LinkFixRules.findAll({ order: [[`sourceDomain`, `ASC`]], raw: true, where: { guildId: interaction.guild.id } }),
		LinkFixWhitelists.count({ where: { guildId: interaction.guild.id } }),
	]);
	const body = rules.length ?
		rules.map(rule => `• ${rule.sourceDomain} → ${rule.targetDomain}`).join(`\n`) :
		`No mappings configured. Recommended first mappings:\n${RECOMMENDED_FIX_RULES.map(rule => `• ${rule.sourceDomain} → ${rule.targetDomain}`).join(`\n`)}`;
	const embed = new EmbedBuilder()
		.setColor(COLOR)
		.setTitle(`Link Fixing`)
		.setDescription(clampEmbedDescription(
			`**${config.fixingEnabled ? `Enabled` : `Disabled`}**\n` +
			`Whitelist entries: ${whitelistCount} (\`/links whitelist list\`)\n\n${body}`,
		));
	await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
}

async function updateWhitelist(interaction, type, target, displayLabel) {
	const action = interaction.options.getString(`action`, true);
	await Servers.upsert({ guildId: interaction.guild.id });

	if (action === `add`) {
		const [, created] = await LinkFixWhitelists.findOrCreate({
			defaults: {
				createdAt: new Date(),
				createdBy: interaction.user.id,
				guildId: interaction.guild.id,
				target,
				type,
			},
			where: {
				guildId: interaction.guild.id,
				target,
				type,
			},
		});
		await interaction.reply({
			content: created ?
				`Whitelisted ${displayLabel} for link fixing.` :
				`${displayLabel} is already whitelisted for link fixing.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	const removed = await LinkFixWhitelists.destroy({
		where: {
			guildId: interaction.guild.id,
			target,
			type,
		},
	});
	await interaction.reply({
		content: removed ?
			`Removed ${displayLabel} from the link-fixing whitelist.` :
			`${displayLabel} is not in the link-fixing whitelist.`,
		flags: MessageFlags.Ephemeral,
	});
}

async function handleWhitelistCommand(interaction, command) {
	if (command === `url`) {
		const rawUrl = interaction.options.getString(`url`, true);
		const normalized = normalizeWhitelistUrl(rawUrl);
		if (!normalized) {
			throw new Error(`Enter a valid URL or domain/path, such as \`https://instagram.com/username\` or \`instagram.com/reel/abc\`.`);
		}
		await updateWhitelist(interaction, `url`, normalized.normalized, `\`${normalized.normalized}\``);
		return;
	}

	if (command === `channel`) {
		const channel = interaction.options.getChannel(`channel`, true);
		await updateWhitelist(interaction, `channel`, channel.id, `<#${channel.id}>`);
		return;
	}

	if (command === `user`) {
		const user = interaction.options.getUser(`user`, true);
		await updateWhitelist(interaction, `user`, user.id, `<@${user.id}>`);
		return;
	}

	if (command === `role`) {
		const role = interaction.options.getRole(`role`, true);
		await updateWhitelist(interaction, `role`, role.id, `<@&${role.id}>`);
		return;
	}

	const entries = await LinkFixWhitelists.findAll({
		order: [[`type`, `ASC`], [`target`, `ASC`]],
		raw: true,
		where: { guildId: interaction.guild.id },
	});
	const grouped = {
		channel: [],
		role: [],
		url: [],
		user: [],
	};
	for (const entry of entries) {
		if (grouped[entry.type]) {
			grouped[entry.type].push(entry.target);
		}
	}

	const sections = [];
	if (grouped.url.length) {
		sections.push(`**URLs / Paths**\n${grouped.url.map(value => `• \`${value}\``).join(`\n`)}`);
	}
	if (grouped.channel.length) {
		sections.push(`**Channels**\n${grouped.channel.map(id => `• <#${id}>`).join(`\n`)}`);
	}
	if (grouped.user.length) {
		sections.push(`**Users**\n${grouped.user.map(id => `• <@${id}>`).join(`\n`)}`);
	}
	if (grouped.role.length) {
		sections.push(`**Roles**\n${grouped.role.map(id => `• <@&${id}>`).join(`\n`)}`);
	}

	const embed = new EmbedBuilder()
		.setColor(COLOR)
		.setTitle(`Link Fixing Whitelist`)
		.setDescription(clampEmbedDescription(
			sections.length ?
				sections.join(`\n\n`) :
				`No link-fixing whitelist entries configured. Matching URLs, channels, users, or roles skip automatic link rewriting.`,
		));
	await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
}

async function addBlock(interaction) {
	await interaction.deferReply({ flags: MessageFlags.Ephemeral });
	const normalized = normalizeDomain(interaction.options.getString(`domain`, true));
	const domain = normalized?.replace(/^www\./u, ``);
	if (!domain) {
		throw new Error(`Enter a plain domain name.`);
	}
	const fixRules = await LinkFixRules.findAll({ raw: true, where: { guildId: interaction.guild.id } });
	const affiliateDomains = expandAffiliateDomains(domain, fixRules);
	if (affiliateDomains.some(candidate => candidate.length > MAX_BLOCKED_DOMAIN_LENGTH)) {
		throw new Error(`Blocked domains and their affiliates must be ${MAX_BLOCKED_DOMAIN_LENGTH} characters or fewer.`);
	}
	const existingRules = await LinkBlockRules.findAll({ raw: true, where: { guildId: interaction.guild.id } });
	const existingRule = existingRules.find(rule => rule.domain === domain);
	if (existingRule && !existingRule.isGenerated) {
		await interaction.editReply({ content: `**${domain}** and its known affiliates are already blocked.` });
		return;
	}
	const rootDomains = existingRules.filter(rule => !rule.isGenerated).map(rule => rule.domain);
	const expectedDomains = new Set([...rootDomains, domain].flatMap(root => expandAffiliateDomains(root, fixRules)));
	if (expectedDomains.size > MAX_BLOCKED_DOMAINS) {
		throw new Error(`This server has reached Discord's ${MAX_BLOCKED_DOMAINS}-domain AutoMod limit.`);
	}

	const config = await configFor(interaction.guild.id);
	const createdRule = existingRule ?
		null :
		await LinkBlockRules.create({
			createdAt: new Date(),
			createdBy: interaction.user.id,
			domain,
			guildId: interaction.guild.id,
			isGenerated: false,
		});
	if (existingRule) {
		await LinkBlockRules.update({ createdBy: interaction.user.id, isGenerated: false }, { where: { id: existingRule.id } });
	}

	try {
		const domains = await reconcileBlockDomains(interaction.guild.id);
		if (config.blockingEnabled) {
			await syncBlockRule(interaction.guild, domains, true);
		}
	} catch (err) {
		if (createdRule) {
			await LinkBlockRules.destroy({ where: { id: createdRule.id } });
		} else if (existingRule) {
			await LinkBlockRules.update({ createdBy: existingRule.createdBy, isGenerated: existingRule.isGenerated }, { where: { id: existingRule.id } });
		}
		await reconcileBlockDomains(interaction.guild.id).catch(() => null);
		throw err;
	}

	await interaction.editReply({
		content: `Blocked anywhere in a message: ${affiliateDomains.map(candidate => `**${candidate}**`).join(`, `)}.`,
	});
}

async function removeBlock(interaction) {
	await interaction.deferReply({ flags: MessageFlags.Ephemeral });
	const normalized = normalizeDomain(interaction.options.getString(`domain`, true));
	const domain = normalized?.replace(/^www\./u, ``);
	if (!domain) {
		throw new Error(`Enter a plain domain name.`);
	}
	const fixRules = await LinkFixRules.findAll({ raw: true, where: { guildId: interaction.guild.id } });
	const affiliateDomains = expandAffiliateDomains(domain, fixRules);
	const removed = await LinkBlockRules.destroy({
		where: { domain: affiliateDomains, guildId: interaction.guild.id },
	});
	const config = await configFor(interaction.guild.id);
	const domains = await reconcileBlockDomains(interaction.guild.id);
	if (removed && config.blockingEnabled) {
		await syncBlockRule(interaction.guild, domains, true);
	}
	await interaction.editReply({
		content: removed ?
			`Removed **${domain}** and its known affiliates from the blocklist.` :
			`**${domain}** and its known affiliates are not blocked.`,
	});
}

async function blockStatus(interaction) {
	await interaction.deferReply({ flags: MessageFlags.Ephemeral });
	const config = await configFor(interaction.guild.id);
	const rules = await LinkBlockRules.findAll({ order: [[`domain`, `ASC`]], raw: true, where: { guildId: interaction.guild.id } });
	let sync = `Not created`;
	if (config.autoModRuleId) {
		try {
			await interaction.guild.autoModerationRules.fetch(config.autoModRuleId);
			sync = `Synchronized`;
		} catch {
			sync = `Needs repair`;
		}
	}
	const domains = rules.length ?
		rules.map(rule =>
			`• \`*${rule.domain}*\`${rule.isGenerated ? ` (automatic affiliate)` : ``}`,
		).join(`\n`) :
		`No blocked domains.`;
	const embed = new EmbedBuilder()
		.setColor(COLOR)
		.setTitle(`Link Blocking`)
		.setDescription(clampEmbedDescription(`**${config.blockingEnabled ? `Enabled` : `Disabled`}**\nAutoMod: ${sync}\n\n${domains}`));
	await interaction.editReply({ embeds: [embed] });
}

function addToggleCommands(group) {
	return group
		.addSubcommand(command => command.setName(`enable`).setDescription(`Enable this link feature.`))
		.addSubcommand(command => command.setName(`disable`).setDescription(`Disable this link feature.`))
		.addSubcommand(command => command.setName(`status`).setDescription(`Show this feature's configuration and health.`));
}

module.exports = {
	data: new SlashCommandBuilder()
		.setName(`links`).setDescription(`Configure link fixing and blocking.`)
		.addSubcommandGroup(group => addToggleCommands(group.setName(`fix`).setDescription(`Configure embed-friendly link replacements.`))
			.addSubcommand(command => command.setName(`add`).setDescription(`Add or replace a domain mapping.`)
				.addStringOption(option =>
					domainOption(option, `source`, `Original domain, such as instagram.com.`).setAutocomplete(true),
				)
				.addStringOption(option =>
					domainOption(option, `replacement`, `Replacement domain, such as www.kkinstagram.com.`).setAutocomplete(true),
				))
			.addSubcommand(command => command.setName(`remove`).setDescription(`Remove a domain mapping.`)
				.addStringOption(option => domainOption(option, `source`, `Original domain to remove.`).setAutocomplete(true))))
		.addSubcommandGroup(group => group.setName(`whitelist`).setDescription(`Manage link-fixing whitelist exemptions.`)
			.addSubcommand(command => command.setName(`url`).setDescription(`Whitelist a URL or profile/path prefix from link fixing.`)
				.addStringOption(addActionOption)
				.addStringOption(option =>
					option.setName(`url`).setDescription(`URL or domain/path, such as https://instagram.com/username.`).setRequired(true).setMaxLength(200).setAutocomplete(true),
				))
			.addSubcommand(command => command.setName(`channel`).setDescription(`Whitelist a channel from link fixing.`)
				.addStringOption(addActionOption)
				.addChannelOption(option => option.setName(`channel`).setDescription(`Channel to whitelist.`).setRequired(true)))
			.addSubcommand(command => command.setName(`user`).setDescription(`Whitelist a user from link fixing.`)
				.addStringOption(addActionOption)
				.addUserOption(option => option.setName(`user`).setDescription(`User to whitelist.`).setRequired(true)))
			.addSubcommand(command => command.setName(`role`).setDescription(`Whitelist a role from link fixing.`)
				.addStringOption(addActionOption)
				.addRoleOption(option => option.setName(`role`).setDescription(`Role to whitelist.`).setRequired(true)))
			.addSubcommand(command => command.setName(`list`).setDescription(`List link-fixing whitelist entries.`)))
		.addSubcommandGroup(group => addToggleCommands(group.setName(`block`).setDescription(`Configure blocked link sources.`))
			.addSubcommand(command => command.setName(`add`).setDescription(`Add a blocked domain and its subdomains.`)
				.addStringOption(option => domainOption(option, `domain`, `Domain to block.`, MAX_BLOCKED_DOMAIN_LENGTH)))
			.addSubcommand(command => command.setName(`remove`).setDescription(`Remove a blocked domain.`)
				.addStringOption(option => domainOption(option, `domain`, `Domain to remove.`, MAX_BLOCKED_DOMAIN_LENGTH).setAutocomplete(true))))
		.setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
		.setContexts(InteractionContextType.Guild),
	help: { category: `management`, permissions: [PermissionFlagsBits.ManageGuild], entries: [
		{ command: `/links fix`, description: `manage automatic embed-friendly domain mappings.` },
		{ command: `/links whitelist`, description: `exempt URLs, channels, users, or roles from link fixing.` },
		{ command: `/links block`, description: `manage AutoMod-backed blocked link sources.` },
	] },
	async autocomplete(interaction) {
		if (!interaction.guildId || !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
			await interaction.respond([]);
			return;
		}
		const group = interaction.options.getSubcommandGroup(false);
		const subcommand = interaction.options.getSubcommand(false);
		const focusedOption = interaction.options.getFocused(true);
		const query = String(focusedOption.value || ``).toLowerCase().trim();

		if (group === `fix` && subcommand === `add` && [`source`, `replacement`].includes(focusedOption.name)) {
			const source = interaction.options.getString(`source`)?.toLowerCase();
			const seen = new Set();
			const choices = RECOMMENDED_FIX_RULES
				.filter(rule => !source || focusedOption.name === `source` || rule.sourceDomain === source)
				.map(rule => ({
					name: `${rule.sourceDomain} → ${rule.targetDomain}`,
					value: focusedOption.name === `source` ? rule.sourceDomain : rule.targetDomain,
				}))
				.filter(choice => {
					if (!choice.value.includes(query) || seen.has(choice.value)) {
						return false;
					}
					seen.add(choice.value);
					return true;
				})
				.slice(0, 25);
			await interaction.respond(choices);
			return;
		}

		if (group === `fix` && subcommand === `remove` && focusedOption.name === `source`) {
			const rules = await LinkFixRules.findAll({
				order: [[`sourceDomain`, `ASC`]],
				raw: true,
				where: { guildId: interaction.guildId },
			});
			const choices = rules
				.filter(rule => !query || rule.sourceDomain.includes(query) || rule.targetDomain.includes(query))
				.slice(0, 25)
				.map(rule => ({
					name: `${rule.sourceDomain} → ${rule.targetDomain}`.slice(0, 100),
					value: rule.sourceDomain,
				}));
			await interaction.respond(choices);
			return;
		}

		if (group === `block` && subcommand === `remove` && focusedOption.name === `domain`) {
			const rules = await LinkBlockRules.findAll({
				order: [[`isGenerated`, `ASC`], [`domain`, `ASC`]],
				raw: true,
				where: { guildId: interaction.guildId },
			});
			const choices = rules
				.filter(rule => !query || rule.domain.includes(query))
				.slice(0, 25)
				.map(rule => ({
					name: `${rule.domain}${rule.isGenerated ? ` (affiliate)` : ``}`.slice(0, 100),
					value: rule.domain,
				}));
			await interaction.respond(choices);
			return;
		}

		if (group === `whitelist` && subcommand === `url` && focusedOption.name === `url`) {
			const entries = await LinkFixWhitelists.findAll({
				order: [[`target`, `ASC`]],
				raw: true,
				where: { guildId: interaction.guildId, type: `url` },
			});
			const choices = entries
				.filter(entry => entry.target.length <= 100 && (!query || entry.target.toLowerCase().includes(query)))
				.slice(0, 25)
				.map(entry => ({
					name: entry.target,
					value: entry.target,
				}));
			await interaction.respond(choices);
			return;
		}

		await interaction.respond([]);
	},

	async execute(interaction) {
		if (!await requireManageServer(interaction)) {
			return;
		}

		const group = interaction.options.getSubcommandGroup();
		const command = interaction.options.getSubcommand();
		try {
			if (group === `whitelist`) {
				return await handleWhitelistCommand(interaction, command);
			}
			if (command === `enable` || command === `disable`) {
				return await setEnabled(interaction, group, command === `enable`);
			}
			if (group === `fix` && command === `add`) {
				return await addFix(interaction);
			}
			if (group === `fix` && command === `remove`) {
				return await removeFix(interaction);
			}
			if (group === `fix`) {
				return await fixStatus(interaction);
			}
			if (command === `add`) {
				return await addBlock(interaction);
			}
			if (command === `remove`) {
				return await removeBlock(interaction);
			}
			return await blockStatus(interaction);
		} catch (err) {
			return sendEphemeralNotice(interaction, err.message || `Unable to update links.`);
		}
	},
};
