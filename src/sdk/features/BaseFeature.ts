import type { HttpClientMethods } from '../../http/HttpClient.js';
import type { WorkspaceUuid } from '../../types/index.js';
import type { WorkspaceKeyProvider } from '../../services/key-store.js';

/**
 * Interface for workspace-specific HTTP client
 */
export interface WorkspaceClient extends HttpClientMethods {}

/**
 * Base interface for feature modules that need access to HTTP client
 */
export interface FeatureContext {
    getWorkspaceClient: (workspaceUuid: WorkspaceUuid) => WorkspaceClient;
    /** Key store of the owning SDK instance */
    keyStore: WorkspaceKeyProvider;
    /**
     * Legacy behaviour: when true, inline entries that fail to decrypt are returned with
     * empty content instead of throwing a DecryptionError. Default: false (strict).
     */
    allowDecryptionFailures?: boolean;
}

