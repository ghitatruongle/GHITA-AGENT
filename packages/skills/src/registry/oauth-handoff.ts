import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SaaSConnection, SaaSAppDefinition } from './saas-apps-registry.js';
import { SAAS_APPS } from './saas-apps-registry.js';

// Exact-id index over the static SAAS_APPS table (ids are unique — see
// composioAdapter's SAAS_APP_BY_ID). Built once at module load.
const SAAS_APP_BY_ID = new Map(SAAS_APPS.map((app) => [app.id, app]));

// Helper to generate base64url representation from a Buffer
function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

export interface OAuthSession {
  appId: string;
  redirectUri: string;
  state: string;
  codeVerifier: string;
  codeChallenge: string;
  createdAt: number;
}

/**
 * Handles generating OAuth state, PKCE verifiers/challenges, and validating callbacks.
 */
export class OAuthHandoffManager {
  private sessions = new Map<string, OAuthSession>();
  public sessionTimeoutMs = 10 * 60 * 1000; // 10 minutes default

  /**
   * Generates authorization URL, state random string, and PKCE verifier/challenge.
   */
  public generateSession(
    appId: string,
    redirectUri: string,
    scope?: string,
  ): {
    url: string;
    state: string;
    codeVerifier: string;
    codeChallenge: string;
  } {
    const state = crypto.randomBytes(16).toString('hex');
    const verifier = base64url(crypto.randomBytes(32));

    // S256 Challenge method
    const hash = crypto.createHash('sha256').update(verifier).digest();
    const challenge = base64url(hash);

    const session: OAuthSession = {
      appId,
      redirectUri,
      state,
      codeVerifier: verifier,
      codeChallenge: challenge,
      createdAt: Date.now(),
    };

    this.sessions.set(state, session);

    const url = `https://auth.ghita.ai/oauth/authorize?response_type=code&client_id=ghita_client&redirect_uri=${encodeURIComponent(
      redirectUri,
    )}&state=${state}&code_challenge=${challenge}&code_challenge_method=S256&scope=${encodeURIComponent(
      scope || '',
    )}`;

    return {
      url,
      state,
      codeVerifier: verifier,
      codeChallenge: challenge,
    };
  }

  /**
   * Validates state, verifier, and completes the OAuth callback.
   *
   * v0.8.0: This method NEVER mints simulated/mock tokens. There is no real
   * provider token exchange configured for this handoff, so returning a
   * fabricated "mock_access_…" token would make the connection appear valid
   * when nothing was actually authorized. Instead it throws a clear error and
   * the caller must store credentials obtained from a real provider exchange.
   */
  public async handleCallback(
    state: string,
    _code: string,
    incomingVerifier?: string,
  ): Promise<SaaSConnection> {
    const session = this.sessions.get(state);
    if (!session) {
      throw new Error('OAuth session not found');
    }

    if (Date.now() - session.createdAt > this.sessionTimeoutMs) {
      this.sessions.delete(state);
      throw new Error('OAuth session expired');
    }

    if (incomingVerifier) {
      const hash = crypto.createHash('sha256').update(incomingVerifier).digest();
      const computedChallenge = base64url(hash);
      if (computedChallenge !== session.codeChallenge) {
        throw new Error('PKCE verification failed');
      }
    }

    // Clean up used session
    this.sessions.delete(state);

    throw new Error(
      `OAuth callback for "${session.appId}" could not be completed: no real token ` +
        'exchange is configured. Store credentials returned by a genuine provider ' +
        'exchanges directly rather than relying on this simulated handoff.',
    );
  }

  /**
   * Directly registers/sets a session for testing purposes.
   */
  public setSession(state: string, session: OAuthSession): void {
    this.sessions.set(state, session);
  }
}

/**
 * Securely stores credentials using AES-256-GCM.
 */
export class KeychainStore {
  private cache = new Map<string, SaaSConnection>();
  /** Optional on-disk path for the encrypted credentials file. */
  public readonly storagePath?: string;
  /** Master password used for AES-256-GCM encryption. Private — never
   *  exposed via toString()/JSON.stringify because it's a class field
   *  rather than a parameter property. */
  private readonly masterPassword: string;

