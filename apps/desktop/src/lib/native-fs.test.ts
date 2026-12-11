import { describe, it, expect, vi, beforeEach } from 'vitest';

const invokeMock = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }));

const { parentDir, fsWriteText, fsMkdir, fsRename, fsRemove } = await import('./native-fs');

/** The exact message `ensure_fs_scoped` produces in lib.rs. */
const scopeDenied = (path: string) =>
  new Error(
    `Path is outside the granted filesystem scope ("${path}"). The user must approve access first (fs_request_access).`,
  );

describe('parentDir', () => {
  it('handles windows and posix separators', () => {
    expect(parentDir('C:\\proj\\src\\main.ts')).toBe('C:\\proj\\src');
    expect(parentDir('/home/me/proj/main.ts')).toBe('/home/me/proj');
  });

  it('keeps a drive root intact instead of truncating to "C:"', () => {
    expect(parentDir('C:\\main.ts')).toBe('C:\\');
  });

  it('ignores trailing separators', () => {
    expect(parentDir('C:\\proj\\src\\')).toBe('C:\\proj');
  });
});

describe('native fs scope-on-demand', () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it('writes without asking when the folder is already granted', async () => {
    invokeMock.mockResolvedValueOnce(undefined);

    await fsWriteText('C:\\proj\\a.ts', 'x');

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('fs_write_text', {
      path: 'C:\\proj\\a.ts',
      content: 'x',
      encoding: null,
    });
  });

  it('asks for the parent folder, then retries the write once granted', async () => {
    invokeMock
      .mockRejectedValueOnce(scopeDenied('C:\\proj\\a.ts'))
      .mockResolvedValueOnce(true) // fs_request_access
      .mockResolvedValueOnce(undefined); // retried fs_write_text

    await fsWriteText('C:\\proj\\a.ts', 'x');

    expect(invokeMock.mock.calls[1]).toEqual(['fs_request_access', { path: 'C:\\proj' }]);
    expect(invokeMock).toHaveBeenCalledTimes(3);
    expect(invokeMock.mock.calls[2]?.[0]).toBe('fs_write_text');
  });

  it('rethrows the original scope error when the user declines', async () => {
    invokeMock
      .mockRejectedValueOnce(scopeDenied('C:\\proj\\a.ts'))
      .mockResolvedValueOnce(false); // declined

    await expect(fsWriteText('C:\\proj\\a.ts', 'x')).rejects.toThrow(/outside the granted/);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it('does not prompt for unrelated failures', async () => {
    invokeMock.mockRejectedValueOnce(new Error('Failed to write file: disk full'));

    await expect(fsWriteText('C:\\proj\\a.ts', 'x')).rejects.toThrow(/disk full/);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it('gates mkdir, remove and rename the same way', async () => {
    for (const call of [
      () => fsMkdir('C:\\proj\\newdir', true),
      () => fsRemove('C:\\proj\\old', true),
      () => fsRename('C:\\proj\\a', 'C:\\proj\\b'),
    ]) {
      invokeMock.mockReset();
      invokeMock.mockRejectedValueOnce(scopeDenied('C:\\proj')).mockResolvedValueOnce(true).mockResolvedValueOnce(undefined);
      await call();
      expect(invokeMock.mock.calls[1]?.[0]).toBe('fs_request_access');
      expect(invokeMock).toHaveBeenCalledTimes(3);
    }
  });
});
