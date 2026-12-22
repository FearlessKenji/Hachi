// Clear both guild and global Discord application commands before redeploying.
// HachiGen runs this before deployment so commands removed from source are also
// removed from Discord instead of lingering in the command picker.
const { REST, Routes } = require(`discord.js`);
const { decryptEnvSecrets, redactSecretText } = require(`./config/secretEncryption.js`);
const { getConfiguredGuildIds } = require(`./utils/configValues.js`);

async function main() {
	try {
		require(`dotenv/config`);
		decryptEnvSecrets(process.env, { cwd: process.cwd() });
		const config = require(`./config/config.json`);

		const clientId = String(process.env.clientId || ``).trim();
		const token = String(process.env.TOKEN || ``).trim();
		const guildIds = getConfiguredGuildIds(config);

		if (!clientId || !token) {
			throw new Error(`TOKEN and clientId are required to delete commands.`);
		}

		const rest = new REST().setToken(token);
		const results = await Promise.allSettled([
			...guildIds.map(async guildId => {
				await rest.put(Routes.applicationGuildCommands(clientId, guildId), { body: [] });
				return `guild:${guildId}`;
			}),
			rest.put(Routes.applicationCommands(clientId), { body: [] }).then(() => `global`),
		]);

		const failures = results.filter(result => result.status === `rejected`);
		if (failures.length) {
			for (const failure of failures) {
				console.error(`Command deletion failed:`, redactSecretText(failure.reason?.message || String(failure.reason)));
			}
			return 1;
		}

		console.log(`Successfully deleted global commands and guild commands for ${guildIds.length} configured guild(s).`);
		return 0;
	} catch (error) {
		console.error(redactSecretText(error?.stack || error?.message || String(error)));
		return 1;
	}
}

main().then(exitCode => {
	process.exitCode = exitCode;
});
