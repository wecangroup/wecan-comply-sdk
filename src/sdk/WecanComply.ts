import { HttpClientLike as HttpClient, HttpMethod, HeadersInitLike } from '../http/HttpClient.js';
import axios from 'axios';
import type { AxiosError } from 'axios';
import { createAxiosHttpClient } from '../http/axiosAdapter.js';
import axiosRetry from 'axios-retry';
import type { 
    WorkspaceUuid, 
    WorkspaceDetails, 
    WorkspacePrivateKey,
    BusinessType,
    PushCategory,
    Relation,
    NetworkEntry,
    VaultUuid,
    VaultAnswer,
    Vault,
    CreateVaultOptions,
    VaultPlaceholder,
    ExternalFormRequestUuid,
    ExternalFormRequest,
    ExternalFormRequestStatus,
    ExternalFormAnswerRequest,
    ExternalFormFileUploadResponse,
    ExternalFormRequestMetadata,
    ExternalFormRequestListOptions,
    PaginatedExternalFormRequestList } from '../types/index.js';
import { KeyStore, globalKeyStore } from '../services/key-store.js';
import { setOpenPgpConfigOverrides } from '../services/encryption.js';
import type { PartialConfig } from 'openpgp';
import { WorkspaceFeature } from './features/workspace.js';
import { VaultFeature } from './features/vault.js';
import { ExternalFormRequestFeature } from './features/external-form-request.js';
import type { FeatureContext, WorkspaceClient } from './features/BaseFeature.js';
import type { ComplyEnvironment } from './workspace-environment.js';
import { resolveWorkspaceUrlTemplate, buildWorkspaceBaseUrl, normalizeWorkspaceUuid } from './workspace-environment.js';

export type { ComplyEnvironment } from './workspace-environment.js';

/**
 * Configuration for workspace keys (public and private)
 */
export interface WorkspaceKeyConfig {
    /** The UUID of the workspace */
    workspaceUuid: WorkspaceUuid;
    /** The private key for the workspace (PGP format) */
    privateKey: WorkspacePrivateKey;
}

type WecanComplyOptionsBase = {
    /** Access token for authentication */
    accessToken: string;
    /** List of workspace private keys to load */
    workspaceKeys?: WorkspaceKeyConfig[];
    /** Request timeout in milliseconds (default: 30000) */
    timeoutMs?: number;
    /** Number of retries for failed requests (default: 2) */
    retries?: number;
    /** Custom HTTP client implementation */
    http?: HttpClient;
    /** Default headers for all requests */
    defaultHeaders?: HeadersInitLike;
    /** Callback function called when a 401 Unauthorized error occurs */
    onUnauthorized?: (error: Error) => void | Promise<void>;
    /**
     * Enable debug logging for workspace client requests (default: false).
     * Only the HTTP method, path (without query string) and response status are logged;
     * request/response bodies are never logged.
     */
    debug?: boolean;
    /**
     * Legacy behaviour: return empty content for inline vault entries that fail to decrypt
     * instead of throwing a `DecryptionError` (default: false = strict).
     * @deprecated Only use temporarily while migrating.
     */
    allowDecryptionFailures?: boolean;
    /**
     * Process-wide overrides of the hardened OpenPGP configuration
     * (e.g. `{ minRSABits: 2048 }` for legacy workspace keys). Use with care.
     */
    openpgpConfigOverrides?: PartialConfig;
};

/**
 * Options for creating a WecanComply SDK instance.
 * Provide either `environment` (recommended) or `workspaceUrlTemplate`, not both.
 */
export type WecanComplyOptions = WecanComplyOptionsBase & (
    | {
          /**
           * Wecan Comply deployment environment (recommended).
           * Resolves to the matching workspace URL template for dev, int, or prod.
           */
          environment: ComplyEnvironment;
          workspaceUrlTemplate?: never;
      }
    | {
          /**
           * Template for workspace URLs (legacy / custom).
           * Must include `{workspaceUuid}` as a placeholder.
           * @example 'https://{workspaceUuid}.workspaces.int.wecancomply.arcanite.ch'
           */
          workspaceUrlTemplate: string;
          environment?: never;
      }
);

function joinUrl(baseUrl: string, path: string): string {
    const base = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
    const p = path.startsWith('/') ? path : `/${path}`;
    return `${base}${p}`;
}

