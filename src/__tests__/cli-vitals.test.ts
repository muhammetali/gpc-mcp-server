import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../auth.js', () => ({
  getAccessToken: vi.fn().mockResolvedValue('mock-access-token'),
}));

async function runCli(argv: string[]) {
  const { run } = await import('../cli.js');
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, (s) => out.push(s), (s) => err.push(s));
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('gpc-vitals CLI', () => {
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

  it('issues --json prints one parseable JSON document and exits 0', async () => {
    global.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      errorIssues: [{ name: 'apps/com.example.myapp/abc', type: 'CRASH', distinctUsers: '2', errorReportCount: '3' }],
    }), { status: 200 }));
    const r = await runCli(['issues', '--json', '--type', 'CRASH', '--days', '7']);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.out);
    expect(parsed.issues[0]).toMatchObject({ id: 'abc', type: 'CRASH', distinctUsers: 2 });
    expect(parsed.filter).toBe('errorIssueType = CRASH');
    expect(r.err).toBe('');
  });

  it('reports <id> --json returns the sample report', async () => {
    global.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      errorReports: [{ name: 'apps/x/r1', type: 'ANR', reportText: 'main tid=1', osVersion: { apiLevel: '33' } }],
    }), { status: 200 }));
    const r = await runCli(['reports', 'abc123', '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).reports[0]).toMatchObject({ type: 'ANR', reportText: 'main tid=1', apiLevel: 33 });
  });

  it('a 403 exits 1 with a single JSON error line on stderr and nothing on stdout', async () => {
    global.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: { code: 403, message: 'no permission', status: 'PERMISSION_DENIED' },
    }), { status: 403 }));
    const r = await runCli(['issues', '--json']);
    expect(r.code).toBe(1);
    expect(r.out).toBe('');
    const e = JSON.parse(r.err);
    expect(e.error.status).toBe(403);
    expect(e.error.message).toMatch(/access denied/i);
  });

  it('usage errors exit 2 and never touch the network', async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock;
    for (const argv of [[], ['nope'], ['issues', '--type', 'BOGUS'], ['issues', '--days', 'x'], ['reports'], ['issues', '--bogus']]) {
      const r = await runCli(argv);
      expect(r.code, argv.join(' ')).toBe(2);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
