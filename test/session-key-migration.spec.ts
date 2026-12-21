/**
 * session-key-migration.spec.ts — an encrypted session whose key is not in the
 * OS keychain.
 *
 * This is what a Linux user sees after upgrading jsicloud 2.x (keytar) to 3.x
 * (@napi-rs/keyring): the session files on disk are still encrypted with the
 * 2.x key, but 3.x cannot see the 2.x keychain entries. Without a guard,
 * resolveKey would generate and store a NEW key and SessionStore.load would
 * then fail with a bare "Failed to decrypt the session file" — on this run
 * and every later one. The guard must instead stop with an actionable error,
 * before any key is created, and leave the files and the keychain untouched.
 */
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';

import { IcloudAuthService } from '../src/auth/icloud-auth.service';
import { CliApi, CliDeps, runCli } from '../src/cli/fmip-cli';
import { SESSION_KEY_KEYRING_SERVICE } from '../src/constants';
import {
  PyiCloudSessionDecryptionException,
  PyiCloudSessionKeyMissingException,
} from '../src/exceptions/icloud.exceptions';
import { SecretsService } from '../src/secrets/secrets.service';
import { SessionKeyService } from '../src/secrets/session-key.service';
import { SessionCipher } from '../src/session/session-cipher';
import { SessionStore } from '../src/session/session-store';

/** An in-memory keychain behind the real SecretsService/SessionKeyService. */
const mockStore = new Map<string, string>();
const mockKeychain = {
  getPassword: jest.fn(async (s: string, a: string) => mockStore.get(`${s}\0${a}`) ?? null),
  setPassword: jest.fn(async (s: string, a: string, p: string) => {
    mockStore.set(`${s}\0${a}`, p);
  }),
  deletePassword: jest.fn(async (s: string, a: string) => mockStore.delete(`${s}\0${a}`)),
};
jest.mock('../src/secrets/keychain', () => ({ loadKeychain: () => mockKeychain }));

const ACCOUNT = 'user@example.com';
const SANITIZED = 'userexamplecom';

let dir: string;

/** Session data of a created service (the store is private). */
const sessionDataOf = (svc: IcloudAuthService) =>
  (svc as unknown as { store: SessionStore }).store.sessionData;

