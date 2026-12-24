const MASK = "[REDACTED]";
const MAX_STDERR_BYTES = 64 * 1024;

const SECRET_WORD = "token|secret|passw(?:or)?d|api[-_ ]?key|auth|bearer|credential|session|cookie";
const SECRET_NAME = new RegExp(SECRET_WORD, "i");
const TOKEN_LITERAL = "(?:gh[pousr]_|github_pat_|sk-|xox[abprs]-|glpat-|AKIA)[A-Za-z0-9_-]{8,}";

const URL_IN_TEXT = /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'`<>]+/g;
const AUTH_SCHEME = /\b(bearer|basic)(\s+)(?!\[REDACTED\])[^\s"'`,;]+/gi;
const QUOTED_PAIR = new RegExp(
	`(["'])([^"'\\s]*(?:${SECRET_WORD})[^"'\\s]*)\\1(\\s*[:=]\\s*)(?:(["'])(?:\\\\.|(?!\\4)[^\\\\])*\\4|[^\\s"',;{}[\\]]+)`,
	"gi",
);
const KEY_VALUE = new RegExp(`\\b([\\w.-]*(?:${SECRET_WORD})[\\w.-]*)=[^\\s&"'\\\`,;]+`, "gi");
const KEY_COLON = new RegExp(
	`\\b([\\w.-]*(?:${SECRET_WORD})[\\w.-]*)(:[ \\t]*)(?!\\[REDACTED\\]|bearer\\b|basic\\b)(?:(["'])(?:\\\\.|(?!\\3)[^\\\\\\n])*\\3|[^\\s"',;{}[\\]]+)`,
	"gi",
);
const TOKEN_IN_TEXT = new RegExp(`\\b${TOKEN_LITERAL}`, "g");
const LONG_RUN = /(?<![A-Za-z0-9+_-])[A-Za-z0-9+_-]{32,}={0,2}/g;

function isTokenRun(run) {
	const body = run.replace(/=+$/, "");
	if (/^[0-9a-f]{40,}$/i.test(body)) return true;
	return /[a-z]/.test(body) && /[A-Z]/.test(body) && /\d/.test(body);
}

function maskUrl(raw) {
	if (!URL.canParse(raw)) return raw;
	const url = new URL(raw);
	let masked = false;
	if (url.username) {
		url.username = MASK;
		masked = true;
	}
	if (url.password) {
		url.password = MASK;
		masked = true;
	}
	for (const key of new Set(url.searchParams.keys())) {
		if (!SECRET_NAME.test(key)) continue;
		url.searchParams.set(key, MASK);
		masked = true;
	}
	return masked ? url.toString() : raw;
}

/** Redact URLs with credentials/secret params, bearer/basic headers, key/value secrets, known token prefixes, and secret env values. */
export function redactText(input, env = process.env) {
	let out = String(input ?? "");
	for (const [key, value] of Object.entries(env)) {
		if (typeof value === "string" && value.length >= 8 && SECRET_NAME.test(key)) {
			out = out.split(value).join(MASK);
		}
	}
	return out
		.replace(URL_IN_TEXT, (url) => maskUrl(url))
		.replace(AUTH_SCHEME, (_m, scheme, space) => `${scheme}${space}${MASK}`)
		.replace(QUOTED_PAIR, (_m, q, key, sep, vq) =>
			vq ? `${q}${key}${q}${sep}${vq}${MASK}${vq}` : `${q}${key}${q}${sep}${MASK}`,
		)
		.replace(KEY_VALUE, (_m, key) => `${key}=${MASK}`)
		.replace(KEY_COLON, (_m, key, sep, q) =>
			q ? `${key}${sep}${q}${MASK}${q}` : `${key}${sep}${MASK}`,
		)
		.replace(TOKEN_IN_TEXT, MASK)
		.replace(LONG_RUN, (run) => (isTokenRun(run) ? MASK : run));
}

/** Fixed-cap UTF-8 tail buffer (64 KiB) for child stderr diagnostics. */
export class BoundedDiagnosticBuffer {
	constructor(maxBytes = MAX_STDERR_BYTES) {
		this.maxBytes = maxBytes;
		this.chunks = [];
		this.bytes = 0;
		this.truncated = false;
	}

	push(chunk) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
		if (buf.length === 0) return;
		this.chunks.push(buf);
		this.bytes += buf.length;
		while (this.bytes > this.maxBytes && this.chunks.length > 0) {
			this.truncated = true;
			const excess = this.bytes - this.maxBytes;
			const head = this.chunks[0];
			if (head.length <= excess) {
				this.chunks.shift();
				this.bytes -= head.length;
			} else {
				this.chunks[0] = head.subarray(excess);
				this.bytes -= excess;
			}
		}
	}

	text(env = process.env) {
		const raw = Buffer.concat(this.chunks).toString("utf8");
		const redacted = redactText(raw, env);
		return this.truncated ? `[truncated to last ${this.maxBytes} bytes]\n${redacted}` : redacted;
	}
}

/** Truncate arbitrary text on a valid UTF-8 byte boundary. */
export function truncateUtf8(text, maxBytes = MAX_STDERR_BYTES) {
	const buf = Buffer.from(String(text ?? ""), "utf8");
	if (buf.length <= maxBytes)
		return { text: buf.toString("utf8"), truncated: false, totalBytes: buf.length };
	let end = maxBytes;
	// Step back past UTF-8 continuation bytes (10xxxxxx) so multi-byte characters stay intact.
	while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
	return { text: buf.subarray(0, end).toString("utf8"), truncated: true, totalBytes: buf.length };
}
