import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../auth.js', () => ({
  getAccessToken: vi.fn().mockResolvedValue('mock-access-token'),
}));

const ISSUE = {
  name: 'apps/com.example.myapp/5d55f1be81669c4dba813739e7ded1d0',
  type: 'CRASH',
  cause: '[libflutter.so] DLRT_GetFfiCallbackMetadata',
  location: 'SIGABRT',
  errorReportCount: '8',
  distinctUsers: '5',
  lastErrorReportTime: '2026-11-17T10:00:00Z',
  issueUri: 'https://play.google.com/console/x',
  firstOsVersion: { apiLevel: '30' },
  lastOsVersion: { apiLevel: '36' },
  firstAppVersion: { versionCode: '218' },
  lastAppVersion: { versionCode: '221' },
  distinctUsersPercent: { value: '40.0000' },
  sampleErrorReports: ['apps/com.example.myapp/abc'],
};

const ANR_ISSUE = {
  name: 'apps/com.example.myapp/7b95df37674fb6999373ebcb2c26e5c2',
  type: 'APPLICATION_NOT_RESPONDING',
  cause: 'Native method - nativePollOnce',
  location: 'Input dispatching timed out',
  errorReportCount: '1',
  distinctUsers: '1',
};

const REPORT = {
  name: 'apps/com.example.myapp/reportid1',
  type: 'CRASH',
  reportText: 'backtrace:\n  #00 pc 0x1 libc.so (abort+164)',
  issue: 'apps/com.example.myapp/errorIssues/5d55f1be81669c4dba813739e7ded1d0',
  eventTime: '2026-11-16T14:00:00Z',
  deviceModel: { deviceId: { buildBrand: 'Itel', buildDevice: 'itel-S661LP' }, marketingName: 'Itel Vision 3' },
  osVersion: { apiLevel: '30' },
  appVersion: { versionCode: '220' },
};

describe('tools/vitals pure helpers', () => {
  it('buildWindow ends yesterday (UTC) and spans exactly N days', async () => {
    const { buildWindow } = await import('../tools/vitals.js');
    const w = buildWindow(28, new Date('2026-12-04T10:30:00Z'));
    expect(w).toEqual({ startDate: '2026-11-06', endDate: '2026-12-03' });
    expect(buildWindow(1, new Date('2026-12-04T23:59:59Z'))).toEqual({ startDate: '2026-12-03', endDate: '2026-12-03' });
  });

  it('buildWindow rejects out-of-range days', async () => {
    const { buildWindow } = await import('../tools/vitals.js');
    expect(() => buildWindow(0)).toThrow(/days/);
    expect(() => buildWindow(366)).toThrow(/days/);
    expect(() => buildWindow(1.5)).toThrow(/days/);
  });

  it('intervalParams uses UTC daily boundaries', async () => {
    const { intervalParams } = await import('../tools/vitals.js');
    const p = intervalParams({ startDate: '2026-11-06', endDate: '2026-12-03' });
    expect(p['interval.startTime.month']).toBe('11');
    expect(p['interval.startTime.day']).toBe('6');
    expect(p['interval.endTime.year']).toBe('2026');
    expect(p['interval.endTime.timeZone.id']).toBe('UTC');
    expect(p['interval.startTime.timeZone.id']).toBe('UTC');
  });

  it('buildIssueFilter combines type and versionCode; null when empty', async () => {
    const { buildIssueFilter } = await import('../tools/vitals.js');
    expect(buildIssueFilter({})).toBeNull();
    expect(buildIssueFilter({ type: 'anr' })).toBe('errorIssueType = ANR');
    expect(buildIssueFilter({ type: 'CRASH', versionCode: 240 })).toBe('errorIssueType = CRASH AND versionCode = 240');
  });

  it('buildIssueFilter rejects injection-shaped input', async () => {
    const { buildIssueFilter } = await import('../tools/vitals.js');
    expect(() => buildIssueFilter({ type: 'CRASH OR errorIssueType = ANR' })).toThrow(/type/);
    expect(() => buildIssueFilter({ versionCode: '1 OR versionCode = 2' })).toThrow(/versionCode/);
  });

  it('validateIssueId accepts a bare id or resource name, rejects filter characters', async () => {
    const { validateIssueId } = await import('../tools/vitals.js');
    expect(validateIssueId('abc123')).toBe('abc123');
    expect(validateIssueId('apps/com.x/errorIssues/abc123')).toBe('abc123');
    expect(() => validateIssueId('abc OR errorIssueId = 1')).toThrow(/Invalid issue id/);
    expect(() => validateIssueId('')).toThrow(/Invalid issue id/);
  });

  it('normalizeIssue maps ANR enum and numeric strings', async () => {
    const { normalizeIssue } = await import('../tools/vitals.js');
    const a = normalizeIssue(ISSUE);
    expect(a).toMatchObject({
      id: '5d55f1be81669c4dba813739e7ded1d0', type: 'CRASH', distinctUsers: 5, errorReportCount: 8,
      distinctUsersPercent: 40, firstVersionCode: 218, lastVersionCode: 221, firstApiLevel: 30, lastApiLevel: 36,
    });
    const b = normalizeIssue(ANR_ISSUE);
    expect(b.type).toBe('ANR');
    expect(b.firstVersionCode).toBeNull();
    expect(b.distinctUsersPercent).toBeNull();
  });

  it('normalizeReport extracts device, API level, versionCode and issue id', async () => {
    const { normalizeReport } = await import('../tools/vitals.js');
    expect(normalizeReport(REPORT)).toMatchObject({
      issueId: '5d55f1be81669c4dba813739e7ded1d0', deviceBrand: 'Itel', deviceModel: 'itel-S661LP',
      deviceMarketingName: 'Itel Vision 3', apiLevel: 30, versionCode: 220, type: 'CRASH',
    });
  });
});

