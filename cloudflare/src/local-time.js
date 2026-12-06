const santiagoDateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Santiago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const santiagoDateTimeFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Santiago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function santiagoDateKey(epoch = Date.now()) {
  const parts = santiagoDateFormatter.formatToParts(new Date(epoch));
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function santiagoMidnightUtc(dateKey) {
  const [year, month, day] = dateKey.split("-").map(Number);
  const utcMidnight = Date.UTC(year, month - 1, day);
  const localParts = santiagoDateTimeFormatter.formatToParts(
    new Date(utcMidnight + 12 * 60 * 60 * 1000),
  );
  const values = Object.fromEntries(localParts.map(({ type, value }) => [type, value]));
  const representedUtc = Date.UTC(
    Number(values.year), Number(values.month) - 1, Number(values.day),
    Number(values.hour), Number(values.minute), Number(values.second),
  );
  const offset = representedUtc - (utcMidnight + 12 * 60 * 60 * 1000);
  const candidate = utcMidnight - offset;
  for (let minute = 0; minute <= 180; minute += 1) {
    const instant = candidate + minute * 60_000;
    if (santiagoDateKey(instant) === dateKey) return new Date(instant).toISOString();
  }
  return new Date(candidate).toISOString();
}

export function nextLocalDate(dateKey, days = 1) {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

export function santiagoDayRange(epoch = Date.now()) {
  const today = santiagoDateKey(epoch);
  return {
    start: santiagoMidnightUtc(today),
    end: santiagoMidnightUtc(nextLocalDate(today)),
  };
}
