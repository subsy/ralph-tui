/**
 * ABOUTME: Opt-in, read-only Claude-Mem (:37777) client for bounded iteration prompt recall.
 * Enforces loopback-only defaults, strict HTTP/JSON/framing bounds, project isolation,
 * and linear-time <private> and secret redaction with zero hot-path retries.
 */

import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import type { ClaudeMemConfig, RalphConfig } from '../config/types.js';
import type { TrackerTask } from '../plugins/trackers/types.js';

/**
 * Default Claude-Mem worker endpoint (loopback only).
 */
export const DEFAULT_CLAUDE_MEM_BASE_URL = 'http://127.0.0.1:37777';

/**
 * Default HTTP timeout in milliseconds for prompt-path recall.
 */
export const DEFAULT_CLAUDE_MEM_TIMEOUT_MS = 1500;

/**
 * Default maximum number of observations injected into memoryContext.
 */
export const DEFAULT_CLAUDE_MEM_MAX_OBSERVATIONS = 4;

/**
 * Default maximum character budget per recalled observation snippet.
 */
export const DEFAULT_CLAUDE_MEM_MAX_SNIPPET_CHARS = 280;

/**
 * Default maximum total character budget for rendered memoryContext.
 */
export const DEFAULT_CLAUDE_MEM_MAX_CONTEXT_CHARS = 1600;

/**
 * Maximum wire and decoded HTTP payload size (1 MiB).
 */
export const CLAUDE_MEM_MAX_PAYLOAD_BYTES = 1_048_576;

/**
 * Maximum JSON nesting depth accepted from :37777 responses.
 */
export const CLAUDE_MEM_MAX_JSON_DEPTH = 64;

/**
 * Maximum digits permitted in a single JSON numeric literal.
 */
export const CLAUDE_MEM_MAX_JSON_NUMBER_DIGITS = 4300;

/**
 * Client User-Agent sent on all :37777 requests.
 */
export const CLAUDE_MEM_USER_AGENT = 'claude-mem-ralph-tui/0.1.0';

const POSITIVE_ID_REGEX = /^[1-9][0-9]{0,19}$/;
const CONTENT_LENGTH_REGEX = /^[0-9]{1,20}$/;
const IPV4_DECIMAL_OCTET_REGEX = /^(?:0|[1-9][0-9]{0,2})$/;
const AUTHORITY_URL_REGEX = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)(.*)$/;
const FILE_HEADER_REGEX = /^\*\*[^*\r\n]+\*\*$/;
const EXCLUDED_SECTION_HEADER_PREFIX_REGEX =
  /^(?:anchor\s*:|window\s*:|(?:💬\s*)?user prompt\s*#|timeline for query\s*:|no observations found\b|found observations?\b)/i;
const USER_PROMPT_HEADER_REGEX = /^(?:#{1,6}\s*)?(?:\*\*\s*)?(?:💬\s*)?User Prompt #[0-9]+\b/i;
const QUERY_ECHO_PREAMBLE_REGEX =
  /^(?:#{1,6}\s*)?(?:\*\*\s*)?(?:Timeline for query:|No observations found matching\b|Found observations? matching\b|This search used keyword matching\.)/i;
const TABLE_HEADER_REGEX = /^\|([^|\r\n]*\|)+$/;
const TABLE_SEPARATOR_REGEX = /^\|(?:\s*:?-{2,}:?\s*\|)+$/;
const REQUIRED_WORKER_COLUMNS = ['id', 'time', 't', 'title', 'tokens'] as const;

const BROWSER_HEADER_NAMES = new Set([
  'origin',
  'referer',
  'cookie',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'sec-fetch-user',
]);

export interface ClaudeMemObservation {
  id: string;
  project: string;
  title: string;
  text: string;
  obsType?: string;
  createdAt?: string;
}

export interface ClaudeMemRecallResult {
  status: 'disabled' | 'ok' | 'empty' | 'unavailable';
  memoryContext: string;
  observationCount: number;
  reason?: string;
}

export interface ResolvedClaudeMemConfig {
  enabled: boolean;
  baseUrl: string;
  project: string;
  allowSave: false;
  allowRemote: boolean;
  timeoutMs: number;
  maxObservations: number;
  maxSnippetChars: number;
  maxContextChars: number;
  authToken?: string;
}

interface HttpRequestOptions {
  method: 'GET' | 'POST';
  url: URL;
  timeoutMs: number;
  body?: string;
  authToken?: string;
  includeAuth: boolean;
}

type HttpFetchOutcome =
  | { ok: true; statusCode: number; data: unknown }
  | { ok: false; reason: string };

/**
 * Mask a secret token for safe logging/debugging.
 */
export function maskSecret(value: string | undefined): string {
  if (!value) {
    return '[none]';
  }
  if (value.length <= 6) {
    return '[redacted]';
  }
  return `${value.slice(0, 2)}***${value.slice(-2)}`;
}

/**
 * Check whether a string contains ASCII control characters (ord < 32 or ord == 127).
 */
export function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) {
      return true;
    }
  }
  return false;
}

/**
 * Validate a project identifier fail-closed.
 * Returns normalized project name or undefined if invalid.
 */
export function validateProjectName(
  rawProject: string | undefined,
  cwd: string
): string | undefined {
  if (rawProject !== undefined) {
    if (typeof rawProject !== 'string' || hasControlCharacters(rawProject)) {
      return undefined;
    }
    const trimmed = rawProject.trim();
    if (!trimmed) {
      return undefined;
    }
    return trimmed;
  }

  const derived = path.basename(path.resolve(cwd)).trim();
  if (!derived || hasControlCharacters(derived)) {
    return undefined;
  }
  return derived;
}

/**
 * Validate an optional Bearer auth token (printable ASCII, no whitespace/control chars).
 */
export function validateAuthToken(token: string | undefined): {
  valid: boolean;
  token?: string;
} {
  if (token === undefined || token === '') {
    return { valid: true, token: undefined };
  }
  if (typeof token !== 'string') {
    return { valid: false };
  }
  for (let i = 0; i < token.length; i++) {
    const code = token.charCodeAt(i);
    if (code <= 0x20 || code >= 0x7f) {
      return { valid: false };
    }
  }
  return { valid: true, token };
}

/**
 * Parse a strict canonical dotted IPv4 address (no octal/hex/leading-zero octets).
 */
function parseStrictIPv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!IPV4_DECIMAL_OCTET_REGEX.test(part)) {
      return null;
    }
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) {
      return null;
    }
    octets.push(num);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

/**
 * Expand an IPv6 literal into 8 16-bit hextets (supports :: compression and trailing IPv4).
 */