  /**
   * @param storagePath Path to the encrypted credentials file.
   * @param masterPassword Optional override for the master password. When omitted,
   *                      reads `GHITA_KEYCHAIN_PASSWORD` from the environment.
   *                      Throws on construction if neither is available — refuses
   *                      to silently fall back to a hard-coded default.
   */
  constructor(storagePath?: string, masterPassword?: string) {
    const envPwd =
      typeof process !== 'undefined' ? process.env?.GHITA_KEYCHAIN_PASSWORD : undefined;
    const resolved = masterPassword ?? envPwd;
    if (!resolved || resolved.length < 16) {
      throw new Error(
        'KeychainStore requires a master password of at least 16 chars. ' +
          'Pass it explicitly or set the GHITA_KEYCHAIN_PASSWORD environment variable.',
      );
    }
    this.masterPassword = resolved;
    this.storagePath = storagePath;
  }

  private encrypt(data: string): string {
    const iv = crypto.randomBytes(12);
    const salt = crypto.randomBytes(16);
    const key = crypto.scryptSync(this.masterPassword, salt, 32);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });

    let encrypted = cipher.update(data, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');

    return `${salt.toString('hex')}:${iv.toString('hex')}:${authTag}:${encrypted}`;
  }

  private decrypt(ciphertext: string): string {
    const parts = ciphertext.split(':');
    if (parts.length !== 4) {
      throw new Error('Invalid ciphertext format');
    }
    const [saltHex, ivHex, authTagHex, encryptedHex] = parts as [string, string, string, string];
    const salt = Buffer.from(saltHex, 'hex');
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');

    const key = crypto.scryptSync(this.masterPassword, salt, 32);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);

    let decrypted: string = decipher.update(encryptedHex, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  }

  private async save(): Promise<void> {
    if (!this.storagePath) return;
    const dataStr = JSON.stringify(Array.from(this.cache.entries()));
    const encrypted = this.encrypt(dataStr);
    await fs.promises.mkdir(path.dirname(this.storagePath), { recursive: true });
    await fs.promises.writeFile(this.storagePath, encrypted, 'utf8');
  }

  private async load(): Promise<void> {
    if (!this.storagePath) return;
    if (!fs.existsSync(this.storagePath)) {
      this.cache.clear();
      return;
    }
    // If we already have cache populated (e.g. by a previous successful load
    // in the same process), reuse it — avoids re-decrypting on every call.
    if (this.cache.size > 0) return;

    let raw: string;
    try {
      raw = await fs.promises.readFile(this.storagePath, 'utf8');
    } catch (err) {
      // Read failure — leave cache empty but do NOT destroy existing memory
      throw new Error(
        `KeychainStore: failed to read credentials file at ${this.storagePath}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    let decrypted: string;
    try {
      decrypted = this.decrypt(raw);
    } catch (err) {
      // SECURITY: do NOT clear cache or overwrite the file on decrypt failure.
      // The most likely cause is a wrong master password or file corruption;
      // silently nuking the file would lock the user out of all stored SaaS
      // connections. Surface the error instead and keep the on-disk file
      // intact for offline recovery.
      throw new Error(
        'KeychainStore: failed to decrypt credentials. The file at ' +
          `${this.storagePath} was preserved untouched. Verify GHITA_KEYCHAIN_PASSWORD. ` +
          `Underlying error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    try {
      const entries = JSON.parse(decrypted) as [string, SaaSConnection][];
      this.cache = new Map(entries);
    } catch (err) {
      throw new Error(
        'KeychainStore: decrypted payload is not valid JSON — refusing to load. ' +
          `Underlying error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  public async setCredential(conn: SaaSConnection): Promise<void> {
    await this.load();
    const key = `${conn.appId.toLowerCase()}:${conn.accountId || 'default'}`;
    this.cache.set(key, conn);
    await this.save();
  }

  public async getCredential(
    appId: string,
    accountId?: string,
  ): Promise<SaaSConnection | undefined> {
    await this.load();
    const key = `${appId.toLowerCase()}:${accountId || 'default'}`;
    return this.cache.get(key);
  }

  public async removeCredential(appId: string, accountId?: string): Promise<boolean> {
    await this.load();
    const key = `${appId.toLowerCase()}:${accountId || 'default'}`;
    const deleted = this.cache.delete(key);
    if (deleted) {
      await this.save();
    }
    return deleted;
  }

  public async listConnectedApps(): Promise<string[]> {
    await this.load();
    const apps = new Set<string>();
    for (const key of this.cache.keys()) {
      const appId = key.split(':')[0];
      if (appId) {
        apps.add(appId);
      }
    }
    return Array.from(apps);
  }
}

/**
 * Access control permission gates for SaaS integrations.
 */
export class PermissionGateManager {
  public allowedProviders = new Set<string>();
  public deniedProviders = new Set<string>();
  public allowedActions = new Set<string>();
  public deniedActions = new Set<string>();

  private dialogHandler: ((appId: string, action?: string) => Promise<boolean>) | null = null;

  /**
   * Sets the dialog callback that displays the confirmation prompt to the user.
   */
  public setDialogHandler(handler: (appId: string, action?: string) => Promise<boolean>): void {
    this.dialogHandler = handler;
  }

  /**
   * Grants a permission policy.
   */
  public grantPermission(appId: string, action?: string): void {
    const appKey = appId.toLowerCase();
    if (action) {
      this.allowedActions.add(`${appKey}:${action.toLowerCase()}`);
      this.deniedActions.delete(`${appKey}:${action.toLowerCase()}`);
    } else {
      this.allowedProviders.add(appKey);
      this.deniedProviders.delete(appKey);
    }
  }

  /**
   * Revokes a permission policy.
   */
  public revokePermission(appId: string, action?: string): void {
    const appKey = appId.toLowerCase();
    if (action) {
      this.allowedActions.delete(`${appKey}:${action.toLowerCase()}`);
      this.deniedActions.delete(`${appKey}:${action.toLowerCase()}`);
    } else {
      this.allowedProviders.delete(appKey);
      this.deniedProviders.delete(appKey);
    }
  }

  /**
   * Checks if permission is granted, otherwise prompts the user via dialog.
   */
  public async checkPermission(appId: string, action?: string): Promise<boolean> {
    const appKey = appId.toLowerCase();
    const actionKey = action ? `${appKey}:${action.toLowerCase()}` : undefined;

    if (this.deniedProviders.has(appKey)) return false;
    if (actionKey && this.deniedActions.has(actionKey)) return false;

    if (actionKey && this.allowedActions.has(actionKey)) return true;
    if (this.allowedProviders.has(appKey)) return true;

    // No explicit dialog handler is wired → fail closed. Auto-approving every
    // SaaS action by default would silently hand out permissions nobody
    // reviewed. Callers must call setDialogHandler() (or pre-grant) to allow.
    if (!this.dialogHandler) return false;
    const approved = await this.dialogHandler(appId, action);
    if (approved) {
      if (actionKey) {
        this.allowedActions.add(actionKey);
      } else {
        this.allowedProviders.add(appKey);
      }
    } else {
      if (actionKey) {
        this.deniedActions.add(actionKey);
      } else {
        this.deniedProviders.add(appKey);
      }
    }

    return approved;
  }
}

/**
 * Resolves a toolkitSlug (e.g. "composio/slack", "slack_toolkit") to its SaaSAppDefinition.
 */
export function discoverToolkitSlug(toolkitSlug: string): SaaSAppDefinition | undefined {
  const slug = toolkitSlug.toLowerCase().trim();
  const clean = slug.replace(
    /(composio\/|toolkit-|-toolkit|_toolkit|tool-|-integration|_integration)/g,
    '',
  );

  // Exact-id hits go through a module-level index (SAAS_APPS ids are unique);
  // only the fuzzy fallback in the `if` below still scans linearly.
  let match = SAAS_APP_BY_ID.get(clean);
  if (!match) {
    match = SAAS_APPS.find((app) => app.id.includes(clean) || clean.includes(app.id));
  }
  return match;
}
