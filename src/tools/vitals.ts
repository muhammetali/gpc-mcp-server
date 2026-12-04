import { gpcGet, getPackageName, GPCClientError, escapeMarkdown } from '../client.js';
import { REPORTING_API_BASE_URL, MAX_PAGES } from '../constants.js';

// Android vitals error clusters (Play Developer Reporting API v1beta1):
//   apps/{app}/errorIssues:search   -> grouped crash / ANR / non-fatal issues
//   apps/{app}/errorReports:search  -> individual reports (stack trace, device, OS)
// Read-only. Used by the MCP tools (index.ts) and the `gpc-vitals` CLI (cli.ts).
// `gpc_crash_report` (reports.ts) only gives rates; this module gives the *stack traces*.

export const ISSUE_TYPES = ['CRASH', 'ANR', 'NON_FATAL'] as const;
export type IssueType = (typeof ISSUE_TYPES)[number];

export const DEFAULT_DAYS = 28;
export const MAX_DAYS = 365;
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 1000; // API page size ceiling

// Play vitals data lags ~1 day; the daily interval must end on a day that already has data.
const DATA_LAG_DAYS = 1;

export interface VitalsWindow {
  startDate: string; // YYYY-MM-DD (UTC, inclusive)
  endDate: string; // YYYY-MM-DD (UTC)
}

export interface ErrorIssue {
  id: string;
  type: IssueType | string;
  cause: string;
  location: string;
  errorReportCount: number;
  distinctUsers: number;
  distinctUsersPercent: number | null;
  lastErrorReportTime: string | null;
  firstVersionCode: number | null;
  lastVersionCode: number | null;
  firstApiLevel: number | null;
  lastApiLevel: number | null;
  issueUri: string | null;
}

export interface ErrorReport {
  id: string;
  issueId: string | null;
  type: IssueType | string;
  eventTime: string | null;
  reportText: string;
  deviceBrand: string | null;
  deviceModel: string | null;
  deviceMarketingName: string | null;
  apiLevel: number | null;
  versionCode: number | null;
}

export interface ErrorIssuesResult {
  packageName: string;
  window: VitalsWindow;
  filter: string | null;
  truncated: boolean;
  issues: ErrorIssue[];
}

export interface ErrorReportsResult {
  packageName: string;
  window: VitalsWindow;
  issueId: string;
  truncated: boolean;
  reports: ErrorReport[];
}

// ---------- pure helpers (unit-tested without network) ----------

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function buildWindow(days: number, now: Date = new Date()): VitalsWindow {
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    throw new Error(`days must be an integer between 1 and ${MAX_DAYS} (got ${days})`);
  }
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  end.setUTCDate(end.getUTCDate() - DATA_LAG_DAYS);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - (days - 1));
  return { startDate: ymd(start), endDate: ymd(end) };
}

// Page params for the `interval` query message. Daily aggregation needs a UTC (or
// America/Los_Angeles) time zone; UTC keeps the window equal to buildWindow().
export function intervalParams(window: VitalsWindow): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [prefix, date] of [['startTime', window.startDate], ['endTime', window.endDate]] as const) {
    const [year, month, day] = date.split('-').map(Number);
    out[`interval.${prefix}.year`] = String(year);
    out[`interval.${prefix}.month`] = String(month);
    out[`interval.${prefix}.day`] = String(day);
    out[`interval.${prefix}.hours`] = '0';
    out[`interval.${prefix}.timeZone.id`] = 'UTC';
  }
  return out;
}

export function buildIssueFilter(opts: { type?: string; versionCode?: number | string }): string | null {
  const parts: string[] = [];
  if (opts.type !== undefined) {
    const type = String(opts.type).toUpperCase();
    if (!(ISSUE_TYPES as readonly string[]).includes(type)) {
      throw new Error(`type must be one of ${ISSUE_TYPES.join(', ')} (got "${opts.type}")`);
    }
    parts.push(`errorIssueType = ${type}`);
  }
  if (opts.versionCode !== undefined && opts.versionCode !== '') {
    const code = String(opts.versionCode);
    if (!/^\d{1,10}$/.test(code)) {
      throw new Error(`versionCode must be a positive integer (got "${code}")`);
    }
    parts.push(`versionCode = ${code}`);
  }
  return parts.length ? parts.join(' AND ') : null;
}