beforeEach(async () => {
  mockStore.clear();
  // create() signs in after loading the session; that is not under test here
  // and must never reach the network.
  jest.spyOn(IcloudAuthService.prototype, 'authenticate').mockResolvedValue(undefined as never);
  jest.spyOn(IcloudAuthService.prototype, 'populateParams').mockReturnValue(undefined);
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jsicloud-migration-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** Write an encrypted session + cookie jar, as jsicloud 2.x left them, with `key`. */
async function writeEncryptedSession(key: Buffer): Promise<Record<string, Buffer>> {
  const cipher = new SessionCipher(key);
  const files: Record<string, Buffer> = {
    [path.join(dir, `${SANITIZED}.session`)]: cipher.encrypt(
      JSON.stringify({ client_id: 'auth-old', session_token: 'tok' }),
    ),
    [path.join(dir, `${SANITIZED}.cookies.json`)]: cipher.encrypt(
      JSON.stringify({ version: 'tough-cookie@4.1.4', cookies: [] }),
    ),
  };
  for (const [file, blob] of Object.entries(files)) await fs.writeFile(file, blob);
  return files;
}

async function expectUnchanged(files: Record<string, Buffer>): Promise<void> {
  for (const [file, blob] of Object.entries(files)) {
    expect((await fs.readFile(file)).equals(blob)).toBe(true);
  }
}

describe('SessionStore.encryptedFiles', () => {
  it('lists only the files that exist and are encrypted', async () => {
    await expect(SessionStore.encryptedFiles(dir, SANITIZED)).resolves.toEqual([]);

    await fs.writeFile(path.join(dir, `${SANITIZED}.session`), '{"client_id":"plain"}');
    await expect(SessionStore.encryptedFiles(dir, SANITIZED)).resolves.toEqual([]);

    const cookiePath = path.join(dir, `${SANITIZED}.cookies.json`);
    await fs.writeFile(cookiePath, new SessionCipher(randomBytes(32)).encrypt('{}'));
    await expect(SessionStore.encryptedFiles(dir, SANITIZED)).resolves.toEqual([cookiePath]);
  });

  it('is exposed by account name through IcloudAuthService.encryptedSessionFiles', async () => {
    const files = await writeEncryptedSession(randomBytes(32));
    await expect(IcloudAuthService.encryptedSessionFiles(ACCOUNT, dir)).resolves.toEqual(
      Object.keys(files),
    );
  });
});

describe('IcloudAuthService.create — encrypted session, key missing from the keychain', () => {
  const create = () =>
    IcloudAuthService.create(
      { accountName: ACCOUNT, password: 'pw', cookieDir: dir },
      new SecretsService(),
      new SessionKeyService(),
    );

  it('throws PyiCloudSessionKeyMissingException naming the files and the way out', async () => {
    const files = await writeEncryptedSession(randomBytes(32));

    const err = await create().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PyiCloudSessionKeyMissingException);
    // Callers that already handle decryption failures keep working.
    expect(err).toBeInstanceOf(PyiCloudSessionDecryptionException);
    const e = err as PyiCloudSessionKeyMissingException;
    expect(e.files).toEqual(Object.keys(files));
    for (const file of Object.keys(files)) expect(e.message).toContain(file);
    expect(e.message).toContain(ACCOUNT);
    expect(e.message).toContain('no session-encryption key');
    expect(e.message).toContain('`--encryption-key-file <path>`');
    expect(e.message).toContain('delete those files and sign in again');
    expect(e.message).not.toContain('\n');
  });

  it('creates no key and leaves the session files untouched', async () => {
    const files = await writeEncryptedSession(randomBytes(32));

    await create().catch(() => undefined);

    expect(mockKeychain.setPassword).not.toHaveBeenCalled();
    expect(mockStore.size).toBe(0);
    await expectUnchanged(files);
    // Still the same clear error on the next run (no orphan key was stored).
    await expect(create()).rejects.toBeInstanceOf(PyiCloudSessionKeyMissingException);
  });

  it('reads the session when the original key is passed as a key file', async () => {
    const key = randomBytes(32);
    await writeEncryptedSession(key);
    const keyFile = path.join(dir, 'old.key');
    await fs.writeFile(keyFile, key.toString('base64') + '\n');

    const svc = await IcloudAuthService.create(
      { accountName: ACCOUNT, password: 'pw', cookieDir: dir, encryptionKeyFile: keyFile },
      new SecretsService(),
      new SessionKeyService(),
    );

    expect(sessionDataOf(svc).client_id).toBe('auth-old');
    expect(mockKeychain.getPassword).not.toHaveBeenCalled();
  });

  it('keeps the generic decryption error when a (different) key IS in the keychain', async () => {
    await writeEncryptedSession(randomBytes(32));
    mockStore.set(`${SESSION_KEY_KEYRING_SERVICE}\0${ACCOUNT}`, randomBytes(32).toString('base64'));

    const err = await create().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PyiCloudSessionDecryptionException);
    expect(err).not.toBeInstanceOf(PyiCloudSessionKeyMissingException);
  });

  it('still auto-creates a key when there is no encrypted session to orphan', async () => {
    const svc = await create();

    expect(mockKeychain.setPassword).toHaveBeenCalledWith(
      SESSION_KEY_KEYRING_SERVICE,
      ACCOUNT,
      expect.any(String),
    );
    // The new session is written encrypted with that key.
    expect(sessionDataOf(svc).client_id).toMatch(/^auth-/);
    await expect(SessionStore.encryptedFiles(dir, SANITIZED)).resolves.toContain(
      path.join(dir, `${SANITIZED}.session`),
    );
  });

  it('is not consulted with encrypt: false (plaintext run, no keychain access)', async () => {
    await fs.writeFile(path.join(dir, `${SANITIZED}.session`), '{"client_id":"plain"}');
    const svc = await IcloudAuthService.create(
      { accountName: ACCOUNT, password: 'pw', cookieDir: dir, encrypt: false },
      new SecretsService(),
      new SessionKeyService(),
    );
    expect(sessionDataOf(svc).client_id).toBe('plain');
    expect(mockKeychain.getPassword).not.toHaveBeenCalled();
  });
});

