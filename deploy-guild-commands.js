// Deploy guild-only commands to the configured test guilds. Guild commands update
// faster than global commands, so this script is useful while developing admin
// or utility commands that should not be global.
const { decryptEnvSecrets, redactSecretText } = require(`./config/secretEncryption.js`);
const { getCommandData, redeployCommands } = require(`./utils/commandLoader.js`);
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
			throw new Error(`TOKEN and clientId are required to deploy guild commands.`);
		}

		if (!guildIds.length) {
			throw new Error(`At least one guild ID is required to deploy guild commands.`);
		}

		const commands = getCommandData(`guild`);

		console.log(`Started refreshing ${commands.length} application (/) commands across ${guildIds.length} guild(s).`);

		let failed = 0;
		for (const guildId of guildIds) {
			try {
				const { data } = await redeployCommands(`guild`, {
					clientId,
					commands,
					guildId,
					token,
				});
				console.log(`Successfully reloaded ${data.length} application (/) commands for guild ${guildId}.`);
			} catch (err) {
				failed += 1;
				console.error(`Failed to reload guild commands for guild ${guildId}:`, redactSecretText(err?.message || String(err)));
			}
		}

		return failed ? 1 : 0;
	} catch (error) {
		console.error(redactSecretText(error?.stack || error?.message || String(error)));
		return 1;
	}
}

main().then(exitCode => {
	process.exitCode = exitCode;
});