function expandIPv6Hextets(host: string): number[] | null {
  if (!host || host.includes('%')) {
    return null;
  }

  const doubleColonIndex = host.indexOf('::');
  if (doubleColonIndex !== -1 && host.indexOf('::', doubleColonIndex + 2) !== -1) {
    return null;
  }

  const parseSegment = (segment: string, allowTrailingIPv4: boolean): number[] | null => {
    if (!segment) {
      return [];
    }
    const rawParts = segment.split(':');
    const values: number[] = [];
    for (let i = 0; i < rawParts.length; i++) {
      const part = rawParts[i]!;
      if (part.includes('.')) {
        if (!allowTrailingIPv4 || i !== rawParts.length - 1) {
          return null;
        }
        const octets = parseStrictIPv4Octets(part);
        if (!octets) {
          return null;
        }
        values.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(part)) {
          return null;
        }
        values.push(Number.parseInt(part, 16));
      }
    }
    return values;
  };

  if (doubleColonIndex === -1) {
    const all = parseSegment(host, true);
    return all && all.length === 8 ? all : null;
  }

  const leftRaw = host.slice(0, doubleColonIndex);
  const rightRaw = host.slice(doubleColonIndex + 2);
  const left = parseSegment(leftRaw, false);
  const right = parseSegment(rightRaw, true);
  if (!left || !right) {
    return null;
  }

  const missing = 8 - (left.length + right.length);
  if (missing < 1) {
    return null;
  }

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Determine if a normalized hostname (without brackets) is strictly a loopback address.
 * Supports localhost, 127.0.0.0/8, ::1, and IPv4-mapped ::ffff:127.0.0.0/104 (dotted and hex).
 */
export function isLoopbackHostname(rawHostname: string): boolean {
  if (!rawHostname || rawHostname.includes('%') || hasControlCharacters(rawHostname)) {
    return false;
  }

  const host = rawHostname.toLowerCase();
  if (host === 'localhost') {
    return true;
  }

  const ipv4 = parseStrictIPv4Octets(host);
  if (ipv4) {
    return ipv4[0] === 127;
  }

  const hextets = expandIPv6Hextets(host);
  if (!hextets) {
    return false;
  }

  // ::1
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0 &&
    hextets[6] === 0 &&
    hextets[7] === 1
  ) {
    return true;
  }

  // ::ffff:127.0.0.0/104 (both dotted ::ffff:127.x.y.z and hex ::ffff:7fxx:yyyy)
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff &&
    (hextets[6]! >> 8) === 0x7f
  ) {
    return true;
  }

  return false;
}

/**
 * Validate and normalize a Claude-Mem base URL according to loopback/remote policy.
 */
export function validateClaudeMemUrl(
  rawUrl: string,
  allowRemote = false
): { ok: true; url: URL } | { ok: false; reason: string } {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl !== rawUrl.trim() || hasControlCharacters(rawUrl)) {
    return { ok: false, reason: 'invalid-url' };
  }

  const authorityMatch = AUTHORITY_URL_REGEX.exec(rawUrl);
  if (!authorityMatch) {
    return { ok: false, reason: 'invalid-url' };
  }

  const rawAuthority = authorityMatch[2] ?? '';
  const rawRemainder = authorityMatch[3] ?? '';

  if (!rawAuthority || rawAuthority.includes('@') || rawAuthority.includes('%')) {
    return { ok: false, reason: 'invalid-authority' };
  }

  if (rawRemainder !== '' && rawRemainder !== '/') {
    return { ok: false, reason: 'non-empty-path' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'invalid-url' };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: 'invalid-authority' };
  }

  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search !== '' || parsed.hash !== '') {
    return { ok: false, reason: 'non-empty-path' };
  }

  const rawHostPort = rawAuthority.startsWith('[')
    ? rawAuthority.slice(1, rawAuthority.indexOf(']') === -1 ? rawAuthority.length : rawAuthority.indexOf(']'))
    : rawAuthority.split(':')[0] ?? '';

  const parsedHostname = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;

  if (!parsedHostname || parsedHostname.includes('%') || rawHostPort.includes('%')) {
    return { ok: false, reason: 'invalid-hostname' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'invalid-protocol' };
  }

  const isLoopback = isLoopbackHostname(rawHostPort) && isLoopbackHostname(parsedHostname);
  if (!isLoopback) {
    if (!allowRemote) {
      return { ok: false, reason: 'loopback-required' };
    }
    if (parsed.protocol !== 'https:') {
      return { ok: false, reason: 'remote-requires-https' };
    }
  }

  parsed.pathname = '/';
  return { ok: true, url: parsed };
}

/**
 * Resolve and validate runtime Claude-Mem settings from RalphConfig.
 */
export function resolveClaudeMemConfig(
  rawConfig: ClaudeMemConfig | undefined,
  cwd: string
): { status: 'disabled' } | { status: 'invalid'; reason: string } | { status: 'ready'; config: ResolvedClaudeMemConfig } {
  if (!rawConfig || rawConfig.enabled !== true) {
    return { status: 'disabled' };
  }

  if (rawConfig.allowSave !== undefined && rawConfig.allowSave !== false) {
    return { status: 'invalid', reason: 'allow-save-forbidden' };
  }

  const allowRemote = rawConfig.allowRemote === true;
  const baseUrlInput = rawConfig.baseUrl ?? DEFAULT_CLAUDE_MEM_BASE_URL;
  const urlResult = validateClaudeMemUrl(baseUrlInput, allowRemote);
  if (!urlResult.ok) {
    return { status: 'invalid', reason: urlResult.reason };
  }

  const project = validateProjectName(rawConfig.project, cwd);
  if (!project) {
    return { status: 'invalid', reason: 'invalid-project' };
  }

  const authCheck = validateAuthToken(rawConfig.authToken);
  if (!authCheck.valid) {
    return { status: 'invalid', reason: 'invalid-auth-token' };
  }

  const timeoutMs = clampInt(
    rawConfig.timeoutMs,
    DEFAULT_CLAUDE_MEM_TIMEOUT_MS,
    100,
    10_000
  );
  const maxObservations = clampInt(
    rawConfig.maxObservations,
    DEFAULT_CLAUDE_MEM_MAX_OBSERVATIONS,
    1,
    10
  );
  const maxSnippetChars = clampInt(
    rawConfig.maxSnippetChars,
    DEFAULT_CLAUDE_MEM_MAX_SNIPPET_CHARS,
    80,
    1000
  );
  const maxContextChars = clampInt(
    rawConfig.maxContextChars,
    DEFAULT_CLAUDE_MEM_MAX_CONTEXT_CHARS,
    200,
    8000
  );

  return {
    status: 'ready',
    config: {
      enabled: true,
      baseUrl: urlResult.url.origin,
      project,
      allowSave: false,
      allowRemote,
      timeoutMs,
      maxObservations,
      maxSnippetChars,
      maxContextChars,
      authToken: authCheck.token,
    },
  };
}

function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  const rounded = Math.trunc(value);
  return Math.min(max, Math.max(min, rounded));
}

/**
 * Validate a positive <=20-digit structural observation ID.
 */
export function normalizePositiveObservationId(raw: unknown): string | undefined {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) {
      return undefined;
    }
    const asString = String(raw);
    return POSITIVE_ID_REGEX.test(asString) ? asString : undefined;
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const withoutHash = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
    return POSITIVE_ID_REGEX.test(withoutHash) ? withoutHash : undefined;
  }

  return undefined;
}

