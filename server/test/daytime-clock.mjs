// Test-only preload: run the suite as if it were midday in New York.
//
// New households get factory Quiet Time in America/New_York (kids 20:00–07:00,
// adults 21:00–07:00), and many tests place calls that Quiet Time would block,
// so the suite failed whenever it ran at night (32 tests at 22:00 ET). During
// those hours this shifts the clock to about 12:00 New York time. It is shifted,
// not frozen: Date.now() keeps advancing, so timeouts and elapsed-time checks
// behave normally. Outside those hours nothing changes.
// PHONEHOME_TEST_REAL_CLOCK=1 turns it off.
const RealDate = Date;

function newYorkMinutes(ms) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new RealDate(ms));
  const get = (type) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get("hour") * 60 + get("minute");
}

const minutes = newYorkMinutes(RealDate.now());
const quiet = minutes >= 20 * 60 || minutes < 7 * 60;
if (quiet && process.env.PHONEHOME_TEST_REAL_CLOCK !== "1") {
  // Midday on the same New York date: back from the evening, forward after midnight.
  const offsetMs = (12 * 60 - minutes) * 60_000;
  class ShiftedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + offsetMs);
      else super(...args);
    }
    static now() {
      return RealDate.now() + offsetMs;
    }
    static [Symbol.hasInstance](value) {
      return value instanceof RealDate;
    }
  }
  globalThis.Date = ShiftedDate;
}
