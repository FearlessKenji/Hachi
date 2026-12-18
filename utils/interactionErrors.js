// Discord stops accepting responses for an interaction once its acknowledgement
// window closes or its token expires. A duplicate or replayed InteractionCreate
// event hits the same limit because the first delivery already acknowledged it.
// Replying again cannot fix these failures and would only generate a second API
// error, so handlers detect them and stop.
const UNKNOWN_INTERACTION_CODE = 10062;
const INTERACTION_ALREADY_ACKNOWLEDGED_CODE = 40060;

function isUnknownInteractionError(err) {
	return err?.code === UNKNOWN_INTERACTION_CODE;
}

function isInteractionResponseClosedError(err) {
	return isUnknownInteractionError(err) ||
		err?.code === INTERACTION_ALREADY_ACKNOWLEDGED_CODE;
}

module.exports = {
	isInteractionResponseClosedError,
	isUnknownInteractionError,
};