/**
 * Main SDK class for interacting with the Wecan Comply API
 * 
 * @example
 * ```typescript
 * const sdk = await WecanComply.create({
 *   accessToken: 'your-access-token',
 *   environment: 'int',
 *   workspaceKeys: [{
 *     workspaceUuid: 'workspace-uuid',
 *     privateKey: '-----BEGIN PGP PRIVATE KEY BLOCK-----...'
 *   }]
 * });
 * 
 * const vaults = await sdk.getAllVaults('workspace-uuid');
 * ```
 */
export class WecanComply {
    private readonly http: HttpClient;
    private readonly accessToken: string;
    private readonly timeoutMs: number;
    private readonly retries: number;
    private readonly defaultHeaders: HeadersInitLike;
    private readonly workspaceUrlTemplate: string;
    private readonly onUnauthorized?: (error: Error) => void | Promise<void>;
    private readonly debug: boolean;

    /** Workspace keys loaded by this instance (isolated from other SDK instances). */
    public readonly keyStore: KeyStore;
    
    // Feature modules
    public readonly workspace: WorkspaceFeature;
    public readonly vault: VaultFeature;
    public readonly externalFormRequest: ExternalFormRequestFeature;

    private constructor(options: WecanComplyOptions) {
        this.accessToken = options.accessToken;
        this.timeoutMs = options.timeoutMs ?? 30_000;
        this.retries = options.retries ?? 2;
        this.workspaceUrlTemplate = resolveWorkspaceUrlTemplate(options);
        this.debug = options.debug ?? false;
        // Per-instance key store; the deprecated global store is only a read fallback.
        this.keyStore = new KeyStore(globalKeyStore);
        if (options.openpgpConfigOverrides) {
            setOpenPgpConfigOverrides(options.openpgpConfigOverrides);
        }
        
        if (options.http) {
            this.http = options.http;
        } else {
            const axiosInstance = axios.create();
            axiosRetry(axiosInstance, {
                retries: this.retries,
                retryDelay: axiosRetry.exponentialDelay,
                retryCondition: (error: AxiosError) => {
                    const status = error.response?.status;
                    if (!status) return true; // network/timeouts
                    return status === 408 || status === 429 || (status >= 500 && status < 600);
                },
            });
            this.http = createAxiosHttpClient(axiosInstance);
        }
        this.defaultHeaders = options.defaultHeaders ?? { 'content-type': 'application/json' };
        this.onUnauthorized = options.onUnauthorized;

        // Initialize feature modules
        const featureContext: FeatureContext = {
            getWorkspaceClient: (workspaceUuid: WorkspaceUuid) => this.getWorkspaceClient(workspaceUuid),
            keyStore: this.keyStore,
            allowDecryptionFailures: options.allowDecryptionFailures ?? false,
        };
        
        this.workspace = new WorkspaceFeature(featureContext);
        this.vault = new VaultFeature(featureContext);
        this.externalFormRequest = new ExternalFormRequestFeature(featureContext);
    }

    /**
     * Factory method that creates a configured WecanComply SDK instance
     * 
     * @param options - Configuration options for the SDK instance
     * @returns A configured WecanComply instance
     * 
     * @example
     * ```typescript
     * const sdk = await WecanComply.create({
     *   accessToken: 'your-access-token',
     *   environment: 'int',
     *   workspaceKeys: [{
     *     workspaceUuid: 'workspace-uuid',
     *     privateKey: '-----BEGIN PGP PRIVATE KEY BLOCK-----...'
     *   }],
     *   debug: true // Enable logging of workspace API calls
     * });
     * ```
     */
    static async create(options: WecanComplyOptions): Promise<WecanComply> {
        const retries = options.retries ?? 2;

        let http = options.http;
        if (!http) {
            const axiosInstance = axios.create();
            axiosRetry(axiosInstance, {
                retries,
                retryDelay: axiosRetry.exponentialDelay,
                retryCondition: (error: AxiosError) => {
                    const status = error.response?.status;
                    if (!status) return true;
                    return status === 408 || status === 429 || (status >= 500 && status < 600);
                },
            });
            http = createAxiosHttpClient(axiosInstance);
        }

        const instance = new WecanComply({
            ...options,
            http,
        });

        // Load workspace keys if provided
        if (options.workspaceKeys && options.workspaceKeys.length > 0) {
            await instance.loadWorkspaceKeys(options.workspaceKeys);
        }

        return instance;
    }

    private buildHeaders(extra?: HeadersInitLike): HeadersInitLike {
        const headers: HeadersInitLike = { ...this.defaultHeaders, ...extra };
        headers['authorization'] = `API-Key ${this.accessToken}`;
        return headers;
    }

