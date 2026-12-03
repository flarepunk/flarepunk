import { describeCron } from "./cron.ts";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

assertEqual(describeCron("* * * * *"), "Every minute", "every minute");
assertEqual(describeCron("*/5 * * * *"), "Every 5 minutes", "every 5 minutes");
assertEqual(describeCron("0 * * * *"), "Every hour", "every hour");
assertEqual(describeCron("15 * * * *"), "Every hour at :15", "hourly at minute");
assertEqual(describeCron("0 */2 * * *"), "Every 2 hours", "every 2 hours");
assertEqual(describeCron("0 0 * * *"), "Every day at 00:00 UTC", "daily midnight");
assertEqual(describeCron("30 9 * * *"), "Every day at 09:30 UTC", "daily morning");
assertEqual(describeCron("0 9 * * 1"), "Every Monday at 09:00 UTC", "weekly");
assertEqual(describeCron("0 9 * * MON-FRI"), "Every weekday at 09:00 UTC", "weekdays");
assertEqual(describeCron("0 0 1 * *"), "On the 1st of every month at 00:00 UTC", "monthly");
assertEqual(describeCron("0 0 1 1 *"), "On the 1st in January at 00:00 UTC", "new year");
assertEqual(describeCron("not a cron"), "Custom schedule", "invalid");

console.log("cron.test.ts ok");