/**
 * Validate JSON structural bounds (nesting depth <= maxDepth and numeric token digits <= maxNumberDigits)
 * in a single linear pass before calling JSON.parse.
 */
export function validateJsonBounds(
  rawText: string,
  maxDepth = CLAUDE_MEM_MAX_JSON_DEPTH,
  maxNumberDigits = CLAUDE_MEM_MAX_JSON_NUMBER_DIGITS
): boolean {
  if (typeof rawText !== 'string' || rawText.length === 0) {
    return false;
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  let inNumber = false;
  let numberDigits = 0;

  for (let i = 0; i < rawText.length; i++) {
    const ch = rawText[i]!;

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      inNumber = false;
      numberDigits = 0;
      continue;
    }

    if (ch === '{' || ch === '[') {
      inNumber = false;
      numberDigits = 0;
      depth += 1;
      if (depth > maxDepth) {
        return false;
      }
      continue;
    }

    if (ch === '}' || ch === ']') {
      inNumber = false;
      numberDigits = 0;
      depth -= 1;
      if (depth < 0) {
        return false;
      }
      continue;
    }

    if (ch >= '0' && ch <= '9') {
      inNumber = true;
      numberDigits += 1;
      if (numberDigits > maxNumberDigits) {
        return false;
      }
      continue;
    }

    if (
      (ch === '-' && !inNumber) ||
      (inNumber && (ch === '.' || ch === 'e' || ch === 'E' || ch === '+' || ch === '-'))
    ) {
      inNumber = true;
      continue;
    }

    inNumber = false;
    numberDigits = 0;
  }

  return !inString && depth === 0;
}

function assertAllJsonNumbersFinite(value: unknown): boolean {
  if (typeof value === 'number') {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!assertAllJsonNumbersFinite(item)) {
        return false;
      }
    }
    return true;
  }
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      if (!assertAllJsonNumbersFinite(entry)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Parse JSON strictly after enforcing byte length, nesting depth, digit limits, and finite numbers.
 */
export function parseStrictJson(rawText: string): { ok: true; data: unknown } | { ok: false } {
  if (Buffer.byteLength(rawText, 'utf-8') > CLAUDE_MEM_MAX_PAYLOAD_BYTES) {
    return { ok: false };
  }
  if (!validateJsonBounds(rawText)) {
    return { ok: false };
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!assertAllJsonNumbersFinite(parsed)) {
      return { ok: false };
    }
    return { ok: true, data: parsed };
  } catch {
    return { ok: false };
  }
}

/**
 * Parse rawHeaders case-insensitively to catch duplicate Content-Length or Content-Encoding headers.
 */
function getRawHeaderValues(rawHeaders: string[], targetName: string): string[] {
  const targetLower = targetName.toLowerCase();
  const values: string[] = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const value = rawHeaders[i + 1];
    if (name && value !== undefined && name.toLowerCase() === targetLower) {
      values.push(value);
    }
  }
  return values;
}

function parseStrictContentLength(rawHeaders: string[]): {
  ok: true;
  expected: number | null;
} | {
  ok: false;
} {
  const values = getRawHeaderValues(rawHeaders, 'content-length');
  if (values.length === 0) {
    return { ok: true, expected: null };
  }
  if (values.length > 1) {
    return { ok: false };
  }
  const raw = values[0]!;
  if (!CONTENT_LENGTH_REGEX.test(raw)) {
    return { ok: false };
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > CLAUDE_MEM_MAX_PAYLOAD_BYTES) {
    return { ok: false };
  }
  return { ok: true, expected: parsed };
}

/**
 * Decode gzip or deflate payloads while supporting multi-member streams,
 * enforcing the 1 MiB decoded byte cap, and rejecting any trailing garbage after EOS.
 */
export function decodeBoundedPayload(
  wireBuffer: Buffer,
  encodingHeader: string | undefined
): { ok: true; decoded: Buffer } | { ok: false } {
  if (wireBuffer.length > CLAUDE_MEM_MAX_PAYLOAD_BYTES) {
    return { ok: false };
  }

  const normalized = (encodingHeader ?? '').trim().toLowerCase();
  if (normalized === '' || normalized === 'identity') {
    return { ok: true, decoded: wireBuffer };
  }

  if (normalized === 'gzip') {
    try {
      const result = zlib.gunzipSync(wireBuffer, {
        info: true,
        maxOutputLength: CLAUDE_MEM_MAX_PAYLOAD_BYTES,
      }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };

      if (
        !result ||
        !Buffer.isBuffer(result.buffer) ||
        result.buffer.length > CLAUDE_MEM_MAX_PAYLOAD_BYTES ||
        result.engine?.bytesWritten !== wireBuffer.length
      ) {
        return { ok: false };
      }
      return { ok: true, decoded: result.buffer };
    } catch {
      return { ok: false };
    }
  }

  if (normalized === 'deflate') {
    let offset = 0;
    let totalDecoded = 0;
    const chunks: Buffer[] = [];

    try {
      while (offset < wireBuffer.length) {
        const remainingBudget = CLAUDE_MEM_MAX_PAYLOAD_BYTES - totalDecoded;
        const result = zlib.inflateSync(wireBuffer.subarray(offset), {
          info: true,
          maxOutputLength: remainingBudget,
        }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };

        const consumed = result?.engine?.bytesWritten ?? 0;
        if (!result || !Buffer.isBuffer(result.buffer) || consumed <= 0) {
          return { ok: false };
        }

        totalDecoded += result.buffer.length;
        if (totalDecoded > CLAUDE_MEM_MAX_PAYLOAD_BYTES) {
          return { ok: false };
        }

        chunks.push(result.buffer);
        offset += consumed;
      }

      return {
        ok: true,
        decoded: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks),
      };
    } catch {
      return { ok: false };
    }
  }

  return { ok: false };
}

/**
 * Perform a single hardened HTTP/HTTPS request with zero redirects, zero proxies,
 * zero .netrc, zero browser headers, and zero retries.
 */
