/**
 * Structured logging: one JSON object per line in production, so a log collector
 * can filter by level and field; a short readable line in development.
 * Pass details as fields, never inside the message, and never log secrets,
 * codes or contact details.
 */
type Level = "debug" | "info" | "warn" | "error";
type Fields = Record<string, unknown>;

const json = process.env.NODE_ENV === "production";
const writers: Record<Level, (line: string) => void> = {
  debug: (line) => process.stdout.write(`${line}\n`),
  info: (line) => process.stdout.write(`${line}\n`),
  warn: (line) => process.stderr.write(`${line}\n`),
  error: (line) => process.stderr.write(`${line}\n`),
};

/** An error's message, for a log field; stacks stay out of the logs. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function write(level: Level, message: string, fields?: Fields) {
  const line = json
    ? JSON.stringify({ level, time: new Date().toISOString(), msg: message, ...fields })
    : `${level.toUpperCase().padEnd(5)} ${message}${fields ? ` ${JSON.stringify(fields)}` : ""}`;
  writers[level](line);
}

export const logger = {
  debug: (message: string, fields?: Fields) => write("debug", message, fields),
  info: (message: string, fields?: Fields) => write("info", message, fields),
  warn: (message: string, fields?: Fields) => write("warn", message, fields),
  error: (message: string, fields?: Fields) => write("error", message, fields),
};

