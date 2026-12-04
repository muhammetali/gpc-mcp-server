#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { realpathSync } from 'fs';
import { fileURLToPath } from 'url';
import {
  getErrorIssues, getErrorReports, formatIssuesMarkdown, formatReportsMarkdown,
  ISSUE_TYPES, DEFAULT_DAYS, DEFAULT_LIMIT,
} from './tools/vitals.js';

// `gpc-vitals`: Android vitals error issues / sample stack traces for scripts and CI.
// Same code path as the gpc_vitals_error_issues / gpc_vitals_error_reports MCP tools.
// Credentials and package come from the environment (GOOGLE_PLAY_SERVICE_ACCOUNT_JSON, GOOGLE_PLAY_PACKAGE_NAME),
// exactly like the MCP server. Read-only. Exit codes: 0 ok, 1 API/runtime error, 2 usage error.
// With --json: result on stdout; on failure stdout stays empty and ONE line {"error":{"status":N|null,"message":"..."}} goes to stderr.

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(__dirname, '..', '.env') });

const USAGE = `Usage:
  gpc-vitals issues  [--type CRASH|ANR|NON_FATAL] [--version-code N] [--days ${DEFAULT_DAYS}] [--limit ${DEFAULT_LIMIT}] [--json]
  gpc-vitals reports <issue-id> [--days ${DEFAULT_DAYS}] [--limit 1] [--json]

Environment: GOOGLE_PLAY_SERVICE_ACCOUNT_JSON (path), GOOGLE_PLAY_PACKAGE_NAME`;

class UsageError extends Error {}

function intFlag(name: string, raw: string | undefined, fallback: number | undefined): number | undefined {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw new UsageError(`--${name} must be a positive integer (got "${raw.slice(0, 20)}")`);
  return Number(raw);
}

export async function run(argv: string[], out: (s: string) => void, err: (s: string) => void): Promise<number> {
  let json = false;
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        type: { type: 'string' },
        'version-code': { type: 'string' },
        days: { type: 'string' },
        limit: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    json = values.json === true;
    const [command, ...rest] = positionals;
    if (values.help || !command) {
      out(USAGE);
      return values.help ? 0 : 2;
    }
    const days = intFlag('days', values.days, undefined);
    const limit = intFlag('limit', values.limit, undefined);

    if (command === 'issues') {
      if (rest.length) throw new UsageError('issues takes no positional arguments');
      if (values.type !== undefined && !(ISSUE_TYPES as readonly string[]).includes(values.type.toUpperCase())) {
        throw new UsageError(`--type must be one of ${ISSUE_TYPES.join(', ')}`);
      }
      const result = await getErrorIssues({ type: values.type, versionCode: values['version-code'], days, limit });
      out(json ? JSON.stringify(result) : formatIssuesMarkdown(result));
      return 0;
    }
    if (command === 'reports') {
      if (rest.length !== 1) throw new UsageError('reports needs exactly one <issue-id>');
      const result = await getErrorReports({ issueId: rest[0], days, limit });
      out(json ? JSON.stringify(result) : formatReportsMarkdown(result));
      return 0;
    }
    throw new UsageError(`unknown command "${command.slice(0, 20)}"`);
  } catch (e: any) {
    if (e instanceof UsageError || e?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' || e?.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
      err(`${e.message}\n${USAGE}`);
      return 2;
    }
    const status = typeof e?.status === 'number' ? e.status : null;
    err(json ? JSON.stringify({ error: { status, message: String(e?.message ?? e) } }) : `Error: ${e?.message ?? e}`);
    return 1;
  }
}

// Only run when executed directly (tests import `run`).
// npm installs bins as symlinks, so compare real paths.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  run(process.argv.slice(2), (s) => process.stdout.write(s + '\n'), (s) => process.stderr.write(s + '\n')).then(
    (code) => { process.exitCode = code; },
  );
}
