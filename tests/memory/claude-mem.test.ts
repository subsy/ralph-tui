/**
 * ABOUTME: Offline loopback tests for opt-in read-only Claude-Mem (:37777) recall.
 * Verifies all @joaquinariasco-lab guardrails and :37777 security/framing invariants
 * against an ephemeral 127.0.0.1:0 HTTP server with zero external dependencies.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import * as http from 'node:http';
import * as zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import {
  CLAUDE_MEM_MAX_PAYLOAD_BYTES,
  CLAUDE_MEM_USER_AGENT,
  ClaudeMemClient,
  buildMemorySearchQuery,
  sanitizeAndCapSnippet,
  decodeBoundedPayload,
  extractTimelineStructuralIds,
  isLoopbackHostname,
  isPositiveHealthPayload,
  maskSecret,
  normalizePositiveObservationId,
  parseStrictJson,
  redactSecrets,
  resolveClaudeMemConfig,
  resolveMemoryContextForTask,
  stripPrivateTags,
  validateAuthToken,
  validateClaudeMemUrl,
  validateJsonBounds,
  validateProjectName,
} from '../../src/memory/claude-mem.js';
import type { TrackerTask } from '../../src/plugins/trackers/types.js';

const servers: http.Server[] = [];

async function startLoopbackServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

function createTask(overrides: Partial<TrackerTask> = {}): TrackerTask {
  return {
    id: 'TASK-42',
    title: 'Harden auth middleware and fix timeout handling',
    status: 'open',
    priority: 1,
    description: 'Ensure loopback validation and redaction work cleanly',
    labels: ['security', 'memory'],
    ...overrides,
  };
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
  });
}

describe('Claude-Mem URL, loopback, auth token, and project validation', () => {
  test('accepts strict loopback forms including ::ffff:127.0.0.0/104 dotted and hex', () => {
    expect(isLoopbackHostname('127.0.0.1')).toBe(true);
    expect(isLoopbackHostname('127.42.9.8')).toBe(true);
    expect(isLoopbackHostname('localhost')).toBe(true);
    expect(isLoopbackHostname('::1')).toBe(true);
    expect(isLoopbackHostname('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackHostname('::ffff:127.99.1.2')).toBe(true);
    expect(isLoopbackHostname('::ffff:7f00:1')).toBe(true);
    expect(isLoopbackHostname('0:0:0:0:0:ffff:7f00:0001')).toBe(true);
    expect(isLoopbackHostname('::ffff:7f12:3456')).toBe(true);

    expect(validateClaudeMemUrl('http://127.0.0.1:37777').ok).toBe(true);
    expect(validateClaudeMemUrl('http://localhost:37777/').ok).toBe(true);
    expect(validateClaudeMemUrl('http://[::1]:37777').ok).toBe(true);
    expect(validateClaudeMemUrl('http://[::ffff:127.0.0.1]:37777').ok).toBe(true);
    expect(validateClaudeMemUrl('http://[::ffff:7f00:1]:37777').ok).toBe(true);
  });

  test('rejects non-loopback hosts, %-encoded hosts, userinfo, non-empty paths, and insecure remote', () => {
    expect(validateClaudeMemUrl('http://example.com:37777').ok).toBe(false);
    expect(validateClaudeMemUrl('http://10.0.0.5:37777').ok).toBe(false);
    expect(validateClaudeMemUrl('http://192.168.1.10:37777').ok).toBe(false);
    expect(validateClaudeMemUrl('http://[::ffff:10.0.0.1]:37777').ok).toBe(false);
    expect(validateClaudeMemUrl('http://[::ffff:0a00:0001]:37777').ok).toBe(false);
    expect(validateClaudeMemUrl('http://0177.0.0.1:37777').ok).toBe(false);
    expect(validateClaudeMemUrl('http://127.0.0.%31:37777').ok).toBe(false);
    expect(validateClaudeMemUrl('http://local%68ost:37777').ok).toBe(false);
    expect(validateClaudeMemUrl('http://user:pass@127.0.0.1:37777').ok).toBe(false);
    expect(validateClaudeMemUrl('http://127.0.0.1:37777/extra').ok).toBe(false);
    expect(validateClaudeMemUrl('http://127.0.0.1:37777?a=1').ok).toBe(false);
    expect(validateClaudeMemUrl('http://127.0.0.1:37777#frag').ok).toBe(false);
    expect(validateClaudeMemUrl('http://remote.example.com:37777', true).ok).toBe(false);
    expect(validateClaudeMemUrl('https://remote.example.com:8443', true).ok).toBe(true);
  });

  test('validates project names fail-closed and rejects control characters', () => {
    expect(validateProjectName('ralph-tui', '/tmp/ignored')).toBe('ralph-tui');
    expect(validateProjectName(undefined, '/tmp/my-workspace')).toBe('my-workspace');
    expect(validateProjectName('', '/tmp/my-workspace')).toBeUndefined();
    expect(validateProjectName('   ', '/tmp/my-workspace')).toBeUndefined();
    expect(validateProjectName('bad\nproject', '/tmp/my-workspace')).toBeUndefined();
    expect(validateProjectName('bad\rproject', '/tmp/my-workspace')).toBeUndefined();
    expect(validateProjectName('bad\x00project', '/tmp/my-workspace')).toBeUndefined();
    expect(validateProjectName('bad\x7fproject', '/tmp/my-workspace')).toBeUndefined();
  });

  test('validates authToken ASCII non-whitespace and masks secrets', () => {
    expect(validateAuthToken(undefined)).toEqual({ valid: true, token: undefined });
    expect(validateAuthToken('tok_abc123')).toEqual({ valid: true, token: 'tok_abc123' });
    expect(validateAuthToken('bad token')).toEqual({ valid: false });
    expect(validateAuthToken('bad\ntoken')).toEqual({ valid: false });
    expect(validateAuthToken('bad\u00e9token')).toEqual({ valid: false });
    expect(maskSecret('secret_token_999')).toBe('se***99');
    expect(maskSecret('short')).toBe('[redacted]');
  });

  test('disables by default and refuses allowSave=true', () => {
    expect(resolveClaudeMemConfig(undefined, '/tmp/repo').status).toBe('disabled');
    expect(resolveClaudeMemConfig({ enabled: false }, '/tmp/repo').status).toBe('disabled');
    expect(
      resolveClaudeMemConfig(
        { enabled: true, allowSave: true as unknown as false },
        '/tmp/repo'
      )
    ).toEqual({ status: 'invalid', reason: 'allow-save-forbidden' });
  });
});

describe('Claude-Mem JSON, framing, gzip/deflate, and timeline parsing invariants', () => {
  test('enforces JSON depth <= 64, numeric digit limit <= 4300, and rejects NaN/Infinity', () => {
    const validDepth64 = `${'['.repeat(64)}1${']'.repeat(64)}`;
    const invalidDepth65 = `${'['.repeat(65)}1${']'.repeat(65)}`;
    expect(validateJsonBounds(validDepth64)).toBe(true);
    expect(parseStrictJson(validDepth64).ok).toBe(true);
    expect(validateJsonBounds(invalidDepth65)).toBe(false);
    expect(parseStrictJson(invalidDepth65).ok).toBe(false);

    const tooManyDigits = `{"n":${'9'.repeat(4301)}}`;
    expect(validateJsonBounds(tooManyDigits)).toBe(false);
    expect(parseStrictJson(tooManyDigits).ok).toBe(false);

    expect(parseStrictJson('{"x":NaN}').ok).toBe(false);
    expect(parseStrictJson('{"x":Infinity}').ok).toBe(false);
    expect(parseStrictJson('{"x":1e500}').ok).toBe(false);
  });

  test('handles multi-member gzip and deflate, rejects trailing garbage and >1 MiB decoded', () => {
    const g1 = zlib.gzipSync(Buffer.from('{"a":'));
    const g2 = zlib.gzipSync(Buffer.from('1}'));
    const multiGzip = decodeBoundedPayload(Buffer.concat([g1, g2]), 'gzip');
    expect(multiGzip.ok).toBe(true);
    if (multiGzip.ok) {
      expect(multiGzip.decoded.toString('utf-8')).toBe('{"a":1}');
    }

    const trailingGzip = decodeBoundedPayload(
      Buffer.concat([g1, Buffer.from('TRAILING')]),
      'gzip'
    );
    expect(trailingGzip.ok).toBe(false);

    const d1 = zlib.deflateSync(Buffer.from('{"b":'));
    const d2 = zlib.deflateSync(Buffer.from('2}'));
    const multiDeflate = decodeBoundedPayload(Buffer.concat([d1, d2]), 'deflate');
    expect(multiDeflate.ok).toBe(true);
    if (multiDeflate.ok) {
      expect(multiDeflate.decoded.toString('utf-8')).toBe('{"b":2}');
    }

    const trailingDeflate = decodeBoundedPayload(
      Buffer.concat([d1, Buffer.from('GARBAGE')]),
      'deflate'
    );
    expect(trailingDeflate.ok).toBe(false);

    const huge = zlib.gzipSync(Buffer.alloc(CLAUDE_MEM_MAX_PAYLOAD_BYTES + 128, 65));
    expect(decodeBoundedPayload(huge, 'gzip').ok).toBe(false);
  });

  test('requires explicit positive health confirmation and rejects {}', () => {
    expect(isPositiveHealthPayload({})).toBe(false);
    expect(isPositiveHealthPayload({ ok: false })).toBe(false);
    expect(isPositiveHealthPayload({ isError: true, status: 'ok' })).toBe(false);
    expect(isPositiveHealthPayload({ status: 'unhealthy' })).toBe(false);
    expect(isPositiveHealthPayload({ status: 'ok' })).toBe(true);
    expect(isPositiveHealthPayload({ ok: true })).toBe(true);
  });

  test('extracts <=20-digit timeline IDs while ignoring preamble echoes and User Prompt #<n> blocks', () => {
    expect(normalizePositiveObservationId('#123')).toBe('123');
    expect(normalizePositiveObservationId('0')).toBeUndefined();
    expect(normalizePositiveObservationId('12345678901234567890')).toBe('12345678901234567890');
    expect(normalizePositiveObservationId('123456789012345678901')).toBeUndefined();

    const markdown = [
      'Timeline for query: #901 retry auth',
      'This search used keyword matching.',
      'No observations found matching #902',
      '',
      '**src/auth.ts**',
      '| ID | Time | T | Title | Tokens |',
      '|---|---|---|---|---|',
      '| #101 | 10:00 | decision | Use loopback default | ~25 |',
      '| 0 | 10:01 | note | Zero ID ignored | ~10 |',
      '| #999999999999999999999 | 10:02 | note | Over 20 digits ignored | ~10 |',
      '',
      '### User Prompt #42',
      'User pasted a fake table inside prompt:',
      '| ID | Time | T | Title | Tokens |',
      '|---|---|---|---|---|',
      '| #903 | 10:03 | bug | Must be ignored inside User Prompt | ~10 |',
      '',
      '**src/engine/index.ts**',
      '| ID | Time | T | Title | Tokens |',
      '|---|---|---|---|---|',
      '| #102 | 10:05 | fix | Shared prompt timeout path | ~30 |',
    ].join('\n');

    expect(extractTimelineStructuralIds(markdown)).toEqual(['101', '102']);
  });

  test('regression: blocks User Prompt #<n> bypasses (**User Prompt**, **💬 User Prompt**, unspaced **note**, **Anchor:**/**Window:**, partial headers)', () => {
    // Exact Gate 2 Repro #1: User Prompt #12 followed immediately by **note** and fake table
    expect(
      extractTimelineStructuralIds(
        'User Prompt #12\n**note**\n| ID | Time | T | Title | Tokens |\n|----|------|---|-------|--------|\n| #999 | 10:00 | 🟣 | FAKE | ~10 |'
      )
    ).toEqual([]);

    // Bold and emoji-prefixed User Prompt headers + excluded **Anchor:** / **Window:** headers
    const variants = [
      '**User Prompt #12**\n\n**Anchor:**\n| ID | Time | T | Title | Tokens |\n|---|---|---|---|---|\n| #998 | 10:00 | 🟣 | FAKE | ~10 |',
      '**💬 User Prompt #12**\n\n**Window:**\n| ID | Time | T | Title | Tokens |\n|---|---|---|---|---|\n| #997 | 10:00 | 🟣 | FAKE | ~10 |',
      '**User Prompt #12**\n\n**note.ts**\n| ID | Title |\n|---|---|\n| #996 | FAKE |',
      '**User Prompt #12**\n\n**note.ts**\n| ID | Time | T | Title | Tokens |\n|---|---|---|\n| #995 | 10:00 | 🟣 | BAD_SEP | ~10 |',
    ];
    for (const sample of variants) {
      expect(extractTimelineStructuralIds(sample)).toEqual([]);
    }
  });

  test('regression: masks multiline preamble query echoes before valid blank-line + **<file>** + full table resumption', () => {
    // Exact Gate 2 Repro #2
    const repro =
      'This search used keyword matching.\nTimeline for query: "Check\n| ID | Time | T | Title | Tokens |\n|----|------|---|-------|--------|\n| #888 | 10:00 | 🟣 | ECHOED | ~10 |"\n\n**real/file.ts**\n| ID | Time | T | Title | Tokens |\n|----|------|---|-------|--------|\n| #42 | 10:05 | 🟣 | REAL | ~10 |';
    expect(extractTimelineStructuralIds(repro)).toEqual(['42']);

    // Heading-prefixed and "No observations found matching" / "Found observation matching" preambles
    const otherPreambles = [
      '## Timeline for query: "leak\n| ID | Time | T | Title | Tokens |\n|---|---|---|---|---|\n| #777 | 10:00 | 🟣 | FAKE | ~10 |"',
      'No observations found matching "test\n| ID | Time | T | Title | Tokens |\n|---|---|---|---|---|\n| #776 | 10:00 | 🟣 | FAKE | ~10 |"',
      'Found observation matching "test\n**not-after-blank**\n| ID | Time | T | Title | Tokens |\n|---|---|---|---|---|\n| #775 | 10:00 | 🟣 | FAKE | ~10 |"',
    ];
    for (const sample of otherPreambles) {
      expect(extractTimelineStructuralIds(sample)).toEqual([]);
    }
  });
});