    private async send<T>(method: HttpMethod, path: string, baseUrl: string, body?: unknown, headers?: HeadersInitLike): Promise<T> {
        const url = joinUrl(baseUrl, path);
        try {
            const response = await this.http.request<T>({
                method,
                url,
                body,
                headers: this.buildHeaders(headers),
                timeoutMs: this.timeoutMs,
            });
            return response.data;
        } catch (err: any) {
            const status: number | undefined = err?.status ?? err?.response?.status;
            // On 401, call onUnauthorized callback if provided
            if (status === 401 && this.onUnauthorized) {
                await this.onUnauthorized(new Error('Unauthorized'));
            }
            throw err;
        }
    }

    /**
     * Load workspace keys from provided configuration and fetch public keys from API
     * @private
     */
    private async loadWorkspaceKeys(workspaceKeys: WorkspaceKeyConfig[]): Promise<void> {
        for (const { workspaceUuid, privateKey } of workspaceKeys) {
            const normalizedUuid = normalizeWorkspaceUuid(workspaceUuid);
            // Fetch workspace public key from API
            const workspaceDetails = await this.getWorkspaceDetails(normalizedUuid);

            if (!workspaceDetails?.public_key) {
                throw new Error(`Failed to get workspace public key for workspace ${normalizedUuid}`);
            }

            // Store both public and private keys in this instance's store
            // (private key is normalized in key-store)
            this.keyStore.setWorkspaceKeys(normalizedUuid, {
                public: workspaceDetails.public_key,
                private: privateKey,
            });
        }
    }

    /**
     * Get a workspace-specific HTTP client for making API calls to workspace endpoints
     * @param workspaceUuid - The UUID of the workspace
     * @returns A workspace client (with optional debug logging if enabled)
     * @throws InvalidWorkspaceUuidError if the UUID is not 32 hex chars (dashes optional)
     * @throws InvalidWorkspaceUrlError if the resulting URL does not target the configured domain
     */
    getWorkspaceClient(workspaceUuid: WorkspaceUuid): WorkspaceClient {
        // Central validation point: every public method taking a workspace UUID goes through here.
        const workspaceBaseUrl = buildWorkspaceBaseUrl(this.workspaceUrlTemplate, workspaceUuid);

        const call = async <T>(method: HttpMethod, path: string, body?: unknown, headers?: HeadersInitLike): Promise<T> => {
            if (!this.debug) {
                return this.send<T>(method, path, workspaceBaseUrl, body, headers);
            }
            // Debug log: method, path (query string stripped) and status only — never bodies.
            const safePath = String(path).split('?')[0];
            try {
                const result = await this.send<T>(method, path, workspaceBaseUrl, body, headers);
                console.log(`[WorkspaceClient] ${method} ${safePath} -> 2xx`);
                return result;
            } catch (err: any) {
                const status = err?.status ?? err?.response?.status ?? 'error';
                console.log(`[WorkspaceClient] ${method} ${safePath} -> ${status}`);
                throw err;
            }
        };

        return {
            get: <T = unknown>(path: string, headers?: HeadersInitLike) => call<T>('GET', path, undefined, headers),
            post: <T = unknown>(path: string, body?: unknown, headers?: HeadersInitLike) => call<T>('POST', path, body, headers),
            put: <T = unknown>(path: string, body?: unknown, headers?: HeadersInitLike) => call<T>('PUT', path, body, headers),
            patch: <T = unknown>(path: string, body?: unknown, headers?: HeadersInitLike) => call<T>('PATCH', path, body, headers),
            delete: <T = unknown>(path: string, headers?: HeadersInitLike) => call<T>('DELETE', path, undefined, headers),
        };
    }

    /**
     * Get workspace details including public key
     * @param workspaceUuid - The UUID of the workspace
     * @returns Workspace details including UUID, URL, name, business type, and public key
     */
    async getWorkspaceDetails(workspaceUuid: WorkspaceUuid): Promise<WorkspaceDetails> {
        return this.workspace.getWorkspaceDetails(workspaceUuid);
    }

    /**
     * Get available business types for a workspace
     * @param workspaceUuid - The UUID of the workspace
     * @param availableForBusinessType - Optional filter for business types available for a specific business type
     * @returns List of available business types
     */
    async getBusinessTypes(
        workspaceUuid: WorkspaceUuid,
        availableForBusinessType?: string
    ): Promise<BusinessType[]> {
        return this.workspace.getBusinessTypes(workspaceUuid, availableForBusinessType);
    }

