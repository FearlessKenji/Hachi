// PM2 process definition used by HachiGen when starting/restarting Hachi.
// Keep the process name aligned with HachiGen's PM2 runtime controls so its
// status, logs, stop, and restart actions target this bot.
const path = require(`node:path`);

module.exports = {
	apps: [
		{
			cwd: path.resolve(__dirname, `..`),
			name: `Hachi`,
			script: `index.js`,
			exec_mode: `fork`,
			instances: 1,
			max_restarts: 5,
			autorestart: true,
			stop_exit_codes: [78],
			min_uptime: 30000,
			kill_timeout: 10000,
			restart_delay: 60000,
			shutdown_with_message: true,

			env: {
				NODE_ENV: `production`,
			},
			log_date_format: `MM-DD-YYYY HH:mm`,
		},
	],
};
