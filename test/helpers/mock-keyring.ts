/**
 * Test doubles for `@napi-rs/keyring`, the native OS-keychain binding behind
 * `src/secrets/keychain.ts`. Register them with `jest.doMock` before requiring
 * the code under test (inside `jest.isolateModules`), so no real keychain is
 * ever touched.
 */

/** The per-entry operations jsicloud calls on an `AsyncEntry`. */
export type EntryBackend = Record<
  'getPassword' | 'setPassword' | 'getSecret' | 'setSecret' | 'deletePassword',
  jest.Mock
>;

/** One opened entry: how the keychain module addressed it. */
export interface OpenedEntry {
  via: 'constructor' | 'withTarget';
  target?: string;
  service: string;
  account: string;
  options?: unknown;
}

export const NO_SECRET_SERVICE =
  'Platform failure: DBus error: The name org.freedesktop.secrets was not provided by any .service files';

/** A backend whose calls all reject, as a locked or unreachable store does. */
export function rejectingBackend(message = NO_SECRET_SERVICE): EntryBackend {
  return {
    getPassword: jest.fn(() => Promise.reject(new Error(message))),
    setPassword: jest.fn(() => Promise.reject(new Error(message))),
    getSecret: jest.fn(() => Promise.reject(new Error(message))),
    setSecret: jest.fn(() => Promise.reject(new Error(message))),
    deletePassword: jest.fn(() => Promise.reject(new Error(message))),
  };
}

/** A working, empty in-memory keychain shared by every entry. */
export function memoryBackend(): EntryBackend {
  return {
    getPassword: jest.fn(async () => null),
    setPassword: jest.fn(async () => undefined),
    getSecret: jest.fn(async () => null),
    setSecret: jest.fn(async () => undefined),
    deletePassword: jest.fn(async () => false),
  };
}

/**
 * Mock `@napi-rs/keyring` so every entry delegates to `backend`. When
 * `openError` is given, opening an entry throws it, which is how the real
 * binding reports "no Secret Service" on Linux.
 *
 * @returns The list of entries opened, in order (filled in as the code runs).
 */
export function mockKeyring(backend: EntryBackend, openError?: Error): OpenedEntry[] {
  const opened: OpenedEntry[] = [];
  const open = (entry: OpenedEntry): EntryBackend => {
    opened.push(entry);
    if (openError) throw openError;
    return backend;
  };
  class AsyncEntry {
    constructor(service: string, account: string, options?: unknown) {
      return open({ via: 'constructor', service, account, options });
    }
    static withTarget(
      target: string,
      service: string,
      account: string,
      options?: unknown,
    ): EntryBackend {
      return open({ via: 'withTarget', target, service, account, options });
    }
  }
  jest.doMock('@napi-rs/keyring', () => ({ AsyncEntry }));
  return opened;
}

/** Mock `@napi-rs/keyring` as a module whose native binding cannot be loaded. */
export function mockUnloadableKeyring(
  error = new Error(
    'Cannot find native binding. npm has a bug related to optional dependencies ' +
      '(https://github.com/npm/cli/issues/4828).\nRequire stack:\n- /home/someone/app/node_modules/@napi-rs/keyring/index.js',
  ),
): jest.Mock {
  const factory = jest.fn(() => {
    throw error;
  });
  jest.doMock('@napi-rs/keyring', factory);
  return factory;
}

/** Run `fn` with `process.platform` set to `platform`, restoring it afterwards. */
export function withPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  try {
    const result = fn();
    if (result instanceof Promise) {
      return result.finally(() => Object.defineProperty(process, 'platform', original)) as T;
    }
    Object.defineProperty(process, 'platform', original);
    return result;
  } catch (err) {
    Object.defineProperty(process, 'platform', original);
    throw err;
  }
}