    /**
     * Get active relations for a workspace
     * @param workspaceUuid - The UUID of the workspace
     * @returns List of active relations with their details
     */
    async getRelations(workspaceUuid: WorkspaceUuid): Promise<Relation[]> {
        return this.workspace.getRelations(workspaceUuid);
    }

    /**
     * Get network entries for a workspace
     * @param workspaceUuid - The UUID of the workspace
     * @param businessType - Optional filter by business type
     * @returns List of network entries
     */
    async getNetworkEntries(
        workspaceUuid: WorkspaceUuid,
        businessType?: string
    ): Promise<NetworkEntry[]> {
        return this.workspace.getNetworkEntries(workspaceUuid, businessType);
    }

    /**
     * Get all vaults (answer pools) for a workspace
     * @param workspaceUuid - The UUID of the workspace
     * @returns List of vaults with their basic information
     */
    async getAllVaults(workspaceUuid: WorkspaceUuid): Promise<Vault[]> {
        return this.vault.getAllVaults(workspaceUuid);
    }

    /**
     * Get vault placeholders (template structure) for a specific vault
     * @param workspaceUuid - The UUID of the workspace
     * @param vaultId - The UUID of the vault
     * @returns List of vault placeholders defining the structure of the vault
     */
    async getVaultPlaceholders(
        workspaceUuid: WorkspaceUuid,
        vaultId: VaultUuid
    ): Promise<VaultPlaceholder[]> {
        return this.vault.getVaultPlaceholders(workspaceUuid, vaultId);
    }

    /**
     * Get vault answers (decrypted content) for a specific vault
     * @param workspaceUuid - The UUID of the workspace
     * @param vaultId - The UUID of the vault
     * @returns List of vault answers with decrypted inline content
     */
    async getVaultAnswers(
        workspaceUuid: WorkspaceUuid,
        vaultId: VaultUuid
    ): Promise<VaultAnswer[]> {
        return this.vault.getVaultAnswers(workspaceUuid, vaultId);
    }

    /**
     * Get answer contents for a push form by its UUID (decrypted)
     * @param workspaceUuid - The UUID of the workspace
     * @param pushFormUuid - The UUID of the push form
     * @returns Answer contents (results and count), with inline content decrypted
     */
    async getPushFormAnswerContents(
        workspaceUuid: WorkspaceUuid,
        pushFormUuid: string
    ): Promise<{ results: VaultAnswer[]; count: number }> {
        return this.vault.getPushFormAnswerContents(workspaceUuid, pushFormUuid);
    }

    /**
     * Download and decrypt a file from a vault
     * @param workspaceUuid - The UUID of the workspace
     * @param fileUuid - The UUID of the file to download
     * @param fileMimetype - The MIME type of the file
     * @returns Decrypted file content as a Blob
     */
    async downloadVaultFile(
        workspaceUuid: WorkspaceUuid,
        fileUuid: string,
        fileMimetype: string
    ): Promise<Blob> {
        return this.vault.downloadVaultFile(workspaceUuid, fileUuid, fileMimetype);
    }

    /**
     * Lock a vault to prevent concurrent modifications
     * @param workspaceUuid - The UUID of the workspace
     * @param vaultId - The UUID of the vault to lock
     */
    async lockVault(
        workspaceUuid: WorkspaceUuid,
        vaultId: VaultUuid
    ): Promise<void> {
        return this.vault.lockVault(workspaceUuid, vaultId);
    }

    /**
     * Unlock a vault to allow modifications
     * @param workspaceUuid - The UUID of the workspace
     * @param vaultId - The UUID of the vault to unlock
     */
    async unlockVault(
        workspaceUuid: WorkspaceUuid,
        vaultId: VaultUuid
    ): Promise<void> {
        return this.vault.unlockVault(workspaceUuid, vaultId);
    }

    /**
     * Save vault answers (encrypts and saves modified answers)
     * @param workspaceUuid - The UUID of the workspace
     * @param vaultId - The UUID of the vault
     * @param answers - List of vault answers to save (only entries with new_content will be updated)
     */
    async saveVaultAnswers(
        workspaceUuid: WorkspaceUuid,
        vaultId: VaultUuid,
        answers: any
    ): Promise<void> {
        return this.vault.saveVaultAnswers(workspaceUuid, vaultId, answers);
    }

    /**
     * Get push categories for a workspace
     * @param workspaceUuid - The UUID of the workspace
     * @param templateType - Optional filter by template type
     * @returns List of push categories with their template UUIDs
     */
    async getPushCategories(
        workspaceUuid: WorkspaceUuid,
        templateType?: string
    ): Promise<PushCategory[]> {
        return this.vault.getPushCategories(workspaceUuid, templateType);
    }

