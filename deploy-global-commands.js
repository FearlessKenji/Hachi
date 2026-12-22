// Deploy every global slash/context command registered in commands/globalCommands.
// This script is run by HachiGen and can also be run manually; it decrypts .env
// first so TOKEN/clientId work even though they are encrypted on disk.
const { decryptEnvSecrets, redactSecretText } = require(`./config/secretEncryption.js`);
const { getCommandData, redeployCommands } = require(`./utils/commandLoader.js`);

async function main() {
	try {
		require(`dotenv/config`);
		decryptEnvSecrets(process.env, { cwd: process.cwd() });

		const clientId = String(process.env.clientId || ``).trim();
		const token = String(process.env.TOKEN || ``).trim();
		if (!clientId || !token) {
			throw new Error(`TOKEN and clientId are required to deploy global commands.`);
		}

		const commands = getCommandData(`global`);

		console.log(`Started refreshing ${commands.length} application (/) commands.`);

		const { data } = await redeployCommands(`global`, {
			clientId,
			commands,
			token,
		});

		console.log(`Successfully reloaded ${data.length} application (/) commands.`);
		return 0;
	} catch (error) {
		console.error(redactSecretText(error?.stack || error?.message || String(error)));
		return 1;
	}
}

main().then(exitCode => {
	process.exitCode = exitCode;
});