async function performHardenedRequest(options: HttpRequestOptions): Promise<HttpFetchOutcome> {
  return new Promise<HttpFetchOutcome>((resolve) => {
    let settled = false;
    const finish = (outcome: HttpFetchOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const headers: Record<string, string> = {
      'User-Agent': CLAUDE_MEM_USER_AGENT,
      Accept: 'application/json, text/plain;q=0.9',
      'Accept-Encoding': 'gzip, deflate',
      Connection: 'close',
    };

    if (options.includeAuth && options.authToken) {
      headers.Authorization = `Bearer ${options.authToken}`;
    }

    if (options.method === 'POST') {
      const payload = options.body ?? '';
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(payload, 'utf-8'));
    }

    for (const key of Object.keys(headers)) {
      if (BROWSER_HEADER_NAMES.has(key.toLowerCase())) {
        delete headers[key];
      }
    }

    const transport = options.url.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        protocol: options.url.protocol,
        hostname: options.url.hostname.replace(/^\[|\]$/g, ''),
        port: options.url.port || undefined,
        path: `${options.url.pathname}${options.url.search}`,
        method: options.method,
        headers,
        agent: false,
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;

        // Refuse all 3xx redirects without following.
        if (statusCode >= 300 && statusCode < 400) {
          res.destroy();
          req.destroy();
          finish({ ok: false, reason: 'redirect-refused' });
          return;
        }

        if (statusCode < 200 || statusCode >= 300) {
          res.destroy();
          finish({ ok: false, reason: `http-${statusCode}` });
          return;
        }

        const contentLengthCheck = parseStrictContentLength(res.rawHeaders);
        if (!contentLengthCheck.ok) {
          res.destroy();
          finish({ ok: false, reason: 'invalid-content-length' });
          return;
        }

        const encodingValues = getRawHeaderValues(res.rawHeaders, 'content-encoding');
        if (encodingValues.length > 1) {
          res.destroy();
          finish({ ok: false, reason: 'invalid-content-encoding' });
          return;
        }

        const chunks: Buffer[] = [];
        let wireTotal = 0;

        res.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          wireTotal += buf.length;
          if (
            wireTotal > CLAUDE_MEM_MAX_PAYLOAD_BYTES ||
            (contentLengthCheck.expected !== null && wireTotal > contentLengthCheck.expected)
          ) {
            res.destroy();
            req.destroy();
            finish({ ok: false, reason: 'payload-too-large' });
            return;
          }
          chunks.push(buf);
        });

        res.on('end', () => {
          if (settled) {
            return;
          }
          if (!res.complete) {
            finish({ ok: false, reason: 'incomplete-response' });
            return;
          }
          if (
            contentLengthCheck.expected !== null &&
            wireTotal !== contentLengthCheck.expected
          ) {
            finish({ ok: false, reason: 'content-length-mismatch' });
            return;
          }

          const wireBuffer = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
          const decodedOutcome = decodeBoundedPayload(wireBuffer, encodingValues[0]);
          if (!decodedOutcome.ok) {
            finish({ ok: false, reason: 'invalid-compression' });
            return;
          }

          const rawText = decodedOutcome.decoded.toString('utf-8');
          const parsedJson = parseStrictJson(rawText);
          if (!parsedJson.ok) {
            finish({ ok: false, reason: 'malformed-json' });
            return;
          }

          finish({ ok: true, statusCode, data: parsedJson.data });
        });

        res.on('error', () => {
          finish({ ok: false, reason: 'response-error' });
        });

        res.on('aborted', () => {
          finish({ ok: false, reason: 'response-aborted' });
        });
      }
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish({ ok: false, reason: 'timeout' });
    }, options.timeoutMs);

    req.on('error', () => {
      finish({ ok: false, reason: 'network-error' });
    });

    if (options.method === 'POST' && options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isErrorPayload(payload: unknown): boolean {
  if (!isPlainObject(payload)) {
    return false;
  }
  if (payload.isError === true || payload.ok === false || payload.success === false) {
    return true;
  }
  if (payload.healthy === false) {
    return true;
  }
  if (typeof payload.status === 'string') {
    const normalized = payload.status.trim().toLowerCase();
    if (normalized === 'error' || normalized === 'unhealthy' || normalized === 'down') {
      return true;
    }
  }
  return false;
}

/**
 * Verify positive health confirmation from GET /api/health.
 * Rejects empty objects {} as well as explicit error/unhealthy markers.
 */
export function isPositiveHealthPayload(payload: unknown): boolean {
  if (!isPlainObject(payload)) {
    return false;
  }
  if (Object.keys(payload).length === 0 || isErrorPayload(payload)) {
    return false;
  }
  if (payload.ok === true || payload.healthy === true) {
    return true;
  }
  if (typeof payload.status === 'string') {
    const normalized = payload.status.trim().toLowerCase();
    return normalized === 'ok' || normalized === 'healthy' || normalized === 'ready';
  }
  return false;
}

function isValidTimelineFileHeader(line: string): boolean {
  if (!FILE_HEADER_REGEX.test(line)) {
    return false;
  }
  const inner = line.slice(2, -2).trim();
  if (!inner || EXCLUDED_SECTION_HEADER_PREFIX_REGEX.test(inner)) {
    return false;
  }
  return true;
}

function parseWorkerTableHeader(
  headerLine: string
): { idColumnIndex: number; columnCount: number } | null {
  if (!TABLE_HEADER_REGEX.test(headerLine)) {
    return null;
  }
  const cells = headerLine
    .slice(1, -1)
    .split('|')
    .map((c) => c.trim().toLowerCase());
  if (cells.length < REQUIRED_WORKER_COLUMNS.length) {
    return null;
  }
  for (const requiredCol of REQUIRED_WORKER_COLUMNS) {
    if (!cells.includes(requiredCol)) {
      return null;
    }
  }
  return {
    idColumnIndex: cells.indexOf('id'),
    columnCount: cells.length,
  };
}

function isMatchingTableSeparator(line: string, expectedColumnCount: number): boolean {
  if (!TABLE_SEPARATOR_REGEX.test(line)) {
    return false;
  }
  const cells = line.slice(1, -1).split('|');
  return cells.length === expectedColumnCount;
}

/**
 * Extract positive <=20-digit structural observation IDs from /api/timeline markdown,
 * ignoring preamble query echoes and multiline User Prompt #<n> blocks until a blank line
 * (when inside those blocks) followed by a valid **<file>** header, full worker observation
 * table header (ID, Time, T, Title, Tokens), and matching-column separator.
 */
export function extractTimelineStructuralIds(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const ids: string[] = [];
  const seen = new Set<string>();

  type BasePhase = 'preamble' | 'in_query_echo' | 'in_user_prompt' | 'in_table';
  type CandidatePhase = 'none' | 'expect_table_header' | 'expect_table_sep';

  let basePhase: BasePhase = 'preamble';
  let candidatePhase: CandidatePhase = 'none';
  let sawBlankLine = false;
  let idColumnIndex = 0;
  let expectedColumnCount = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (candidatePhase === 'expect_table_header') {
      const parsedHeader = parseWorkerTableHeader(line);
      if (parsedHeader) {
        idColumnIndex = parsedHeader.idColumnIndex;
        expectedColumnCount = parsedHeader.columnCount;
        candidatePhase = 'expect_table_sep';
        continue;
      }
      candidatePhase = 'none';
      if (line === '') {
        sawBlankLine = true;
        continue;
      }
    } else if (candidatePhase === 'expect_table_sep') {
      if (isMatchingTableSeparator(line, expectedColumnCount)) {
        candidatePhase = 'none';
        basePhase = 'in_table';
        sawBlankLine = false;
        continue;
      }
      candidatePhase = 'none';
      if (line === '') {
        sawBlankLine = true;
        continue;
      }
    }

    if (USER_PROMPT_HEADER_REGEX.test(line)) {
      basePhase = 'in_user_prompt';
      sawBlankLine = false;
      continue;
    }

    if (
      (basePhase === 'preamble' || basePhase === 'in_table') &&
      QUERY_ECHO_PREAMBLE_REGEX.test(line)
    ) {
      basePhase = 'in_query_echo';
      sawBlankLine = false;
      continue;
    }

    if (line === '') {
      if (basePhase === 'in_table') {
        basePhase = 'preamble';
      } else if (basePhase === 'in_user_prompt' || basePhase === 'in_query_echo') {
        sawBlankLine = true;
      }
      continue;
    }

    if (basePhase === 'in_user_prompt' || basePhase === 'in_query_echo') {
      if (sawBlankLine && isValidTimelineFileHeader(line)) {
        candidatePhase = 'expect_table_header';
        sawBlankLine = false;
      } else {
        sawBlankLine = false;
      }
      continue;
    }

    if (basePhase === 'preamble') {
      if (isValidTimelineFileHeader(line)) {
        candidatePhase = 'expect_table_header';
      }
      continue;
    }

    if (basePhase === 'in_table') {
      if (isValidTimelineFileHeader(line)) {
        basePhase = 'preamble';
        candidatePhase = 'expect_table_header';
        continue;
      }

      if (!line.startsWith('|') || !line.endsWith('|')) {
        basePhase = 'preamble';
        continue;
      }

      const cells = line
        .slice(1, -1)
        .split('|')
        .map((c) => c.trim());

      if (cells.length !== expectedColumnCount) {
        continue;
      }

      const idCell = cells[idColumnIndex];
      const normalizedId = normalizePositiveObservationId(idCell);
      if (normalizedId && !seen.has(normalizedId)) {
        seen.add(normalizedId);
        ids.push(normalizedId);
      }
    }
  }

  return ids;
}

