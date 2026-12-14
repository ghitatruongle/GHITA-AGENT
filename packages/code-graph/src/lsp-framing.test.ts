// Regression tests for Track 2 fixes: LSP byte-length framing with multi-byte UTF-8.
import { describe, expect, it } from 'vitest';
import type { EventEmitter } from 'node:events';
import { LspClient } from './lsp-client.js';
import { DiagnosticsLedger } from './diagnostics-ledger.js';

function makeClient() {
  const ledger = new DiagnosticsLedger();
  return new LspClient({ id: 'test', command: 'noop', args: [] }, { ledger });
}

describe('LspClient JSON-RPC framing with multi-byte UTF-8', () => {
  it('parses a message containing Vietnamese text delivered across chunk boundaries', () => {
    const client = makeClient();
    const received: Array<{ filePath: string; diagnostics: Array<{ message: string }> }> = [];
    (client as unknown as EventEmitter).on('diagnostics', (payload) =>
      received.push(payload as { filePath: string; diagnostics: Array<{ message: string }> }),
    );

    const notification = {
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: {
        uri: 'file:///proj/t%C6%B0%C6%A1ng-%C4%91%E1%BB%91i.ts',
        diagnostics: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            message: 'Lỗi cú pháp ở dòng đầu — tiếng Việt',
          },
        ],
      },
    };
    const body = Buffer.from(JSON.stringify(notification), 'utf-8');
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'utf-8');
    const frame = Buffer.concat([header, body]);

    const handleStdout = (client as unknown as { handleStdout(chunk: Buffer): void }).handleStdout;
    // Split INSIDE the multi-byte body so naive string-length math desyncs.
    handleStdout.call(client, frame.subarray(0, frame.length - 8));
    expect(received).toHaveLength(0); // incomplete — must wait for the rest
    handleStdout.call(client, frame.subarray(frame.length - 8));
    expect(received).toHaveLength(1);
    expect(received[0]?.diagnostics[0]?.message).toContain('tiếng Việt');
  });

  it('keeps framing in sync across multiple back-to-back unicode messages', () => {
    const client = makeClient();
    let count = 0;
    (client as unknown as EventEmitter).on('diagnostics', () => count++);

    const handleStdout = (client as unknown as { handleStdout(chunk: Buffer): void }).handleStdout;
    for (let i = 0; i < 3; i++) {
      const body = Buffer.from(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'textDocument/publishDiagnostics',
          params: {
            uri: `file:///p/f${i}.ts`,
            diagnostics: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                message: `Nội dung ${'😊'.repeat(i + 1)}`,
              },
            ],
          },
        }),
        'utf-8',
      );
      handleStdout.call(
        client,
        Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]),
      );
    }
    expect(count).toBe(3);
  });
});

describe('LspClient inbound framing caps', () => {
  const handleStdoutOf = (client: LspClient) =>
    (client as unknown as { handleStdout(chunk: Buffer): void }).handleStdout;

  it('fails fast when the header keeps growing without a terminator', () => {
    const client = makeClient();
    const errors: Error[] = [];
    (client as unknown as EventEmitter).on('error', (err: Error) => errors.push(err));
    const handleStdout = handleStdoutOf(client);

    // The fake server only ever sends header bytes, never `\r\n\r\n`.
    // Feed them one chunk at a time like a real stream would; the header
    // tripwire (8 KiB) must fire long before the feed would matter.
    const chunk = Buffer.from('Content-Length: 10\r\nX-Pad: ', 'utf-8');
    for (let fed = 0; fed < 64 * 1024 && errors.length === 0; fed += chunk.length) {
      handleStdout.call(client, chunk);
    }

    // Terminated well before the largest plausible frame: the header cap,
    // not the full-message cap, is what fires here.
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain('header exceeded');
    const buffer = (client as unknown as { messageBuffer: Buffer }).messageBuffer;
    expect(buffer.length).toBe(0);
  });

  it('rejects a declared Content-Length above the message cap without waiting for the body', () => {
    const client = makeClient();
    const errors: Error[] = [];
    (client as unknown as EventEmitter).on('error', (err: Error) => errors.push(err));
    const handleStdout = handleStdoutOf(client);

    // Header alone, declaring a body far above any cap; no body bytes ever
    // arrive. The client must cut at the cap, not buffer forever.
    handleStdout.call(client, Buffer.from('Content-Length: 999999999\r\n\r\n', 'utf-8'));

    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain('exceeds');
    const buffer = (client as unknown as { messageBuffer: Buffer }).messageBuffer;
    expect(buffer.length).toBe(0);

    // Once terminated, later chunks are ignored (no resurrection, no throw).
    expect(() =>
      handleStdout.call(client, Buffer.from('Content-Length: 2\r\n\r\n{}', 'utf-8')),
    ).not.toThrow();
    expect((client as unknown as { messageBuffer: Buffer }).messageBuffer.length).toBe(0);
  });

  it('keeps accepting well-formed frames below the cap after cap logic exists', () => {
    const client = makeClient();
    let count = 0;
    (client as unknown as EventEmitter).on('diagnostics', () => count++);
    const handleStdout = handleStdoutOf(client);

    const body = Buffer.from(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: {
          uri: 'file:///p/ok.ts',
          diagnostics: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
              message: 'ok',
            },
          ],
        },
      }),
      'utf-8',
    );
    handleStdout.call(
      client,
      Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]),
    );
    expect(count).toBe(1);
  });
});