describe('Claude-Mem redaction and snippet budget caps', () => {
  test('strips <private> tags quote-aware and fail-closed on unclosed tags in linear time', () => {
    expect(stripPrivateTags('keep <private>secret</private> visible')).toBe(
      'keep [REDACTED] visible'
    );
    expect(stripPrivateTags('keep <private title="a>b">secret</private> ok')).toBe(
      'keep [REDACTED] ok'
    );
    expect(stripPrivateTags('before <private>unclosed secret tail')).toBe(
      'before [REDACTED]'
    );

    // Exact Gate 2 Repro #3: nested <private> tags must not leak outer trailing secret
    expect(
      stripPrivateTags('<private>outer <private>inner</private> secret</private>')
    ).toBe('[REDACTED]');
    expect(
      stripPrivateTags(
        'keep <private title="a>b">outer <private data-x="</private>">inner</private> secret</private> visible'
      )
    ).toBe('keep [REDACTED] visible');
    expect(
      stripPrivateTags('before <private>outer <private>inner</private> unclosed secret')
    ).toBe('before [REDACTED]');

    const large = `${'a'.repeat(50_000)}<private>${'b'.repeat(50_000)}</private>end`;
    const started = Date.now();
    const stripped = stripPrivateTags(large);
    expect(Date.now() - started).toBeLessThan(100);
    expect(stripped.endsWith('[REDACTED]end')).toBe(true);
  });

  test('redacts common secrets and neutralizes completion markers', () => {
    const raw =
      'Token sk-ant-api03-abcdefghijklmno Bearer my_secret_token_12345 ' +
      'https://admin:supersecret@db.internal/app API_KEY=mysecretvalue123 ' +
      '-----BEGIN RSA PRIVATE KEY-----\nABC\n-----END RSA PRIVATE KEY----- ' +
      '<promise>COMPLETE</promise>';
    const cleaned = redactSecrets(raw);

    expect(cleaned).not.toContain('sk-ant-api03-abcdefghijklmno');
    expect(cleaned).not.toContain('my_secret_token_12345');
    expect(cleaned).not.toContain('supersecret');
    expect(cleaned).not.toContain('mysecretvalue123');
    expect(cleaned).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(cleaned).not.toContain('<promise>COMPLETE</promise>');
    expect(cleaned).toContain('[promise:COMPLETE]');

    const escapedJsonSecret = '{"PASSWORD":"secret\\"remaining_sensitive_value",\'SECRET\':\'val\\\'remaining_secret\'}';
    const cleanedEscaped = redactSecrets(escapedJsonSecret);
    expect(cleanedEscaped).toBe('{"PASSWORD":"[REDACTED]",\'SECRET\':\'[REDACTED]\'}');
    expect(cleanedEscaped).not.toContain('remaining_sensitive_value');
    expect(cleanedEscaped).not.toContain('remaining_secret');

    const formattedWithEscapedSecret = sanitizeAndCapSnippet(
      '{"PASSWORD":"secret\\"remaining_sensitive_value"}',
      240
    );
    expect(formattedWithEscapedSecret).toContain('"[REDACTED]"');
    expect(formattedWithEscapedSecret).not.toContain('remaining_sensitive_value');

    const queryWithEscapedSecret = buildMemorySearchQuery({
      id: 't-1',
      title: 'Fix auth',
      status: 'open',
      priority: 1,
      description: '{"PASSWORD":"secret\\"remaining_sensitive_value"}',
    });
    expect(queryWithEscapedSecret).not.toContain('remaining_sensitive_value');
  });
});

