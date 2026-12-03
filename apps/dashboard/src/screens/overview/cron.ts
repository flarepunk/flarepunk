const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"] as const;

type Field = { kind: "any" } | { kind: "step"; step: number } | { kind: "values"; values: number[] };

export function isCronExpression(expression: string): boolean {
  const parts = expression.trim().split(/\s+/);
  return parts.length === 5 && parts.every((part) => /^[\x21-\x7E]+$/.test(part));
}

export function describeCron(expression: string): string {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return "Custom schedule";
  const minute = parseField(parts[0]!, 0, 59);
  const hour = parseField(parts[1]!, 0, 23);
  const dayOfMonth = parseField(parts[2]!, 1, 31);
  const month = parseField(parts[3]!, 1, 12, monthNumber);
  const dayOfWeek = parseField(parts[4]!, 0, 7, dayNumber);
  if (!minute || !hour || !dayOfMonth || !month || !dayOfWeek) return "Custom schedule";

  const cadence = cadencePhrase(minute, hour);
  const days = weekdayPhrase(normalizeDow(dayOfWeek));
  const dates = monthDayPhrase(dayOfMonth);
  const months = monthPhrase(month);
  if (!cadence) return "Custom schedule";

  if (days === "every" && dates === "every" && months === "every") {
    if (cadence === "every minute" || cadence.startsWith("every ")) return capitalize(cadence);
    return `Every day ${cadence}`;
  }

  const when = [days === "every" ? null : days, dates === "every" ? null : dates, months === "every" ? null : months].filter(Boolean).join(" ");
  if (cadence === "every minute") return capitalize(`${cadence} ${when}`);
  if (cadence.startsWith("every ")) return capitalize(`${cadence} ${when}`);
  if (days !== "every" && dates === "every" && months === "every") return `${capitalize(days)} ${cadence}`;
  if (days === "every" && dates !== "every" && months === "every") return `${capitalize(dates)} of every month ${cadence}`;
  if (days === "every" && dates === "every" && months !== "every") return `Every day ${months} ${cadence}`;
  return capitalize(`${when} ${cadence}`);
}

function cadencePhrase(minute: Field, hour: Field): string | null {
  if (minute.kind === "any" && hour.kind === "any") return "every minute";
  if (minute.kind === "step" && hour.kind === "any") return `every ${unit(minute.step, "minute")}`;
  if (isSingle(minute) && hour.kind === "any") {
    return minute.values[0] === 0 ? "every hour" : `every hour at :${pad(minute.values[0]!)}`;
  }
  if (isSingle(minute) && hour.kind === "step") {
    return minute.values[0] === 0 ? `every ${unit(hour.step, "hour")}` : `every ${unit(hour.step, "hour")} at :${pad(minute.values[0]!)}`;
  }
  if (minute.kind === "values" && hour.kind === "values") {
    const times = hour.values.flatMap((h) => minute.values.map((m) => `${pad(h)}:${pad(m)}`));
    if (times.length === 0 || times.length > 4) return null;
    return `at ${list(times)} UTC`;
  }
  return null;
}

function weekdayPhrase(field: Field): string {
  if (field.kind === "any") return "every";
  if (field.kind !== "values") return "every";
  const values = [...new Set(field.values)].sort((a, b) => a - b);
  if (same(values, [1, 2, 3, 4, 5])) return "every weekday";
  if (same(values, [0, 6])) return "every weekend";
  if (values.length === 0) return "every";
  return `every ${list(values.map((value) => DAYS[value] ?? ""))}`;
}

function monthDayPhrase(field: Field): string {
  if (field.kind !== "values" || field.values.length === 0 || field.values.length > 4) return field.kind === "any" ? "every" : "every";
  return `on the ${list(field.values.map(ordinal))}`;
}

function monthPhrase(field: Field): string {
  if (field.kind !== "values" || field.values.length === 0 || field.values.length > 4) return field.kind === "any" ? "every" : "every";
  const names = field.values.map((value) => MONTHS[value - 1] ?? "");
  if (names.some((name) => !name)) return "every";
  return `in ${list(names)}`;
}

function parseField(raw: string, min: number, max: number, named?: (value: string) => number | null): Field | null {
  const token = raw.trim();
  if (token === "*") return { kind: "any" };
  const stepMatch = token.match(/^\*(?:\/(\d+))$/);
  if (stepMatch) {
    const step = Number(stepMatch[1]);
    return step > 0 ? { kind: "step", step } : null;
  }
  const values: number[] = [];
  for (const part of token.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText ? Number(stepText) : 1;
    if (!range || !Number.isInteger(step) || step < 1) return null;
    const bounds = range.split("-");
    const start = numberToken(bounds[0]!, min, max, named);
    if (start == null) return null;
    if (bounds.length === 1) {
      values.push(start);
      continue;
    }
    if (bounds.length !== 2) return null;
    const end = numberToken(bounds[1]!, min, max, named);
    if (end == null || end < start) return null;
    for (let value = start; value <= end; value += step) values.push(value);
  }
  return values.length ? { kind: "values", values: [...new Set(values)].sort((a, b) => a - b) } : null;
}

function numberToken(token: string, min: number, max: number, named?: (value: string) => number | null): number | null {
  const mapped = named?.(token);
  if (mapped != null) return mapped >= min && mapped <= max ? mapped : null;
  if (!/^\d+$/.test(token)) return null;
  const value = Number(token);
  return value >= min && value <= max ? value : null;
}

function dayNumber(token: string): number | null {
  const key = token.toLowerCase();
  const names = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const full = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  const short = names.indexOf(key.slice(0, 3));
  if (full.includes(key) || short >= 0) return full.includes(key) ? full.indexOf(key) : short;
  return null;
}

function monthNumber(token: string): number | null {
  const key = token.toLowerCase();
  const names = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const full = MONTHS.map((name) => name.toLowerCase());
  const short = names.indexOf(key.slice(0, 3));
  if (full.includes(key)) return full.indexOf(key) + 1;
  if (names.includes(key) || (key.length >= 3 && short >= 0 && MONTHS[short]?.toLowerCase().startsWith(key))) return short + 1;
  return null;
}

function normalizeDow(field: Field): Field {
  if (field.kind !== "values") return field;
  const values = [...new Set(field.values.map((value) => (value === 7 ? 0 : value)))].sort((a, b) => a - b);
  return { kind: "values", values };
}

function isSingle(field: Field): field is { kind: "values"; values: number[] } {
  return field.kind === "values" && field.values.length === 1;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function unit(count: number, name: string): string {
  return `${count} ${name}${count === 1 ? "" : "s"}`;
}

function list(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

function same(left: number[], right: number[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function ordinal(value: number): string {
  const remainder = value % 100;
  if (remainder >= 11 && remainder <= 13) return `${value}th`;
  if (value % 10 === 1) return `${value}st`;
  if (value % 10 === 2) return `${value}nd`;
  if (value % 10 === 3) return `${value}rd`;
  return `${value}th`;
}

function capitalize(value: string): string {
  return value ? value[0]!.toUpperCase() + value.slice(1) : value;
}