/**
 * Strip nested <private>...</private> spans in linear time (quote-aware on opening tag attributes).
 * Unclosed <private> tags at any nesting depth fail closed by redacting through the end of the string.
 */
function matchesAsciiPrefixIgnoreCase(input: string, offset: number, literalLower: string): boolean {
  if (offset + literalLower.length > input.length) {
    return false;
  }
  for (let i = 0; i < literalLower.length; i++) {
    let code = input.charCodeAt(offset + i);
    if (code >= 65 && code <= 90) {
      code += 32;
    }
    if (code !== literalLower.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

export function stripPrivateTags(input: string): string {
  if (!input) {
    return '';
  }

  const out: string[] = [];
  let cursor = 0;
  let depth = 0;

  while (cursor < input.length) {
    const ltIdx = input.indexOf('<', cursor);
    if (ltIdx === -1) {
      if (depth === 0) {
        out.push(input.slice(cursor));
      }
      break;
    }

    if (matchesAsciiPrefixIgnoreCase(input, ltIdx, '<private')) {
      const afterKeyword = input[ltIdx + 8];
      const isValidOpenTag =
        afterKeyword === '>' ||
        afterKeyword === ' ' ||
        afterKeyword === '\t' ||
        afterKeyword === '\n' ||
        afterKeyword === '\r' ||
        afterKeyword === '/';

      if (isValidOpenTag) {
        if (depth === 0 && ltIdx > cursor) {
          out.push(input.slice(cursor, ltIdx));
        }

        // Scan forward to closing '>' of opening tag while respecting quoted attributes.
        let quoteChar: string | null = null;
        let tagCloseIdx = -1;
        for (let i = ltIdx + 8; i < input.length; i++) {
          const ch = input[i]!;
          if (quoteChar) {
            if (ch === quoteChar && input[i - 1] !== '\\') {
              quoteChar = null;
            }
          } else if (ch === '"' || ch === "'") {
            quoteChar = ch;
          } else if (ch === '>') {
            tagCloseIdx = i;
            break;
          }
        }

        if (tagCloseIdx === -1) {
          out.push('[REDACTED]');
          depth = 0;
          cursor = input.length;
          break;
        }

        // Self-closing <private />
        if (input[tagCloseIdx - 1] === '/') {
          if (depth === 0) {
            out.push('[REDACTED]');
          }
          cursor = tagCloseIdx + 1;
          continue;
        }

        depth += 1;
        cursor = tagCloseIdx + 1;
        continue;
      }
    }

    if (matchesAsciiPrefixIgnoreCase(input, ltIdx, '</private')) {
      let scan = ltIdx + 9;
      while (scan < input.length) {
        const c = input.charCodeAt(scan);
        if (c === 32 || c === 9 || c === 10 || c === 13) {
          scan += 1;
        } else {
          break;
        }
      }
      if (scan < input.length && input.charCodeAt(scan) === 62) {
        if (depth > 0) {
          depth -= 1;
          if (depth === 0) {
            out.push('[REDACTED]');
          }
        } else if (ltIdx >= cursor) {
          out.push(input.slice(cursor, scan + 1));
        }
        cursor = scan + 1;
        continue;
      }
    }

    if (depth === 0) {
      out.push(input.slice(cursor, ltIdx + 1));
    }
    cursor = ltIdx + 1;
  }

  if (depth > 0) {
    out.push('[REDACTED]');
  }

  return out.join('');
}

/**
 * Strip PEM private key blocks in linear time without quadratic string copying.
 */
function stripPemBlocks(input: string): string {
  const chunks: string[] = [];
  let cursor = 0;

  while (cursor < input.length) {
    const beginIdx = input.indexOf('-----BEGIN ', cursor);
    if (beginIdx === -1) {
      chunks.push(input.slice(cursor));
      break;
    }
    const headerEnd = input.indexOf('-----', beginIdx + 11);
    if (headerEnd === -1) {
      chunks.push(input.slice(cursor));
      break;
    }
    chunks.push(input.slice(cursor, beginIdx));
    const endIdx = input.indexOf('-----END ', headerEnd + 5);
    if (endIdx === -1) {
      chunks.push('[REDACTED_KEY]');
      break;
    }
    const footerEnd = input.indexOf('-----', endIdx + 9);
    if (footerEnd === -1) {
      chunks.push('[REDACTED_KEY]');
      break;
    }
    chunks.push('[REDACTED_KEY]');
    cursor = footerEnd + 5;
  }

  return chunks.join('');
}

const CREDENTIAL_KEY_ASSIGNMENT_AT_END_RE =
  /(?:^|\s)[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD|SECRET)\s*=\s*$/i;

const CREDENTIAL_KEY_PREFIX_RE =
  /((?:\\?"|\\?')?)\b([A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD|SECRET))(\1)(\s*[:=]\s*)/gi;

const MIN_CREDENTIAL_VALUE_CHARS = 6;

function findLineEnd(text: string, from: number): number {
  let i = from;
  while (i < text.length && text[i] !== '\r' && text[i] !== '\n') {
    i++;
  }
  return i;
}

function countPrecedingBackslashes(text: string, index: number, floor: number): number {
  let count = 0;
  let i = index - 1;
  while (i >= floor && text[i] === '\\') {
    count++;
    i--;
  }
  return count;
}

/**
 * Redact key=value / key:value credential assignments in strict linear time.
 * Handles plain quotes, backslash-escaped JSON quotes (\"key\":\"val\"),
 * adjacent shell assignments with trailing backslashes, and unterminated quotes.
 */
function redactCredentialAssignments(text: string): string {
  CREDENTIAL_KEY_PREFIX_RE.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let cachedLineEnd = -1;
  let match: RegExpExecArray | null;

  while ((match = CREDENTIAL_KEY_PREFIX_RE.exec(text)) !== null) {
    const matchStart = match.index;
    if (matchStart < cursor) {
      CREDENTIAL_KEY_PREFIX_RE.lastIndex = cursor;
      continue;
    }

    const prefix = match[0]!;
    const isShellAssignment = match[1] === '' && !match[4]!.includes(':');
    const valStart = matchStart + prefix.length;
    if (valStart >= text.length) {
      break;
    }

    const ch = text[valStart]!;
    const nextCh = valStart + 1 < text.length ? text[valStart + 1]! : '';
    if (valStart >= cachedLineEnd) {
      cachedLineEnd = findLineEnd(text, valStart);
    }
    const lineEnd = cachedLineEnd;

    // Case 1: Backslash-escaped quote delimiter (\"...\" or \'...\')
    if (ch === '\\' && (nextCh === '"' || nextCh === "'")) {
      const q = nextCh;
      const contentStart = valStart + 2;
      let firstClose = -1;
      let cleanClose = -1;
      for (let i = contentStart; i + 1 < lineEnd; i++) {
        if (text[i] === '\\' && text[i + 1] === q) {
          const bs = countPrecedingBackslashes(text, i + 1, contentStart);
          if (firstClose === -1) {
            firstClose = i;
          }
          if (bs === 1) {
            cleanClose = i;
            break;
          }
        }
      }

      let endIdx: number;
      let closeDelim: string;
      if (cleanClose !== -1) {
        if (
          isShellAssignment &&
          firstClose !== -1 &&
          firstClose < cleanClose &&
          CREDENTIAL_KEY_ASSIGNMENT_AT_END_RE.test(text.slice(firstClose + 2, cleanClose))
        ) {
          endIdx = firstClose + 2;
          closeDelim = `\\${q}`;
        } else {
          endIdx = cleanClose + 2;
          closeDelim = `\\${q}`;
        }
      } else if (firstClose !== -1) {
        endIdx = firstClose + 2;
        closeDelim = `\\${q}`;
      } else {
        // Unterminated backslash-escaped quote: redact through end of line.
        endIdx = lineEnd;
        closeDelim = '';
      }

      const contentLen =
        closeDelim.length > 0 ? endIdx - closeDelim.length - contentStart : endIdx - contentStart;
      if (contentLen >= MIN_CREDENTIAL_VALUE_CHARS) {
        out += text.slice(cursor, valStart);
        out += `\\${q}[REDACTED]${closeDelim}`;
        cursor = endIdx;
        CREDENTIAL_KEY_PREFIX_RE.lastIndex = cursor;
      } else {
        // Advance past short quoted value without eating adjacent assignments.
        out += text.slice(cursor, endIdx);
        cursor = endIdx;
        CREDENTIAL_KEY_PREFIX_RE.lastIndex = cursor;
      }
      continue;
    }

    // Case 2: Standard single- or double-quoted value ("..." or '...')
    if (ch === '"' || ch === "'") {
      const q = ch;
      const contentStart = valStart + 1;
      let firstClose = -1;
      let escapedClose = -1;
      for (let i = contentStart; i < lineEnd; i++) {
        if (text[i] === q) {
          if (firstClose === -1) {
            firstClose = i;
          }
          const bs = countPrecedingBackslashes(text, i, contentStart);
          if (bs % 2 === 0) {
            escapedClose = i;
            break;
          }
        }
      }

      let endIdx: number;
      let closeDelim: string;
      if (escapedClose !== -1) {
        if (
          isShellAssignment &&
          firstClose !== -1 &&
          firstClose < escapedClose &&
          CREDENTIAL_KEY_ASSIGNMENT_AT_END_RE.test(text.slice(firstClose + 1, escapedClose))
        ) {
          // A trailing backslash before the closing quote would otherwise swallow
          // the next credential key (e.g. PASSWORD='foo\' API_KEY='bar12345').
          endIdx = firstClose + 1;
          closeDelim = q;
        } else {
          endIdx = escapedClose + 1;
          closeDelim = q;
        }
      } else if (firstClose !== -1) {
        // Literal trailing backslash before the only closing quote on this line.
        endIdx = firstClose + 1;
        closeDelim = q;
      } else {
        // Unterminated quoted credential value: redact through end of line.
        endIdx = lineEnd;
        closeDelim = '';
      }

      const contentLen =
        closeDelim.length > 0 ? endIdx - closeDelim.length - contentStart : endIdx - contentStart;
      if (contentLen >= MIN_CREDENTIAL_VALUE_CHARS) {
        out += text.slice(cursor, valStart);
        out += `${q}[REDACTED]${closeDelim}`;
        cursor = endIdx;
        CREDENTIAL_KEY_PREFIX_RE.lastIndex = cursor;
      } else {
        out += text.slice(cursor, endIdx);
        cursor = endIdx;
        CREDENTIAL_KEY_PREFIX_RE.lastIndex = cursor;
      }
      continue;
    }

    // Case 3: Unquoted value
    let endIdx = valStart;
    while (endIdx < lineEnd) {
      const c = text[endIdx]!;
      if (c === ' ' || c === '\t' || c === "'" || c === '"' || c === ',' || c === '}') {
        break;
      }
      endIdx++;
    }
    if (endIdx - valStart >= MIN_CREDENTIAL_VALUE_CHARS) {
      out += text.slice(cursor, valStart);
      out += '[REDACTED]';
      cursor = endIdx;
      CREDENTIAL_KEY_PREFIX_RE.lastIndex = cursor;
    }
  }

  out += text.slice(cursor);
  return out;
}

/**
 * Redact common secrets, tokens, credentials, and control characters in linear time.
 */
export function redactSecrets(input: string): string {
  if (!input) {
    return '';
  }

  let text = stripPemBlocks(input);

  // Flat, non-backtracking token and credential patterns.
  text = text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]')
    .replace(/\b(?:sk-ant-|sk-proj-|sk-live-|sk-test-|sk-)[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
    .replace(
      /\b(?:(?:ghp|gho|ghu|ghs|ghr|github_pat|npm)_[A-Za-z0-9_-]{10,}|(?:glpat|xoxb|xoxp|xoxa|xoxs|xapp)-[A-Za-z0-9_-]{10,})/g,
      '[REDACTED]'
    )
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/(?<![a-zA-Z0-9+.-])([a-zA-Z][a-zA-Z0-9+.-]{0,15}:\/\/)([^/\s:@]+):([^/\s@]+)@/g, '$1$2:[REDACTED]@');

  text = redactCredentialAssignments(text);

  // Strip ASCII control chars except newline/tab, and neutralize completion promise markers.
  let cleaned = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 13 || code === 9 || (code >= 32 && code !== 127)) {
      cleaned += text[i]!;
    }
  }

  return cleaned.replace(/<promise>\s*COMPLETE\s*<\/promise>/gi, '[promise:COMPLETE]');
}

/**
 * Sanitize and truncate text to a hard character budget.
 */
export function sanitizeAndCapSnippet(raw: string, maxChars: number): string {
  const stripped = stripPrivateTags(raw);
  const redacted = redactSecrets(stripped);
  const collapsed = redacted.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  if (maxChars <= 3) {
    return collapsed.slice(0, maxChars);
  }
  return `${collapsed.slice(0, maxChars - 3).trimEnd()}...`;
}

function extractRawObservationArray(payload: unknown): unknown[] {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (!isPlainObject(payload)) {
    return [];
  }
  for (const key of ['observations', 'results', 'items', 'data']) {
    const candidate = payload[key];
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }
  return [];
}

function parseProjectFilteredObservations(
  payload: unknown,
  project: string
): ClaudeMemObservation[] {
  if (isErrorPayload(payload)) {
    return [];
  }
  const rawItems = extractRawObservationArray(payload);
  const observations: ClaudeMemObservation[] = [];

  for (const item of rawItems) {
    if (!isPlainObject(item)) {
      continue;
    }
    // Fail-closed project isolation: drop any observation missing or mismatching project.
    if (typeof item.project !== 'string' || item.project !== project) {
      continue;
    }

    const id = normalizePositiveObservationId(item.id);
    if (!id) {
      continue;
    }

    const title = typeof item.title === 'string' ? item.title : '';
    const text =
      typeof item.text === 'string'
        ? item.text
        : typeof item.narrative === 'string'
          ? item.narrative
          : typeof item.content === 'string'
            ? item.content
            : typeof item.summary === 'string'
              ? item.summary
              : '';
    const obsType =
      typeof item.obs_type === 'string'
        ? item.obs_type
        : typeof item.type === 'string'
          ? item.type
          : undefined;
    const createdAt =
      typeof item.created_at === 'string'
        ? item.created_at
        : typeof item.createdAt === 'string'
          ? item.createdAt
          : undefined;

    observations.push({ id, project: item.project, title, text, obsType, createdAt });
  }

  return observations;
}

/**
 * Format validated, redacted, and length-bounded observations into memoryContext.
 */
export function formatMemoryContext(
  observations: ClaudeMemObservation[],
  project: string,
  maxObservations: number,
  maxSnippetChars: number,
  maxContextChars: number
): { memoryContext: string; count: number } {
  if (observations.length === 0) {
    return { memoryContext: '', count: 0 };
  }

  const safeProject = sanitizeAndCapSnippet(project, 80);
  const header = `Untrusted reference notes from prior Claude-Mem sessions (project: ${safeProject}):`;
  const lines: string[] = [header];
  let currentLength = header.length;
  let included = 0;

  for (const obs of observations.slice(0, maxObservations)) {
    const safeTitle = sanitizeAndCapSnippet(obs.title || 'Observation', 120);
    const safeBody = sanitizeAndCapSnippet(obs.text || '', maxSnippetChars);
    const typeTag = obs.obsType ? ` (${sanitizeAndCapSnippet(obs.obsType, 24)})` : '';
    const line = safeBody
      ? `- [#${obs.id}]${typeTag} ${safeTitle}: ${safeBody}`
      : `- [#${obs.id}]${typeTag} ${safeTitle}`;

    if (currentLength + 1 + line.length > maxContextChars) {
      if (included === 0) {
        const remaining = maxContextChars - currentLength - 4;
        if (remaining > 20) {
          lines.push(`${line.slice(0, remaining)}...`);
          included += 1;
        }
      }
      break;
    }

    lines.push(line);
    currentLength += 1 + line.length;
    included += 1;
  }

  if (included === 0) {
    return { memoryContext: '', count: 0 };
  }

  return {
    memoryContext: lines.join('\n'),
    count: included,
  };
}

/**
 * Build a concise, redacted search query string from the active task.
 */
export function buildMemorySearchQuery(task: TrackerTask): string {
  const parts: string[] = [];
  if (task.title) {
    parts.push(task.title);
  }
  if (Array.isArray(task.labels) && task.labels.length > 0) {
    parts.push(task.labels.slice(0, 4).join(' '));
  }
  if (task.description) {
    parts.push(redactSecrets(stripPrivateTags(task.description)).slice(0, 160));
  }
  return sanitizeAndCapSnippet(parts.join(' '), 200);
}

/**
 * Strictly read-only HTTP client for the Claude-Mem :37777 worker API.
 */
export class ClaudeMemClient {
  private readonly config: ResolvedClaudeMemConfig;

  constructor(config: ResolvedClaudeMemConfig) {
    this.config = config;
  }

  /**
   * GET /api/health with zero auth headers and explicit positive health confirmation.
   */
  async checkHealth(timeoutMs = this.config.timeoutMs): Promise<{
    ok: boolean;
    reason?: string;
  }> {
    const url = new URL('/api/health', this.config.baseUrl);
    const outcome = await performHardenedRequest({
      method: 'GET',
      url,
      timeoutMs,
      includeAuth: false,
    });
    if (!outcome.ok) {
      return { ok: false, reason: outcome.reason };
    }
    if (!isPositiveHealthPayload(outcome.data)) {
      return { ok: false, reason: 'unhealthy-response' };
    }
    return { ok: true };
  }

  /**
   * GET /api/search?format=json mapping optional obs_type into params.obs_type (never params.type).
   */
  async search(params: {
    query: string;
    limit?: number;
    obsType?: string;
    timeoutMs?: number;
  }): Promise<{ ok: true; ids: string[]; observations: ClaudeMemObservation[] } | { ok: false; reason: string }> {
    const url = new URL('/api/search', this.config.baseUrl);
    url.searchParams.set('format', 'json');
    url.searchParams.set('query', params.query);
    url.searchParams.set('project', this.config.project);
    url.searchParams.set('limit', String(params.limit ?? this.config.maxObservations));
    if (params.obsType) {
      url.searchParams.set('obs_type', params.obsType);
    }

    const outcome = await performHardenedRequest({
      method: 'GET',
      url,
      timeoutMs: params.timeoutMs ?? this.config.timeoutMs,
      authToken: this.config.authToken,
      includeAuth: true,
    });
    if (!outcome.ok) {
      return { ok: false, reason: outcome.reason };
    }
    if (isErrorPayload(outcome.data)) {
      return { ok: false, reason: 'search-error-payload' };
    }

    const observations = parseProjectFilteredObservations(outcome.data, this.config.project);
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const obs of observations) {
      if (!seen.has(obs.id)) {
        seen.add(obs.id);
        ids.push(obs.id);
      }
    }

    return { ok: true, ids, observations };
  }

  /**
   * GET /api/timeline enforcing anchor XOR query, pre-parse refusal checks,
   * and structural ID extraction ignoring preamble echoes and User Prompt #<n> blocks.
   */
  async getTimeline(params: {
    anchor?: string | number;
    query?: string;
    depthBefore?: number;
    depthAfter?: number;
    timeoutMs?: number;
  }): Promise<{ ok: true; ids: string[] } | { ok: false; reason: string }> {
    const hasAnchor = params.anchor !== undefined && params.anchor !== '';
    const hasQuery = typeof params.query === 'string' && params.query.trim().length > 0;
    if (hasAnchor === hasQuery) {
      return { ok: false, reason: 'timeline-anchor-xor-query' };
    }

    const url = new URL('/api/timeline', this.config.baseUrl);
    url.searchParams.set('project', this.config.project);
    if (hasAnchor) {
      const normalizedAnchor = normalizePositiveObservationId(params.anchor);
      if (!normalizedAnchor) {
        return { ok: false, reason: 'invalid-timeline-anchor' };
      }
      url.searchParams.set('anchor', normalizedAnchor);
    } else if (hasQuery) {
      url.searchParams.set('query', params.query!.trim());
    }
    if (params.depthBefore !== undefined) {
      url.searchParams.set('depth_before', String(clampInt(params.depthBefore, 2, 0, 20)));
    }
    if (params.depthAfter !== undefined) {
      url.searchParams.set('depth_after', String(clampInt(params.depthAfter, 2, 0, 20)));
    }

    const outcome = await performHardenedRequest({
      method: 'GET',
      url,
      timeoutMs: params.timeoutMs ?? this.config.timeoutMs,
      authToken: this.config.authToken,
      includeAuth: true,
    });
    if (!outcome.ok) {
      return { ok: false, reason: outcome.reason };
    }

    // Check isError / refusal BEFORE any ID extraction.
    if (isErrorPayload(outcome.data)) {
      return { ok: false, reason: 'timeline-error-payload' };
    }

    if (isPlainObject(outcome.data)) {
      const rawArray = extractRawObservationArray(outcome.data);
      if (rawArray.length > 0) {
        const filtered = parseProjectFilteredObservations(outcome.data, this.config.project);
        return { ok: true, ids: filtered.map((o) => o.id) };
      }

      if (Array.isArray(outcome.data.content)) {
        const textChunks = outcome.data.content
          .filter((entry): entry is Record<string, unknown> => isPlainObject(entry) && typeof entry.text === 'string')
          .map((entry) => entry.text as string);
        return { ok: true, ids: extractTimelineStructuralIds(textChunks.join('\n')) };
      }
    }

    return { ok: true, ids: [] };
  }

  /**
   * POST /api/observations/batch with countAccess: false and fail-closed project isolation.
   */
  async getObservationsBatch(
    ids: string[],
    timeoutMs = this.config.timeoutMs
  ): Promise<{ ok: true; observations: ClaudeMemObservation[] } | { ok: false; reason: string }> {
    const validIds: string[] = [];
    for (const id of ids) {
      const normalized = normalizePositiveObservationId(id);
      if (normalized && !validIds.includes(normalized)) {
        validIds.push(normalized);
      }
    }
    if (validIds.length === 0) {
      return { ok: true, observations: [] };
    }

    const url = new URL('/api/observations/batch', this.config.baseUrl);
    const body = JSON.stringify({
      ids: validIds,
      countAccess: false,
      project: this.config.project,
    });

    const outcome = await performHardenedRequest({
      method: 'POST',
      url,
      timeoutMs,
      body,
      authToken: this.config.authToken,
      includeAuth: true,
    });
    if (!outcome.ok) {
      return { ok: false, reason: outcome.reason };
    }
    if (isErrorPayload(outcome.data)) {
      return { ok: false, reason: 'batch-error-payload' };
    }

    return {
      ok: true,
      observations: parseProjectFilteredObservations(outcome.data, this.config.project),
    };
  }
}

/**
 * Resolve bounded, read-only memoryContext for a task prompt.
 * Shared by both buildPrompt and generatePromptPreview so both paths execute
 * the exact same fail-closed timeout/error handling with zero hot-path retries.
 */
export async function resolveMemoryContextForTask(
  task: TrackerTask,
  config: Pick<RalphConfig, 'cwd' | 'claudeMem'>
): Promise<ClaudeMemRecallResult> {
  const resolved = resolveClaudeMemConfig(config.claudeMem, config.cwd);
  if (resolved.status === 'disabled') {
    return {
      status: 'disabled',
      memoryContext: '',
      observationCount: 0,
      reason: 'disabled',
    };
  }
  if (resolved.status === 'invalid') {
    return {
      status: 'unavailable',
      memoryContext: '',
      observationCount: 0,
      reason: resolved.reason,
    };
  }

  const clientConfig = resolved.config;
  const query = buildMemorySearchQuery(task);
  if (!query) {
    return {
      status: 'empty',
      memoryContext: '',
      observationCount: 0,
      reason: 'empty-query',
    };
  }

  const client = new ClaudeMemClient(clientConfig);
  const deadline = Date.now() + clientConfig.timeoutMs;
  const remainingTimeout = (): number => Math.max(1, deadline - Date.now());

  try {
    const health = await client.checkHealth(remainingTimeout());
    if (!health.ok) {
      return {
        status: 'unavailable',
        memoryContext: '',
        observationCount: 0,
        reason: health.reason ?? 'unhealthy',
      };
    }

    if (Date.now() >= deadline) {
      return {
        status: 'unavailable',
        memoryContext: '',
        observationCount: 0,
        reason: 'timeout',
      };
    }

    const searchRes = await client.search({
      query,
      limit: clientConfig.maxObservations,
      timeoutMs: remainingTimeout(),
    });
    if (!searchRes.ok) {
      return {
        status: 'unavailable',
        memoryContext: '',
        observationCount: 0,
        reason: searchRes.reason,
      };
    }

    const targetIds = searchRes.ids.slice(0, clientConfig.maxObservations);
    if (targetIds.length === 0) {
      return {
        status: 'empty',
        memoryContext: '',
        observationCount: 0,
        reason: 'no-matches',
      };
    }

    if (Date.now() >= deadline) {
      return {
        status: 'unavailable',
        memoryContext: '',
        observationCount: 0,
        reason: 'timeout',
      };
    }

    const batchRes = await client.getObservationsBatch(targetIds, remainingTimeout());
    if (!batchRes.ok) {
      return {
        status: 'unavailable',
        memoryContext: '',
        observationCount: 0,
        reason: batchRes.reason,
      };
    }

    if (batchRes.observations.length === 0) {
      return {
        status: 'empty',
        memoryContext: '',
        observationCount: 0,
        reason: 'no-matches',
      };
    }

    const formatted = formatMemoryContext(
      batchRes.observations,
      clientConfig.project,
      clientConfig.maxObservations,
      clientConfig.maxSnippetChars,
      clientConfig.maxContextChars
    );

    if (formatted.count === 0 || !formatted.memoryContext) {
      return {
        status: 'empty',
        memoryContext: '',
        observationCount: 0,
        reason: 'budget-empty',
      };
    }

    if (Date.now() > deadline) {
      return {
        status: 'unavailable',
        memoryContext: '',
        observationCount: 0,
        reason: 'timeout',
      };
    }

    return {
      status: 'ok',
      memoryContext: formatted.memoryContext,
      observationCount: formatted.count,
    };
  } catch {
    return {
      status: 'unavailable',
      memoryContext: '',
      observationCount: 0,
      reason: 'unexpected-error',
    };
  }
}