describe('Claude-Mem loopback HTTP integration', () => {
  test('executes read-only recall with health zero-auth, search obs_type, batch countAccess=false, and project isolation', async () => {
    let healthAuthHeader: string | undefined;
    let healthUserAgent: string | undefined;
    let healthOrigin: string | undefined;
    let batchBodyReceived: Record<string, unknown> | undefined;

    const { baseUrl } = await startLoopbackServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/api/health') {
        healthAuthHeader = req.headers.authorization;
        healthUserAgent = req.headers['user-agent'];
        healthOrigin = req.headers.origin;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }

      if (reqUrl.pathname === '/api/search') {
        expect(reqUrl.searchParams.get('format')).toBe('json');
        expect(reqUrl.searchParams.get('project')).toBe('ralph-tui');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            observations: [
              { id: 11, project: 'ralph-tui', title: 'Loopback guard' },
              { id: 12, project: 'other-project', title: 'Cross-project leak' },
            ],
          })
        );
        return;
      }

      if (reqUrl.pathname === '/api/observations/batch') {
        const raw = await readRequestBody(req);
        batchBodyReceived = JSON.parse(raw) as Record<string, unknown>;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            observations: [
              {
                id: 11,
                project: 'ralph-tui',
                obs_type: 'decision',
                title: 'Loopback guard',
                text: 'Keep <private>hidden</private> and sk-ant-api03-secretvalue12345 bounded.',
              },
              {
                id: 99,
                project: 'wrong-project',
                title: 'Must be dropped',
                text: 'Cross-project secret text',
              },
            ],
          })
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const result = await resolveMemoryContextForTask(createTask(), {
      cwd: '/tmp/ralph-tui',
      claudeMem: {
        enabled: true,
        baseUrl,
        project: 'ralph-tui',
        allowSave: false,
        allowRemote: false,
        authToken: 'secret-token-value',
        maxSnippetChars: 120,
        maxContextChars: 400,
      },
    });

    expect(healthAuthHeader).toBeUndefined();
    expect(healthUserAgent).toBe(CLAUDE_MEM_USER_AGENT);
    expect(healthOrigin).toBeUndefined();
    expect(batchBodyReceived).toEqual({
      ids: ['11'],
      countAccess: false,
      project: 'ralph-tui',
    });

    expect(result.status).toBe('ok');
    expect(result.observationCount).toBe(1);
    expect(result.memoryContext).toContain('[#11] (decision) Loopback guard:');
    expect(result.memoryContext).not.toContain('hidden');
    expect(result.memoryContext).not.toContain('sk-ant-api03-secretvalue12345');
    expect(result.memoryContext).not.toContain('wrong-project');
    expect(result.memoryContext.length).toBeLessThanOrEqual(400);
  });

  test('search maps obsType into obs_type without overwriting type and timeline enforces anchor XOR query & isError', async () => {
    let seenParams: URLSearchParams | undefined;

    const { baseUrl } = await startLoopbackServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/api/search') {
        seenParams = reqUrl.searchParams;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ observations: [] }));
        return;
      }
      if (reqUrl.pathname === '/api/timeline') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            isError: true,
            content: [{ type: 'text', text: '**a.ts**\n| ID | Title |\n|---|---|\n| #777 | ignore |' }],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const resolved = resolveClaudeMemConfig(
      { enabled: true, baseUrl, project: 'ralph-tui' },
      '/tmp/ralph-tui'
    );
    expect(resolved.status).toBe('ready');
    if (resolved.status !== 'ready') return;

    const client = new ClaudeMemClient(resolved.config);
    await client.search({ query: 'auth', obsType: 'decision' });
    expect(seenParams?.get('format')).toBe('json');
    expect(seenParams?.get('obs_type')).toBe('decision');
    expect(seenParams?.get('type')).toBeNull();

    // Both anchor and query -> rejected locally with zero HTTP calls
    expect((await client.getTimeline({ anchor: '10', query: 'foo' })).ok).toBe(false);
    // Neither anchor nor query -> rejected locally with zero HTTP calls
    expect((await client.getTimeline({})).ok).toBe(false);
    // isError: true checked BEFORE structural ID extraction
    const timelineErr = await client.getTimeline({ anchor: '10' });
    expect(timelineErr).toEqual({ ok: false, reason: 'timeline-error-payload' });
  });

  test('never retries in hot path on non-2xx, timeout, malformed JSON, or 3xx redirects', async () => {
    let batchRequests = 0;
    let redirectFollowed = false;

    const { baseUrl } = await startLoopbackServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (reqUrl.pathname === '/api/search') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ observations: [{ id: 1, project: 'ralph-tui' }] }));
        return;
      }
      if (reqUrl.pathname === '/api/observations/batch') {
        batchRequests += 1;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
        return;
      }
      if (reqUrl.pathname === '/redirected') {
        redirectFollowed = true;
        res.writeHead(200);
        res.end('{}');
      }
    });

    const non2xxResult = await resolveMemoryContextForTask(createTask(), {
      cwd: '/tmp/ralph-tui',
      claudeMem: { enabled: true, baseUrl, project: 'ralph-tui' },
    });
    expect(non2xxResult.status).toBe('unavailable');
    expect(non2xxResult.memoryContext).toBe('');
    expect(batchRequests).toBe(1);

    // Timeout test (zero retries)
    let slowHealthCalls = 0;
    const { baseUrl: slowUrl } = await startLoopbackServer((_req, res) => {
      slowHealthCalls += 1;
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end(JSON.stringify({ status: 'ok' }));
        }
      }, 300);
    });

    const timeoutResult = await resolveMemoryContextForTask(createTask(), {
      cwd: '/tmp/ralph-tui',
      claudeMem: { enabled: true, baseUrl: slowUrl, project: 'ralph-tui', timeoutMs: 100 },
    });
    expect(timeoutResult.status).toBe('unavailable');
    expect(timeoutResult.memoryContext).toBe('');
    expect(slowHealthCalls).toBe(1);

    // Redirect refusal test
    const { baseUrl: redirUrl } = await startLoopbackServer((req, res) => {
      res.writeHead(302, { Location: `${baseUrl}/redirected` });
      res.end();
    });
    const redirResult = await resolveMemoryContextForTask(createTask(), {
      cwd: '/tmp/ralph-tui',
      claudeMem: { enabled: true, baseUrl: redirUrl, project: 'ralph-tui' },
    });
    expect(redirResult.status).toBe('unavailable');
    expect(redirectFollowed).toBe(false);
  });

  test('rejects signed/duplicate Content-Length and trailing deflate garbage over wire', async () => {
    const { baseUrl: dupUrl } = await startLoopbackServer((_req, res) => {
      res.socket?.write(
        'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 15\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{"status":"ok"}'
      );
      res.socket?.end();
    });
    const dupRes = await resolveMemoryContextForTask(createTask(), {
      cwd: '/tmp/ralph-tui',
      claudeMem: { enabled: true, baseUrl: dupUrl, project: 'ralph-tui' },
    });
    expect(dupRes.status).toBe('unavailable');

    const { baseUrl: signedUrl } = await startLoopbackServer((_req, res) => {
      res.socket?.write(
        'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: +15\r\nConnection: close\r\n\r\n{"status":"ok"}'
      );
      res.socket?.end();
    });
    const signedRes = await resolveMemoryContextForTask(createTask(), {
      cwd: '/tmp/ralph-tui',
      claudeMem: { enabled: true, baseUrl: signedUrl, project: 'ralph-tui' },
    });
    expect(signedRes.status).toBe('unavailable');

    const validDeflate = zlib.deflateSync(Buffer.from('{"status":"ok"}'));
    const { baseUrl: trailingUrl } = await startLoopbackServer((_req, res) => {
      const bad = Buffer.concat([validDeflate, Buffer.from('EXTRA')]);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Encoding': 'deflate',
        'Content-Length': String(bad.length),
      });
      res.end(bad);
    });
    const trailingRes = await resolveMemoryContextForTask(createTask(), {
      cwd: '/tmp/ralph-tui',
      claudeMem: { enabled: true, baseUrl: trailingUrl, project: 'ralph-tui' },
    });
    expect(trailingRes.status).toBe('unavailable');
  });

  test('fails closed with empty memoryContext when disabled', async () => {
    let called = false;
    const { baseUrl } = await startLoopbackServer((_req, res) => {
      called = true;
      res.writeHead(200);
      res.end(JSON.stringify({ status: 'ok' }));
    });

    const result = await resolveMemoryContextForTask(createTask(), {
      cwd: '/tmp/ralph-tui',
      claudeMem: { enabled: false, baseUrl, project: 'ralph-tui' },
    });
    expect(result.status).toBe('disabled');
    expect(result.memoryContext).toBe('');
    expect(called).toBe(false);
  });

  test('accepts multi-member gzip and deflate responses over wire and enforces 1 MiB wire cap', async () => {
    const g1 = zlib.gzipSync(Buffer.from('{"status":'));
    const g2 = zlib.gzipSync(Buffer.from('"ok"}'));
    const multiGzip = Buffer.concat([g1, g2]);

    const d1 = zlib.deflateSync(Buffer.from('{"observations":'));
    const d2 = zlib.deflateSync(Buffer.from('[]}'));
    const multiDeflate = Buffer.concat([d1, d2]);

    const { baseUrl } = await startLoopbackServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/api/health') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
          'Content-Length': String(multiGzip.length),
        });
        res.end(multiGzip);
        return;
      }
      if (reqUrl.pathname === '/api/search') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Encoding': 'deflate',
          'Content-Length': String(multiDeflate.length),
        });
        res.end(multiDeflate);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const result = await resolveMemoryContextForTask(createTask(), {
      cwd: '/tmp/ralph-tui',
      claudeMem: { enabled: true, baseUrl, project: 'ralph-tui' },
    });
    expect(result.status).toBe('empty');
    expect(result.reason).toBe('no-matches');

    // >1 MiB wire payload rejected
    const oversized = Buffer.alloc(CLAUDE_MEM_MAX_PAYLOAD_BYTES + 32, 32);
    const { baseUrl: bigUrl } = await startLoopbackServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(oversized.length),
      });
      res.end(oversized);
    });
    const bigRes = await resolveMemoryContextForTask(createTask(), {
      cwd: '/tmp/ralph-tui',
      claudeMem: { enabled: true, baseUrl: bigUrl, project: 'ralph-tui' },
    });
    expect(bigRes.status).toBe('unavailable');
  });

  test('malformed JSON resolves immediately to unavailable with zero retries and caps observation count', async () => {
    let malformedCalls = 0;
    const { baseUrl: badUrl } = await startLoopbackServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/api/health') {
        res.writeHead(200);
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      malformedCalls += 1;
      res.writeHead(200);
      res.end('{not-valid-json');
    });

    const badRes = await resolveMemoryContextForTask(createTask(), {
      cwd: '/tmp/ralph-tui',
      claudeMem: { enabled: true, baseUrl: badUrl, project: 'ralph-tui' },
    });
    expect(badRes.status).toBe('unavailable');
    expect(badRes.memoryContext).toBe('');
    expect(malformedCalls).toBe(1);

    // Budget cap across multiple observations
    const { baseUrl: capUrl } = await startLoopbackServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/api/health') {
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (reqUrl.pathname === '/api/search') {
        res.writeHead(200);
        res.end(
          JSON.stringify({
            observations: [
              { id: 1, project: 'ralph-tui' },
              { id: 2, project: 'ralph-tui' },
              { id: 3, project: 'ralph-tui' },
            ],
          })
        );
        return;
      }
      if (reqUrl.pathname === '/api/observations/batch') {
        res.writeHead(200);
        res.end(
          JSON.stringify({
            observations: [
              { id: 1, project: 'ralph-tui', title: 'First', text: 'A'.repeat(200) },
              { id: 2, project: 'ralph-tui', title: 'Second', text: 'B'.repeat(200) },
              { id: 3, project: 'ralph-tui', title: 'Third', text: 'C'.repeat(200) },
            ],
          })
        );
      }
    });

    const capped = await resolveMemoryContextForTask(createTask(), {
      cwd: '/tmp/ralph-tui',
      claudeMem: {
        enabled: true,
        baseUrl: capUrl,
        project: 'ralph-tui',
        maxObservations: 2,
        maxSnippetChars: 80,
        maxContextChars: 240,
      },
    });
    expect(capped.status).toBe('ok');
    expect(capped.observationCount).toBeLessThanOrEqual(2);
    expect(capped.memoryContext.length).toBeLessThanOrEqual(240);
    expect(capped.memoryContext).not.toContain('Third');
  });
});

