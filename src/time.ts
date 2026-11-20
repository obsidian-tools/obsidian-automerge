const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const short = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const full = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "medium" });

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
	["year", 365 * 24 * 3600],
	["month", 30 * 24 * 3600],
	["week", 7 * 24 * 3600],
	["day", 24 * 3600],
	["hour", 3600],
	["minute", 60],
];

/** "3 minutes ago", "yesterday", ... */
export function relativeTime(ms: number, now = Date.now()): string {
	const seconds = Math.round((ms - now) / 1000);
	if (Math.abs(seconds) < 45) return "just now";
	for (const [unit, size] of UNITS) {
		if (Math.abs(seconds) >= size || unit === "minute") return rtf.format(Math.round(seconds / size), unit);
	}
	return "just now";
}

export function shortTime(ms: number): string {
	return short.format(ms);
}

export function fullTime(ms: number): string {
	return full.format(ms);
}
