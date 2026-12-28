/**
 * The household's time zone, in the form Grandstream adapters take for a self-defined
 * zone (P64 = "customize", P246 = this string).
 *
 * A Caller ID ring carries the date and time, and many handsets set their own clock
 * from it. The adapter fills that in from its clock and its time zone, and PhoneHome
 * never provisioned the zone, so every HT801 kept the factory default
 * "MTZ+6MDT+5,M3.2.0,M11.1.0" (US Central). A house in New York then showed a clock an
 * hour slow after every call (Trevor's handset, Dec 28 2026).
 *
 * Grandstream's format is POSIX TZ with fixed zone names and the DST offset written out:
 * "MTZ+5MDT+4,M3.2.0,M11.1.0" for New York. The sign is POSIX's: hours west of UTC are
 * positive. The rule comes from the system tz database (the POSIX footer of the TZif
 * file), so every zone, its DST dates and any change to them come from tzdata.
 */
import fs from "node:fs";
import path from "node:path";

/** Used when the system has no tz database (slim container images). */
const FALLBACK_POSIX: Record<string, string> = {
  "America/New_York": "EST5EDT,M3.2.0,M11.1.0",
  "America/Detroit": "EST5EDT,M3.2.0,M11.1.0",
  "America/Chicago": "CST6CDT,M3.2.0,M11.1.0",
  "America/Denver": "MST7MDT,M3.2.0,M11.1.0",
  "America/Phoenix": "MST7",
  "America/Los_Angeles": "PST8PDT,M3.2.0,M11.1.0",
  "America/Anchorage": "AKST9AKDT,M3.2.0,M11.1.0",
  "Pacific/Honolulu": "HST10",
};

const ZONE_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;
const NAME = "(<[^>]+>|[A-Za-z]{3,})";
const OFFSET = "([+-]?\\d{1,2}(?::\\d{2}){0,2})";
const POSIX_RE = new RegExp(`^${NAME}${OFFSET}(?:${NAME}${OFFSET}?(,[^\\s]+)?)?$`);

function offsetSeconds(raw: string): number {
  const sign = raw.startsWith("-") ? -1 : 1;
  const [h, m = "0", s = "0"] = raw.replace(/^[+-]/, "").split(":");
  return sign * (Number(h) * 3600 + Number(m) * 60 + Number(s));
}

function formatOffset(seconds: number): string {
  const sign = seconds < 0 ? "-" : "+";
  let rest = Math.abs(seconds);
  const h = Math.floor(rest / 3600);
  rest -= h * 3600;
  const m = Math.floor(rest / 60);
  const s = rest - m * 60;
  let out = `${sign}${h}`;
  if (m || s) out += `:${String(m).padStart(2, "0")}`;
  if (s) out += `:${String(s).padStart(2, "0")}`;
  return out;
}

/** The POSIX TZ footer of a zone's TZif file, e.g. "EST5EDT,M3.2.0,M11.1.0". */
export function posixRuleForZone(
  zone: string,
  tzdir: string = process.env.TZDIR || "/usr/share/zoneinfo"
): string | null {
  const name = String(zone || "").trim();
  if (!ZONE_RE.test(name) || name.includes("..")) return null;
  try {
    const raw = fs.readFileSync(path.join(tzdir, name)).toString("latin1");
    if (!raw.startsWith("TZif")) return null;
    const m = raw.match(/\n([^\n]+)\n$/);
    if (m && POSIX_RE.test(m[1])) return m[1];
  } catch {
    /* no tz database here: use the fallback below */
  }
  return FALLBACK_POSIX[name] ?? null;
}

/** "EST5EDT,M3.2.0,M11.1.0" → "MTZ+5MDT+4,M3.2.0,M11.1.0"; null if it cannot be read. */
export function grandstreamFromPosix(posix: string): string | null {
  const m = POSIX_RE.exec(String(posix || "").trim());
  if (!m) return null;
  const [, , stdOffset, dstName, dstOffset, rules] = m;
  const std = offsetSeconds(stdOffset);
  let out = `MTZ${formatOffset(std)}`;
  if (dstName) {
    // POSIX: a DST zone without its own offset is one hour ahead of standard time.
    const dst = dstOffset !== undefined ? offsetSeconds(dstOffset) : std - 3600;
    out += `MDT${formatOffset(dst)}`;
    if (rules) out += rules;
  }
  return out;
}

/** The P246 value for an IANA zone such as "America/New_York", or null. */
export function grandstreamTimeZone(zone: string | null | undefined, tzdir?: string): string | null {
  if (!zone) return null;
  const posix = posixRuleForZone(zone, tzdir);
  return posix ? grandstreamFromPosix(posix) : null;
}
