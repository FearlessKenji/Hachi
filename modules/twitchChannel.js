// Twitch channel lookup API client.
//
// VoD/offline updates sometimes need the broadcaster ID for a configured login.
// This helper resolves a Twitch login into channel metadata with consistent
// logging around API failures.
const { warn, error } = require(`../utils/writeLog.js`);
const { fetchProviderApi } = require(`./providerFetch.js`);

async function getChannel(channelName, clientID, authKey) {
	try {
		const res = await fetchProviderApi(
			`https://api.twitch.tv/helix/search/channels?query=${encodeURIComponent(String(channelName || ``))}`,
			{
				appTokenProvider: `Twitch`,
				headers: {
					'Client-ID': clientID,
					'Authorization': `Bearer ${authKey}`,
				},
			},
		);

		if (!res.ok) {
			warn(`Twitch API returned ${res.status}: ${res.statusText}`);
			return false;
		}

		const data = await res.json();
		const channels = Array.isArray(data?.data) ? data.data : [];

		// Look for exact match (case-insensitive)
		const channel = channels.find(
			c => typeof c?.broadcaster_login === `string` && c.broadcaster_login.toLowerCase() === String(channelName || ``).toLowerCase(),
		);

		return channel || false;
	} catch (err) {
		error(`Error fetching Twitch channel data:`, err);
		return false;
	}
}
module.exports = { getChannel };
