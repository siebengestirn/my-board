/**
 * Vault-scoped Google Keep token migration. SecretStorage's `null` means no
 * entry; an empty string is the stored marker for a disconnected credential
 * and must never cause a legacy token to be resurrected.
 */
/**
 * Vault-scoped localStorage key for sync metadata. localStorage itself is
 * shared across vaults on the same origin, so the vault path is folded into
 * the key: two vaults synced to different Google accounts must never share
 * cursors, email, or remote mappings. An empty path (API unavailable in a
 * test harness) falls back to the legacy shared key.
 */
export function googleKeepStateStorageKey(vaultPath: string): string {
  const legacy = 'my-board:google-keep-sync:v1';
  if (!vaultPath) return legacy;
  let hash = 5381;
  for (let i = 0; i < vaultPath.length; i += 1) {
    hash = ((hash << 5) + hash + vaultPath.charCodeAt(i)) >>> 0;
  }
  return `${legacy}:${hash.toString(16)}`;
}

export interface KeepSecretStorage {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
}

export interface KeepLegacyMetadataStorage {
  write(value: Record<string, unknown>): void;
  remove(): void;
}

export type KeepTokenRestoreWarning =
  'secret-unavailable' | 'migration-failed' | 'secret-read-failed' | 'legacy-cleanup-failed';

export interface KeepTokenRestoreResult {
  token: string;
  warning?: KeepTokenRestoreWarning;
}

/**
 * Loads a token from SecretStorage, migrates a legacy token when possible,
 * and always attempts to scrub the legacy plaintext field. Migration is
 * fail-closed: an untrusted legacy token is never returned if it cannot be
 * moved into SecretStorage and removed from the old metadata record.
 */
export function restoreGoogleKeepToken(
  record: Record<string, unknown>,
  secretStorage: KeepSecretStorage | undefined,
  legacyStorage: KeepLegacyMetadataStorage,
  secretId: string,
): KeepTokenRestoreResult {
  const hasLegacyField = Object.prototype.hasOwnProperty.call(record, 'token');
  const legacyToken = typeof record.token === 'string' ? record.token : '';

  const scrubLegacyField = (): boolean => {
    if (!hasLegacyField) return true;
    const safeRecord = { ...record };
    delete safeRecord.token;
    try {
      legacyStorage.write(safeRecord);
      return true;
    } catch {
      try {
        legacyStorage.remove();
        return true;
      } catch {
        return false;
      }
    }
  };

  let storedSecret: string | null;
  try {
    storedSecret = secretStorage?.getSecret(secretId) ?? null;
  } catch {
    const cleaned = scrubLegacyField();
    return { token: '', warning: cleaned ? 'secret-read-failed' : 'legacy-cleanup-failed' };
  }

  // Do not use truthiness here: an empty value is a stored, intentional
  // disconnect, whereas null means that no SecretStorage entry exists.
  if (storedSecret !== null) {
    const cleaned = scrubLegacyField();
    return cleaned ? { token: storedSecret } : { token: '', warning: 'legacy-cleanup-failed' };
  }

  if (!legacyToken) {
    const cleaned = scrubLegacyField();
    return cleaned ? { token: '' } : { token: '', warning: 'legacy-cleanup-failed' };
  }

  if (!secretStorage) {
    const cleaned = scrubLegacyField();
    return { token: '', warning: cleaned ? 'secret-unavailable' : 'legacy-cleanup-failed' };
  }

  try {
    secretStorage.setSecret(secretId, legacyToken);
  } catch {
    const cleaned = scrubLegacyField();
    return { token: '', warning: cleaned ? 'migration-failed' : 'legacy-cleanup-failed' };
  }

  const cleaned = scrubLegacyField();
  return cleaned ? { token: legacyToken } : { token: '', warning: 'legacy-cleanup-failed' };
}