describe('runCli — encrypted session, key missing from the keychain', () => {
  function makeApi(): CliApi {
    return {
      requires2fa: false,
      requires2sa: false,
      trustedDevices: Promise.resolve([]),
      requestTwoFactorCode: jest.fn(),
      validate2faCode: jest.fn(),
      sendVerificationCode: jest.fn(),
      validateVerificationCode: jest.fn(),
      findMyiPhone: jest.fn().mockResolvedValue({ all: [] }),
    };
  }

  function makeDeps(opts: {
    interactive: boolean;
    orphaned?: string[];
    createService?: jest.Mock;
  }) {
    const err: string[] = [];
    const exit = jest.fn((_code: number) => undefined as never);
    const confirm = jest.fn(async () => true);
    const stdin = jest.fn(async () => '');
    const secrets = new SecretsService();
    const prompt = jest
      .spyOn(
        secrets as unknown as { promptForPassword: () => Promise<string> },
        'promptForPassword',
      )
      .mockResolvedValue('typed-pw');
    const createService = opts.createService ?? jest.fn(async () => makeApi());
    const encryptedSessionFiles = jest.fn(async () => opts.orphaned ?? []);
    const deps: CliDeps = {
      createService: createService as never,
      secrets,
      sessionKey: new SessionKeyService(),
      encryptedSessionFiles,
      stdin,
      confirm,
      exit: exit as unknown as (code: number) => never,
      log: () => undefined,
      errlog: (l: string) => err.push(l),
      interactive: opts.interactive,
    };
    return { deps, err, exit, confirm, prompt, createService, encryptedSessionFiles };
  }

  const ORPHANED = ['/state/jsicloud/userexamplecom.session'];

  it.each([
    ['interactive', true, []],
    ['non-interactive (-n)', false, ['-n']],
  ])(
    'exits 2 with the recovery message before creating a key or asking for a password, %s',
    async (_label, interactive, extra) => {
      const made = makeDeps({ interactive, orphaned: ORPHANED });

      await runCli(['--username', ACCOUNT, ...extra], made.deps);

      expect(made.encryptedSessionFiles).toHaveBeenCalledWith(ACCOUNT);
      expect(made.exit).toHaveBeenCalledTimes(1);
      expect(made.exit).toHaveBeenCalledWith(2);
      expect(made.err).toHaveLength(1);
      expect(made.err[0]).toContain(ORPHANED[0]);
      expect(made.err[0]).toContain('--encryption-key-file <path>');
      expect(made.confirm).not.toHaveBeenCalled();
      expect(made.prompt).not.toHaveBeenCalled();
      expect(made.createService).not.toHaveBeenCalled();
      expect(mockKeychain.setPassword).not.toHaveBeenCalled();
    },
  );

  it('does not look for orphaned files when the key is in the keychain', async () => {
    mockStore.set(`${SESSION_KEY_KEYRING_SERVICE}\0${ACCOUNT}`, randomBytes(32).toString('base64'));
    const made = makeDeps({ interactive: false, orphaned: ORPHANED });

    await runCli(['--username', ACCOUNT, '--password', 'pw'], made.deps);

    expect(made.encryptedSessionFiles).not.toHaveBeenCalled();
    expect(made.exit).toHaveBeenCalledWith(0);
  });

  it.each([
    ['--no-encrypt', ['--no-encrypt']],
    ['--encryption-key-file', ['--encryption-key-file', '/k']],
  ])('does not look for orphaned files with %s', async (_label, flags) => {
    const made = makeDeps({ interactive: false, orphaned: ORPHANED });

    await runCli(['--username', ACCOUNT, '--password', 'pw', ...flags], made.deps);

    expect(made.encryptedSessionFiles).not.toHaveBeenCalled();
    expect(made.exit).toHaveBeenCalledWith(0);
  });

  it('reports PyiCloudSessionKeyMissingException from create() as a usage error (exit 2)', async () => {
    const createService = jest
      .fn()
      .mockRejectedValue(new PyiCloudSessionKeyMissingException(ACCOUNT, ORPHANED));
    const made = makeDeps({ interactive: false, createService });

    await runCli(['--username', ACCOUNT, '--password', 'pw'], made.deps);

    expect(made.err).toHaveLength(1);
    expect(made.err[0]).toContain(ORPHANED[0]);
    expect(made.exit).toHaveBeenCalledWith(2);
  });

  it('keeps the missing-password flows: prompt when interactive, "No password supplied" with -n', async () => {
    const interactive = makeDeps({ interactive: true });
    await runCli(['--username', ACCOUNT, '--no-encrypt'], interactive.deps);
    expect(interactive.prompt).toHaveBeenCalledWith(ACCOUNT);
    expect(interactive.createService).toHaveBeenCalledWith(ACCOUNT, 'typed-pw', false, false, '');
    expect(interactive.exit).toHaveBeenCalledWith(0);

    // The interactive run accepted "Save password in keyring?"; start empty again.
    mockStore.clear();
    const batch = makeDeps({ interactive: false });
    await runCli(['--username', ACCOUNT, '-n'], batch.deps);
    expect(batch.prompt).not.toHaveBeenCalled();
    expect(batch.err).toEqual(['No password supplied']);
    expect(batch.exit).toHaveBeenCalledWith(2);
  });
});