describe('tools/vitals API calls', () => {
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
    vi.resetModules();
    process.env.GOOGLE_PLAY_PACKAGE_NAME = 'com.example.myapp';
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('getErrorIssues hits errorIssues:search with interval, filter, ordering and bearer token', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ errorIssues: [ISSUE, ANR_ISSUE] }), { status: 200 }));
    global.fetch = fetchMock;
    const { getErrorIssues } = await import('../tools/vitals.js');
    const r = await getErrorIssues({ type: 'CRASH', versionCode: '221', days: 7, now: new Date('2026-12-04T00:00:00Z') });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe('https://playdeveloperreporting.googleapis.com/v1beta1/apps/com.example.myapp/errorIssues:search');
    expect(u.searchParams.get('filter')).toBe('errorIssueType = CRASH AND versionCode = 221');
    expect(u.searchParams.get('orderBy')).toBe('distinctUsers desc');
    expect(u.searchParams.get('interval.startTime.day')).toBe('27');
    expect(u.searchParams.get('interval.endTime.day')).toBe('3');
    expect(u.searchParams.get('interval.endTime.timeZone.id')).toBe('UTC');
    expect(init.headers.Authorization).toBe('Bearer mock-access-token');
    expect(r.issues).toHaveLength(2);
    expect(r.issues[1].type).toBe('ANR');
    expect(r.truncated).toBe(false);
    expect(r.window).toEqual({ startDate: '2026-11-27', endDate: '2026-12-03' });
  });

  it('getErrorIssues follows nextPageToken and stops at the limit (truncated)', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errorIssues: [ISSUE], nextPageToken: 'tok2' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errorIssues: [ANR_ISSUE], nextPageToken: 'tok3' }), { status: 200 }));
    global.fetch = fetchMock;
    const { getErrorIssues } = await import('../tools/vitals.js');
    const r = await getErrorIssues({ limit: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(new URL(fetchMock.mock.calls[1][0]).searchParams.get('pageToken')).toBe('tok2');
    expect(new URL(fetchMock.mock.calls[1][0]).searchParams.get('pageSize')).toBe('1');
    expect(r.issues).toHaveLength(2);
    expect(r.truncated).toBe(true);
  });

  it('getErrorReports filters by issue id and returns the stack trace text', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ errorReports: [REPORT] }), { status: 200 }));
    global.fetch = fetchMock;
    const { getErrorReports } = await import('../tools/vitals.js');
    const r = await getErrorReports({ issueId: 'apps/com.example.myapp/errorIssues/5d55f1be81669c4dba813739e7ded1d0' });
    const u = new URL(fetchMock.mock.calls[0][0]);
    expect(u.pathname).toBe('/v1beta1/apps/com.example.myapp/errorReports:search');
    expect(u.searchParams.get('filter')).toBe('errorIssueId = 5d55f1be81669c4dba813739e7ded1d0');
    expect(r.reports[0].reportText).toContain('abort+164');
    expect(r.reports[0].deviceMarketingName).toBe('Itel Vision 3');
  });

  it('getErrorReports never calls the API with an unsafe issue id', async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock;
    const { getErrorReports } = await import('../tools/vitals.js');
    await expect(getErrorReports({ issueId: 'a OR errorIssueType = ANR' })).rejects.toThrow(/Invalid issue id/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('403 becomes an actionable permission error carrying the status', async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 403, message: 'The caller does not have permission', status: 'PERMISSION_DENIED' } }), { status: 403 }),
    );
    const { getErrorIssues } = await import('../tools/vitals.js');
    await expect(getErrorIssues()).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/vitals data.*Reporting API/s),
    });
  });

  it('other API errors keep their status and do not leak the token', async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 400, message: 'bad interval', status: 'INVALID_ARGUMENT' } }), { status: 400 }),
    );
    const { getErrorIssues } = await import('../tools/vitals.js');
    const err: any = await getErrorIssues().catch((e) => e);
    expect(err.status).toBe(400);
    expect(err.message).toContain('bad interval');
    expect(err.message).not.toContain('mock-access-token');
  });
});

describe('tools/vitals markdown', () => {
  it('formatIssuesMarkdown renders a table and the empty case', async () => {
    const { formatIssuesMarkdown, normalizeIssue } = await import('../tools/vitals.js');
    const window = { startDate: '2026-11-06', endDate: '2026-12-03' };
    const md = formatIssuesMarkdown({ packageName: 'com.example.myapp', window, filter: null, truncated: false, issues: [normalizeIssue(ISSUE)] });
    expect(md).toContain('5d55f1be81669c4dba813739e7ded1d0');
    expect(md).toContain('218-221');
    expect(md).toContain('| CRASH |');
    expect(formatIssuesMarkdown({ packageName: 'p', window, filter: null, truncated: false, issues: [] })).toContain('No error issues');
  });

  it('formatReportsMarkdown prints device and the stack trace in a code block', async () => {
    const { formatReportsMarkdown, normalizeReport } = await import('../tools/vitals.js');
    const window = { startDate: '2026-11-06', endDate: '2026-12-03' };
    const md = formatReportsMarkdown({ packageName: 'p', window, issueId: 'abc', truncated: false, reports: [normalizeReport(REPORT)] });
    expect(md).toContain('Itel Itel Vision 3');
    expect(md).toContain('API level: 30');
    expect(md).toContain('```\nbacktrace:');
  });
});