// Issue ids are opaque hex strings, but the id is interpolated into a filter, so allow
// only a conservative alphabet (no spaces/quotes/operators).
export function validateIssueId(raw: string): string {
  // Accept either the bare id or the full resource name `apps/<pkg>/errorIssues/<id>`.
  const id = raw.split('/').pop() ?? '';
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    throw new Error(`Invalid issue id "${raw.slice(0, 40)}"`);
  }
  return id;
}

function num(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeType(t: unknown): string {
  const s = typeof t === 'string' ? t : '';
  return s === 'APPLICATION_NOT_RESPONDING' ? 'ANR' : s || 'UNKNOWN';
}

export function normalizeIssue(raw: any): ErrorIssue {
  return {
    id: String(raw?.name ?? '').split('/').pop() ?? '',
    type: normalizeType(raw?.type),
    cause: raw?.cause ?? '',
    location: raw?.location ?? '',
    errorReportCount: num(raw?.errorReportCount) ?? 0,
    distinctUsers: num(raw?.distinctUsers) ?? 0,
    distinctUsersPercent: num(raw?.distinctUsersPercent?.value),
    lastErrorReportTime: raw?.lastErrorReportTime ?? null,
    firstVersionCode: num(raw?.firstAppVersion?.versionCode),
    lastVersionCode: num(raw?.lastAppVersion?.versionCode),
    firstApiLevel: num(raw?.firstOsVersion?.apiLevel),
    lastApiLevel: num(raw?.lastOsVersion?.apiLevel),
    issueUri: raw?.issueUri ?? null,
  };
}

export function normalizeReport(raw: any): ErrorReport {
  const device = raw?.deviceModel ?? {};
  return {
    id: String(raw?.name ?? '').split('/').pop() ?? '',
    issueId: raw?.issue ? String(raw.issue).split('/').pop() ?? null : null,
    type: normalizeType(raw?.type),
    eventTime: raw?.eventTime ?? null,
    reportText: raw?.reportText ?? '',
    deviceBrand: device.deviceId?.buildBrand ?? null,
    deviceModel: device.deviceId?.buildDevice ?? null,
    deviceMarketingName: device.marketingName ?? null,
    apiLevel: num(raw?.osVersion?.apiLevel),
    versionCode: num(raw?.appVersion?.versionCode),
  };
}

// 403 here almost always means a missing Play Console permission or a disabled API, not a bad request.
function explainVitalsError(e: unknown): Error {
  if (e instanceof GPCClientError && (e.status === 403 || e.status === 401)) {
    const err: any = new Error(
      `Play vitals access denied (${e.status}): the service account needs the Play Console permission ` +
        `to view app quality / vitals data, and the Google Play Developer Reporting API must be enabled ` +
        `in its Cloud project. (${e.error.message})`,
    );
    err.status = e.status;
    return err;
  }
  if (e instanceof GPCClientError) {
    const err: any = new Error(e.message);
    err.status = e.status;
    return err;
  }
  return e instanceof Error ? e : new Error(String(e));
}

async function searchPaged(
  path: string,
  field: 'errorIssues' | 'errorReports',
  params: Record<string, string>,
  limit: number,
): Promise<{ items: any[]; truncated: boolean }> {
  const items: any[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const remaining = limit - items.length;
    const res: any = await gpcGet(
      path,
      {
        ...params,
        pageSize: String(Math.min(remaining, MAX_LIMIT)),
        ...(pageToken ? { pageToken } : {}),
      },
      REPORTING_API_BASE_URL,
    );
    items.push(...(res?.[field] ?? []));
    pageToken = res?.nextPageToken || undefined;
    if (!pageToken) return { items, truncated: false };
    if (items.length >= limit) return { items: items.slice(0, limit), truncated: true };
  }
  return { items, truncated: true };
}

function checkLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`limit must be a positive integer (got ${limit})`);
  }
}

