import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { assertSafeFetchUrl, isPrivateIpv4, WebFetchTool, MAX_REDIRECTS } from './web-fetch.js';

describe('assertSafeFetchUrl (CR-001 SSRF guard)', () => {
  it('rejects non-http(s) protocols', async () => {
    await expect(assertSafeFetchUrl('file:///etc/passwd')).rejects.toThrow(/http/);
    await expect(assertSafeFetchUrl('ftp://example.com/x')).rejects.toThrow(/http/);
    await expect(assertSafeFetchUrl('gopher://example.com')).rejects.toThrow(/http/);
  });

  it('rejects loopback and private IPv4 literals', async () => {
    await expect(assertSafeFetchUrl('http://127.0.0.1/')).rejects.toThrow(/Private|reserved/);
    await expect(assertSafeFetchUrl('http://10.0.0.1/')).rejects.toThrow(/Private|reserved/);
    await expect(assertSafeFetchUrl('http://192.168.1.10/')).rejects.toThrow(/Private|reserved/);
    await expect(assertSafeFetchUrl('http://0.0.0.0/')).rejects.toThrow(/Private|reserved/);
    await expect(assertSafeFetchUrl('http://172.16.5.5/')).rejects.toThrow(/Private|reserved/);
  });

  it('rejects cloud metadata endpoints by name', async () => {
    await expect(assertSafeFetchUrl('http://169.254.169.254/latest/meta-data')).rejects.toThrow(
      /metadata|Private/,
    );
    await expect(assertSafeFetchUrl('http://metadata.google.internal/')).rejects.toThrow(
      /metadata/,
    );
  });

  it('accepts a public IPv4 literal without DNS', async () => {
    const { url, ip } = await assertSafeFetchUrl('http://93.184.216.34/');
    expect(url.hostname).toBe('93.184.216.34');
    expect(ip).toBe('93.184.216.34');
  });
});

describe('isPrivateIpv4', () => {
  it('classifies private ranges', () => {
    expect(isPrivateIpv4('127.0.0.1')).toBe(true);
    expect(isPrivateIpv4('10.1.2.3')).toBe(true);
    expect(isPrivateIpv4('192.168.0.1')).toBe(true);
    expect(isPrivateIpv4('172.20.0.1')).toBe(true);
    expect(isPrivateIpv4('169.254.169.254')).toBe(true);
    expect(isPrivateIpv4('224.0.0.1')).toBe(true);
    expect(isPrivateIpv4('93.184.216.34')).toBe(false);
    expect(isPrivateIpv4('8.8.8.8')).toBe(false);
  });
});

function redirectResponse(status: number, location: string | null): Response {
  const headers = new Headers();
  if (location !== null) headers.set('location', location);
  return new Response('redirecting', { status, headers });
}

function okResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/plain' },
  });
}

type Lookup = (
  _hostname: string,
  _options: unknown,
  callback: (err: Error | null, address: string) => void,
) => void;

interface RecordedCall {
  url: string;
  init: RequestInit & { lookup?: Lookup };
}

// Stub globalThis.fetch with `handler` and record every call. The real fetch
// is restored around each test by the beforeEach/afterEach hooks below.
function stubFetch(handler: (url: string) => Response): RecordedCall[] {
  const calls: RecordedCall[] = [];
  const fetchStub = async (input: string, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: (init ?? {}) as RecordedCall['init'] });
    return handler(url);
  };
  (globalThis as { fetch: typeof fetch }).fetch = fetchStub as typeof fetch;
  return calls;
}

describe('WebFetchTool redirect handling (T2-H8)', () => {
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
  });

  afterEach(() => {
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
  });

  it('rejects a redirect to a private target before fetching it', async () => {
    const calls = stubFetch(() =>
      redirectResponse(302, 'http://127.0.0.1/admin'),
    );

    await expect(new WebFetchTool().fetch('http://93.184.216.34/start')).rejects.toThrow(
      /Private|reserved/,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://93.184.216.34/start');
  });

  it('rejects a redirect to a non-http(s) target', async () => {
    const calls = stubFetch(() => redirectResponse(302, 'file:///etc/passwd'));

    await expect(new WebFetchTool().fetch('http://93.184.216.34/start')).rejects.toThrow(/http/);
    expect(calls).toHaveLength(1);
  });

  it('follows a relative redirect on a public host and returns the final body', async () => {
    const calls = stubFetch((url) =>
      url.endsWith('/final') ? okResponse('hello') : redirectResponse(302, '/final'),
    );

    const result = await new WebFetchTool().fetch('http://93.184.216.34/start');

    expect(result.content).toBe('hello');
    expect(result.statusCode).toBe(200);
    // Return url stays the original input URL (existing contract).
    expect(result.url).toBe('http://93.184.216.34/start');

    expect(calls).toHaveLength(2);
    expect(calls[0]?.init.redirect).toBe('manual');
    expect(calls[1]?.url).toBe('http://93.184.216.34/final');
    expect(calls[1]?.init.redirect).toBe('manual');
    expect((calls[1]?.init.headers as Record<string, string>)['Host']).toBe('93.184.216.34');
    expect(typeof calls[1]?.init.lookup).toBe('function');
  });

  it('re-pins DNS lookup and Host header for a cross-host public redirect', async () => {
    const calls = stubFetch((url) =>
      url === 'http://93.184.216.34/start'
        ? redirectResponse(301, 'http://8.8.8.8/final')
        : okResponse('cross host'),
    );

    const result = await new WebFetchTool().fetch('http://93.184.216.34/start');

    expect(result.content).toBe('cross host');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe('http://8.8.8.8/final');
    expect((calls[1]?.init.headers as Record<string, string>)['Host']).toBe('8.8.8.8');

    // The second hop's lookup must pin the second host's IP, not the first.
    const lookup = calls[1]?.init.lookup;
    expect(typeof lookup).toBe('function');
    let pinned = '';
    (lookup as Lookup)('8.8.8.8', {}, (_err, address) => {
      pinned = address;
    });
    expect(pinned).toBe('8.8.8.8');
  });

  it('throws when redirects exceed MAX_REDIRECTS', async () => {
    const calls = stubFetch(() => redirectResponse(302, '/again'));

    await expect(new WebFetchTool().fetch('http://93.184.216.34/start')).rejects.toThrow(
      /Too many redirects/,
    );
    // Initial request + MAX_REDIRECTS followed redirects, no further request.
    expect(calls).toHaveLength(MAX_REDIRECTS + 1);
  });

  it('does not follow a redirect status without a Location header', async () => {
    const calls = stubFetch(() => redirectResponse(302, null));

    await expect(new WebFetchTool().fetch('http://93.184.216.34/start')).rejects.toThrow(
      /Fetch failed/,
    );
    expect(calls).toHaveLength(1);
  });
});