    /**
     * Create a new vault with push forms.
     * Use pushCategoryUuid + relationUuids for the relation-based flow,
     * or pushTemplateUuids for a solo vault (relations optional).
     * @param workspaceUuid - The UUID of the workspace
     * @param name - Name of the vault
     * @param templateType - Type of template to use
     * @param options - Vault creation options
     * @returns The created vault
     */
    async createVault(
        workspaceUuid: WorkspaceUuid,
        name: string,
        templateType: string,
        options: CreateVaultOptions
    ): Promise<Vault> {
        return this.vault.createVault(workspaceUuid, name, templateType, options);
    }

    /**
     * Share a vault with a relation (processes missing shareable answer content)
     * @param workspaceUuid - The UUID of the workspace
     * @param vaultId - The UUID of the vault to share
     * @param relationUuid - The UUID of the relation to share with
     */
    async shareVault(
        workspaceUuid: WorkspaceUuid,
        vaultId: VaultUuid,
        relationUuid: string
    ): Promise<void> {
        return this.vault.shareVault(workspaceUuid, vaultId, relationUuid);
    }

    /**
     * List external form requests
     * @param workspaceUuid - The UUID of the workspace
     * @param options - Optional query parameters for filtering and pagination
     * @returns Paginated list of external form requests
     */
    async listExternalFormRequests(
        workspaceUuid: WorkspaceUuid,
        options?: ExternalFormRequestListOptions
    ): Promise<PaginatedExternalFormRequestList> {
        return this.externalFormRequest.listExternalFormRequests(workspaceUuid, options);
    }

    /**
     * Create a new external form request
     * @param workspaceUuid - The UUID of the workspace
     * @param pushTemplateUuid - The UUID of the push template
     * @param status - Optional status for the external form request
     * @param informationText - Optional text displayed to the user when filling the form
     * @returns The created external form request
     */
    async createExternalFormRequest(
        workspaceUuid: WorkspaceUuid,
        pushTemplateUuid: string,
        status?: ExternalFormRequestStatus,
        informationText?: string | null
    ): Promise<ExternalFormRequest> {
        return this.externalFormRequest.createExternalFormRequest(
            workspaceUuid,
            pushTemplateUuid,
            status,
            informationText
        );
    }

    /**
     * Retrieve a specific external form request
     * @param workspaceUuid - The UUID of the workspace
     * @param uuid - The UUID of the external form request
     * @returns The external form request
     */
    async getExternalFormRequest(
        workspaceUuid: WorkspaceUuid,
        uuid: ExternalFormRequestUuid
    ): Promise<ExternalFormRequest> {
        return this.externalFormRequest.getExternalFormRequest(workspaceUuid, uuid);
    }

    /**
     * Get external form request metadata (form structure for rendering)
     * This is a public endpoint that doesn't require authentication
     * @param workspaceUuid - The UUID of the workspace
     * @param uuid - The UUID of the external form request
     * @returns The external form request metadata
     */
    async getExternalFormRequestMetadata(
        workspaceUuid: WorkspaceUuid,
        uuid: ExternalFormRequestUuid
    ): Promise<ExternalFormRequestMetadata> {
        return this.externalFormRequest.getExternalFormRequestMetadata(workspaceUuid, uuid);
    }

    /**
     * Upload a file for an external form request
     * This is a public endpoint that doesn't require authentication
     * @param workspaceUuid - The UUID of the workspace
     * @param uuid - The UUID of the external form request
     * @param file - The file to upload (as FormData or File)
     * @returns The uploaded file information
     */
    async uploadExternalFormRequestFile(
        workspaceUuid: WorkspaceUuid,
        uuid: ExternalFormRequestUuid,
        file: File | FormData
    ): Promise<ExternalFormFileUploadResponse> {
        return this.externalFormRequest.uploadExternalFormRequestFile(workspaceUuid, uuid, file);
    }

    /**
     * Submit external form request answers
     * This is a public endpoint that doesn't require authentication
     * @param workspaceUuid - The UUID of the workspace
     * @param uuid - The UUID of the external form request
     * @param answers - Array of answers to submit
     */
    async submitExternalFormRequest(
        workspaceUuid: WorkspaceUuid,
        uuid: ExternalFormRequestUuid,
        answers: ExternalFormAnswerRequest[]
    ): Promise<void> {
        return this.externalFormRequest.submitExternalFormRequest(workspaceUuid, uuid, answers);
    }
}