// ---------- API calls ----------

export async function getErrorIssues(opts: {
  type?: string;
  versionCode?: number | string;
  days?: number;
  limit?: number;
  now?: Date;
} = {}): Promise<ErrorIssuesResult> {
  const pkg = getPackageName();
  const window = buildWindow(opts.days ?? DEFAULT_DAYS, opts.now);
  const filter = buildIssueFilter(opts);
  const limit = opts.limit ?? DEFAULT_LIMIT;
  checkLimit(limit);
  try {
    const { items, truncated } = await searchPaged(
      `/apps/${pkg}/errorIssues:search`,
      'errorIssues',
      {
        ...intervalParams(window),
        ...(filter ? { filter } : {}),
        orderBy: 'distinctUsers desc',
      },
      limit,
    );
    return { packageName: pkg, window, filter, truncated, issues: items.map(normalizeIssue) };
  } catch (e) {
    throw explainVitalsError(e);
  }
}

export async function getErrorReports(opts: {
  issueId: string;
  days?: number;
  limit?: number;
  now?: Date;
}): Promise<ErrorReportsResult> {
  const pkg = getPackageName();
  const issueId = validateIssueId(opts.issueId);
  const window = buildWindow(opts.days ?? DEFAULT_DAYS, opts.now);
  const limit = opts.limit ?? 1;
  checkLimit(limit);
  try {
    const { items, truncated } = await searchPaged(
      `/apps/${pkg}/errorReports:search`,
      'errorReports',
      { ...intervalParams(window), filter: `errorIssueId = ${issueId}` },
      limit,
    );
    return { packageName: pkg, window, issueId, truncated, reports: items.map(normalizeReport) };
  } catch (e) {
    throw explainVitalsError(e);
  }
}

// ---------- Markdown rendering (MCP tools and CLI without --json) ----------

export function formatIssuesMarkdown(r: ErrorIssuesResult): string {
  let md = `## Android vitals error issues: ${r.window.startDate} to ${r.window.endDate}\n\n`;
  md += `App: \`${r.packageName}\`${r.filter ? ` | filter: \`${r.filter}\`` : ''}\n\n`;
  if (r.issues.length === 0) {
    return md + 'No error issues in this window.\n';
  }
  md += `| Issue | Type | Cause | Location | Users | Reports | Versions | Last seen |\n`;
  md += `|-------|------|-------|----------|-------|---------|----------|-----------|\n`;
  for (const i of r.issues) {
    const versions = `${i.firstVersionCode ?? '?'}-${i.lastVersionCode ?? '?'}`;
    md += `| \`${i.id}\` | ${i.type} | ${escapeMarkdown(i.cause).slice(0, 120)} | ${escapeMarkdown(i.location).slice(0, 60)} | ${i.distinctUsers} | ${i.errorReportCount} | ${versions} | ${i.lastErrorReportTime ?? '-'} |\n`;
  }
  if (r.truncated) md += `\n> More issues exist than the limit; raise the limit to see them.\n`;
  md += `\nUse gpc_vitals_error_reports with an issue id for a sample stack trace.\n`;
  return md;
}

export function formatReportsMarkdown(r: ErrorReportsResult): string {
  let md = `## Sample error reports for issue \`${r.issueId}\` (${r.window.startDate} to ${r.window.endDate})\n\n`;
  if (r.reports.length === 0) {
    return md + 'No error reports for this issue in this window.\n';
  }
  r.reports.forEach((rep, idx) => {
    const device = [rep.deviceBrand, rep.deviceMarketingName || rep.deviceModel].filter(Boolean).join(' ') || 'unknown device';
    md += `### Report ${idx + 1}: ${rep.type}\n\n`;
    md += `- Event: ${rep.eventTime ?? '-'}\n- Device: ${device}\n- Android API level: ${rep.apiLevel ?? '-'}\n- App versionCode: ${rep.versionCode ?? '-'}\n\n`;
    md += '```\n' + rep.reportText + '\n```\n\n';
  });
  return md;
}
