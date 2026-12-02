/**
 * Secrets for `social:buffer`: the process environment first, then the studio's
 * `.env.local` (gitignored). A tiny parser, so the studio needs no dotenv.
 *
 * Nothing here prints, logs or returns a secret in an error message. Errors name the
 * variable and the file it belongs in, never its value.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** The `.env.local` a command reads when it isn't told which: the one in the folder it runs from. */
export const defaultEnvFile = () => path.join(process.cwd(), ".env.local");

/**
 * Parse dotenv text: `KEY=value` per line, optional `export `, blank lines and `#` comments
 * skipped. A value in single or double quotes is taken as written (a double-quoted `\n` is a
 * newline); an unquoted value loses a trailing ` # comment` and surrounding spaces.
 */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const name = m[1]!;
    let value = m[2]!;
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.indexOf(quote, 1) > 0) {
      value = value.slice(1, value.indexOf(quote, 1));
      if (quote === '"') value = value.replace(/\\n/g, "\n");
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    out[name] = value;
  }
  return out;
}

export interface EnvSources {
  env?: Record<string, string | undefined>;
  /** The `.env.local` text; read from `envFile` when left out. */
  file?: string | null;
  /** Where `.env.local` is: `defaultEnvFile()` when left out. */
  envFile?: string;
}

const fileText = (sources: EnvSources) => {
  if (sources.file !== undefined) return sources.file;
  const file = sources.envFile ?? defaultEnvFile();
  return existsSync(file) ? readFileSync(file, "utf8") : null;
};

/**
 * The first non-empty value among `names`: every name in the process environment, then
 * every name in `.env.local`. So `BUFFER_API_KEY` in the shell beats `BUFFER_KEY` in the
 * shell, which beats either in the file.
 */
export function envValue(names: readonly string[], sources: EnvSources = {}): string | undefined {
  const env = sources.env ?? process.env;
  for (const name of names) {
    const v = env[name]?.trim();
    if (v) return v;
  }
  const text = fileText(sources);
  if (!text) return undefined;
  const parsed = parseEnv(text);
  for (const name of names) {
    const v = parsed[name]?.trim();
    if (v) return v;
  }
  return undefined;
}

export const BUFFER_KEY_NAMES = ["BUFFER_API_KEY", "BUFFER_KEY"] as const;

/** The Buffer API key, or an error saying where to put one. */
export function bufferKey(sources: EnvSources = {}): string {
  const key = envValue(BUFFER_KEY_NAMES, sources);
  if (key) return key;
  throw new Error(
    `No Buffer API key. Create one at https://publish.buffer.com/settings/api and add BUFFER_API_KEY=… (or BUFFER_KEY=…) to ${sources.envFile ?? defaultEnvFile()}, which is gitignored.`,
  );
}

/** The store a Blob read-write token opens: tokens are `vercel_blob_rw_<store id>_<secret>`. */
export const tokenStoreId = (token: string): string | undefined => token.split("_")[3] || undefined;
