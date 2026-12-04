const { Buffer } = require(`node:buffer`);
const { Writable } = require(`node:stream`);
const secureTar = require(`tar-secure`);

// node-gyp 12 passes a writable tar.extract(options) stream into pipeline().
// tar 8 removed that overload, but its Unpack API can consume the buffered stream.
class StreamingExtract extends Writable {
	constructor(options) {
		super();
		this.extractOptions = { ...options };
		this.chunks = [];
	}

	_write(chunk, _encoding, callback) {
		this.chunks.push(Buffer.from(chunk));
		callback();
	}

	_final(callback) {
		secureTar.extract({
			...this.extractOptions,
			input: Buffer.concat(this.chunks),
		})
			.then(() => callback(), callback);
	}
}

function extract(options = {}) {
	if (options.file || options.input) {
		return secureTar.extract(options);
	}
	return new StreamingExtract(options);
}

module.exports = {
	...secureTar,
	extract,
	x: extract,
};