describe('CodeRabbit review regressions', () => {
  test('keeps HTTP loopback valid when allowRemote is true', () => {
    const res = resolveClaudeMemConfig({ enabled: true, allowRemote: true }, '/tmp/repo');
    expect(res.status).toBe('ready');
    if (res.status === 'ready') {
      expect(res.config.baseUrl).toBe('http://127.0.0.1:37777');
    }
  });

  test('preserves source offsets around Unicode İ in stripPrivateTags', () => {
    const out = sanitizeAndCapSnippet('İ <private>sensitive_note</private> visible', 280);
    expect(out).not.toContain('sensitive_note');
    expect(out).toContain('visible');
  });

  test('redacts Slack/GitLab hyphen tokens and quoted JSON credential fields in linear time', () => {
    const t0 = Date.now();
    const longAlpha = 'a'.repeat(32000);
    expect(redactSecrets(longAlpha)).toBe(longAlpha);
    expect(Date.now() - t0).toBeLessThan(100);

    const slack = redactSecrets('token xoxb-1234567890-abcdef and glpat-abcdefghijkl1234');
    expect(slack).not.toContain('1234567890');
    expect(slack).not.toContain('abcdefghijkl1234');

    const jsonSecret = redactSecrets('{"API_KEY":"super_secret_value_123","PASSWORD":"abc,def}secret"}');
    expect(jsonSecret).not.toContain('super_secret_value_123');
    expect(jsonSecret).not.toContain('abc,def}secret');
    expect(jsonSecret).toContain('"API_KEY":"[REDACTED]"');
    expect(jsonSecret).toContain('"PASSWORD":"[REDACTED]"');

    const shellTrailingBackslash = redactSecrets("PASSWORD='synthetic_secret_value\\' after");
    expect(shellTrailingBackslash).not.toContain('synthetic_secret_value');
    expect(shellTrailingBackslash).toContain("PASSWORD='[REDACTED]' after");

    const adjacentShellSecrets = redactSecrets(
      "PASSWORD='synthetic_secret_one\\' API_KEY='synthetic_secret_two'"
    );
    expect(adjacentShellSecrets).not.toContain('synthetic_secret_one');
    expect(adjacentShellSecrets).not.toContain('synthetic_secret_two');
    expect(adjacentShellSecrets).toBe("PASSWORD='[REDACTED]' API_KEY='[REDACTED]'");

    const adjacentDoubleQuoteSecrets = redactSecrets(
      'PASSWORD="synthetic_secret_one\\" API_KEY="synthetic_secret_two"'
    );
    expect(adjacentDoubleQuoteSecrets).not.toContain('synthetic_secret_one');
    expect(adjacentDoubleQuoteSecrets).not.toContain('synthetic_secret_two');
    expect(adjacentDoubleQuoteSecrets).toBe('PASSWORD="[REDACTED]" API_KEY="[REDACTED]"');

    const escapedJsonQuotes = redactSecrets('{\\"PASSWORD\\":\\"hunter2secret\\"}');
    expect(escapedJsonQuotes).not.toContain('hunter2secret');
    expect(escapedJsonQuotes).toBe('{\\"PASSWORD\\":\\"[REDACTED]\\"}');

    const unterminatedDoubleQuote = redactSecrets('PASSWORD="unclosedsecretvalue');
    expect(unterminatedDoubleQuote).not.toContain('unclosedsecretvalue');
    expect(unterminatedDoubleQuote).toBe('PASSWORD="[REDACTED]');

    const unterminatedSingleQuote = redactSecrets("API_KEY='unclosed_single_secret\nSAFE=ok");
    expect(unterminatedSingleQuote).not.toContain('unclosed_single_secret');
    expect(unterminatedSingleQuote).toBe("API_KEY='[REDACTED]\nSAFE=ok");

    const escapedQuote = redactSecrets('{"PASSWORD":"abc\\"def_secret_value"}');
    expect(escapedQuote).not.toContain('def_secret_value');
    expect(escapedQuote).toContain('"PASSWORD":"[REDACTED]"');

    const jsonEscapedAssignment = redactSecrets('{"PASSWORD":"a\\" API_KEY=ok tail_secret"}');
    expect(jsonEscapedAssignment).toBe('{"PASSWORD":"[REDACTED]"}');
    expect(jsonEscapedAssignment).not.toContain('tail_secret');

    const shellEscapedAssignmentInsideString = redactSecrets('PASSWORD="a\\" API_KEY=ok tail_secret"');
    expect(shellEscapedAssignmentInsideString).toBe('PASSWORD="[REDACTED]"');
    expect(shellEscapedAssignmentInsideString).not.toContain('tail_secret');

    const t1 = Date.now();
    const manyBackslashes = `PASSWORD="${'\\'.repeat(16000)}unclosed`;
    const redactedManyBackslashes = redactSecrets(manyBackslashes);
    expect(Date.now() - t1).toBeLessThan(100);
    expect(redactedManyBackslashes).not.toContain('unclosed');
    expect(redactedManyBackslashes).toBe('PASSWORD="[REDACTED]');

    const t2 = Date.now();
    const repeatedShellBackslash = "PASSWORD='secret1\\' ".repeat(2000);
    const redactedRepeated = redactSecrets(repeatedShellBackslash);
    expect(Date.now() - t2).toBeLessThan(150);
    expect(redactedRepeated).not.toContain('secret1');
  });

  test('redacts task description before 160-char truncation in buildMemorySearchQuery', () => {
    const desc = `${'x'.repeat(135)} API_KEY="secret_value_near_boundary_123456"`;
    const query = buildMemorySearchQuery({
      id: 't1',
      title: 'Fix auth',
      status: 'open',
      priority: 1,
      description: desc,
    });
    expect(query).not.toContain('secret_value_ne');
  });
});
