import type { WorkspacePrivateKey, WorkspacePublicKey, WorkspaceUuid } from '../types/index.js';
import { normalizePgpPrivateKey } from '../utils/pgp-key.js';

export interface WorkspaceKeys {
    public?: WorkspacePublicKey;
    private?: WorkspacePrivateKey;
}

/** Read-only view of a key store, used by the encryption helpers. */
export interface WorkspaceKeyProvider {
    getWorkspaceKeys(workspaceUuid: WorkspaceUuid): WorkspaceKeys;
}

function storeKey(workspaceUuid: WorkspaceUuid): string {
    const compact = workspaceUuid.replace(/-/g, '');
    return /^[0-9a-f]{32}$/i.test(compact) ? compact.toLowerCase() : workspaceUuid;
}

/**
 * In-memory store of workspace PGP keys.
 *
 * Each `WecanComply` instance owns its own `KeyStore`, so keys loaded by one SDK
 * instance are never visible to another one. UUIDs are matched with or without dashes.
 */
export class KeyStore implements WorkspaceKeyProvider {
    private readonly keys = new Map<string, WorkspaceKeys>();

    /**
     * @param fallback - optional read-only store consulted when a workspace has no keys here
     *                   (used for backward compatibility with the deprecated global helpers).
     */
    constructor(private readonly fallback?: WorkspaceKeyProvider) {}

    setWorkspaceKeys(workspaceUuid: WorkspaceUuid, keys: WorkspaceKeys): void {
        if (!workspaceUuid) throw new Error('workspaceUuid is required');
        const k = storeKey(workspaceUuid);
        const existing = this.keys.get(k);
        this.keys.set(k, {
            public: keys.public ?? existing?.public,
            private: keys.private != null ? normalizePgpPrivateKey(keys.private) : existing?.private,
        });
    }

    setWorkspacePublicKey(workspaceUuid: WorkspaceUuid, publicKey: WorkspacePublicKey): void {
        this.setWorkspaceKeys(workspaceUuid, { public: publicKey });
    }

    setWorkspacePrivateKey(workspaceUuid: WorkspaceUuid, privateKey: WorkspacePrivateKey): void {
        this.setWorkspaceKeys(workspaceUuid, { private: privateKey });
    }

    getWorkspaceKeys(workspaceUuid: WorkspaceUuid): WorkspaceKeys {
        const own = this.keys.get(storeKey(workspaceUuid));
        if (own) return { ...own };
        return this.fallback ? this.fallback.getWorkspaceKeys(workspaceUuid) : {};
    }

    getPublicKey(workspaceUuid: WorkspaceUuid): WorkspacePublicKey | undefined {
        return this.getWorkspaceKeys(workspaceUuid).public;
    }

    getPrivateKey(workspaceUuid: WorkspaceUuid): WorkspacePrivateKey | undefined {
        return this.getWorkspaceKeys(workspaceUuid).private;
    }

    clearWorkspaceKeys(workspaceUuid: WorkspaceUuid): void {
        this.keys.delete(storeKey(workspaceUuid));
    }

    clearAllWorkspaceKeys(): void {
        this.keys.clear();
    }
}

/**
 * Process-wide store backing the legacy module-level helpers below.
 * @deprecated Keys loaded through `WecanComply.create({ workspaceKeys })` now live in the
 * instance's own store (`sdk.keyStore`). The functions below are kept for backward
 * compatibility; keys set through them are visible to every SDK instance as a fallback.
 */
export const globalKeyStore = new KeyStore();

/** @deprecated Use `sdk.keyStore.setWorkspaceKeys()` instead. */
export function setWorkspaceKeys(workspaceUuid: WorkspaceUuid, keys: WorkspaceKeys): void {
    globalKeyStore.setWorkspaceKeys(workspaceUuid, keys);
}

/** @deprecated Use `sdk.keyStore.setWorkspacePublicKey()` instead. */
export function setWorkspacePublicKey(workspaceUuid: WorkspaceUuid, publicKey: WorkspacePublicKey): void {
    globalKeyStore.setWorkspacePublicKey(workspaceUuid, publicKey);
}

/** @deprecated Use `sdk.keyStore.setWorkspacePrivateKey()` instead. */
export function setWorkspacePrivateKey(workspaceUuid: WorkspaceUuid, privateKey: WorkspacePrivateKey): void {
    globalKeyStore.setWorkspacePrivateKey(workspaceUuid, privateKey);
}

/** @deprecated Use `sdk.keyStore.getWorkspaceKeys()` instead. */
export function getWorkspaceKeys(workspaceUuid: WorkspaceUuid): WorkspaceKeys {
    return globalKeyStore.getWorkspaceKeys(workspaceUuid);
}

/** @deprecated Use `sdk.keyStore.getPublicKey()` instead. */
export function getPublicKey(workspaceUuid: WorkspaceUuid): WorkspacePublicKey | undefined {
    return globalKeyStore.getPublicKey(workspaceUuid);
}

/** @deprecated Use `sdk.keyStore.getPrivateKey()` instead. */
export function getPrivateKey(workspaceUuid: WorkspaceUuid): WorkspacePrivateKey | undefined {
    return globalKeyStore.getPrivateKey(workspaceUuid);
}

/** @deprecated Use `sdk.keyStore.clearWorkspaceKeys()` instead. */
export function clearWorkspaceKeys(workspaceUuid: WorkspaceUuid): void {
    globalKeyStore.clearWorkspaceKeys(workspaceUuid);
}

/** @deprecated Use `sdk.keyStore.clearAllWorkspaceKeys()` instead. */
export function clearAllWorkspaceKeys(): void {
    globalKeyStore.clearAllWorkspaceKeys();
}
