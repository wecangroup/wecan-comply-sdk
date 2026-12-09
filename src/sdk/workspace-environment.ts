import { InvalidWorkspaceUrlError, InvalidWorkspaceUuidError } from '../errors/index.js';

export type ComplyEnvironment = 'dev' | 'int' | 'prod';

export const WORKSPACE_URL_TEMPLATES: Record<ComplyEnvironment, string> = {
    dev: 'https://{workspaceUuid}.workspaces.dev.wecancomply.arcanite.ch',
    int: 'https://{workspaceUuid}.workspaces.int.wecancomply.arcanite.ch',
    prod: 'https://{workspaceUuid}.workspaces.wecancomply.arcanite.ch',
};

export const WORKSPACE_UUID_PLACEHOLDER = '{workspaceUuid}';

const NORMALIZED_UUID_RE = /^[0-9a-f]{32}$/i;
/** Valid UUID used to analyse templates (never sent anywhere). */
const SENTINEL_UUID = '0123456789abcdef0123456789abcdef';

export interface WorkspaceUrlOptions {
    workspaceUrlTemplate?: string;
    environment?: ComplyEnvironment;
}

/**
 * Validate a workspace UUID and return it without dashes.
 * Accepts 32 hexadecimal characters, with or without dashes.
 * @throws InvalidWorkspaceUuidError
 */
export function normalizeWorkspaceUuid(workspaceUuid: unknown): string {
    if (typeof workspaceUuid !== 'string') {
        throw new InvalidWorkspaceUuidError('Invalid workspace UUID: expected a string');
    }
    const normalized = workspaceUuid.replace(/-/g, '');
    if (!NORMALIZED_UUID_RE.test(normalized)) {
        throw new InvalidWorkspaceUuidError('Invalid workspace UUID: expected 32 hexadecimal characters (dashes optional)');
    }
    return normalized.toLowerCase();
}

/** Returns true if the value is a valid workspace UUID (dashes optional). */
export function isValidWorkspaceUuid(workspaceUuid: unknown): boolean {
    try {
        normalizeWorkspaceUuid(workspaceUuid);
        return true;
    } catch {
        return false;
    }
}

function isLocalhost(hostname: string): boolean {
    return hostname === 'localhost' || hostname.endsWith('.localhost');
}

/**
 * Validate a workspace URL template:
 * - exactly one `{workspaceUuid}` placeholder
 * - `https://` scheme (plain `http://` only allowed for localhost)
 * - no credentials, query or fragment
 * @throws InvalidWorkspaceUrlError
 */
export function assertSafeWorkspaceUrlTemplate(template: string): void {
    if (typeof template !== 'string' || template.split(WORKSPACE_UUID_PLACEHOLDER).length !== 2) {
        throw new InvalidWorkspaceUrlError(
            `Invalid "workspaceUrlTemplate": it must contain exactly one ${WORKSPACE_UUID_PLACEHOLDER} placeholder.`
        );
    }
    let parsed: URL;
    try {
        parsed = new URL(template.replace(WORKSPACE_UUID_PLACEHOLDER, SENTINEL_UUID));
    } catch {
        throw new InvalidWorkspaceUrlError('Invalid "workspaceUrlTemplate": not a valid URL.');
    }
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost(parsed.hostname))) {
        throw new InvalidWorkspaceUrlError(
            'Invalid "workspaceUrlTemplate": it must use https:// (http:// is only allowed for localhost).'
        );
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new InvalidWorkspaceUrlError(
            'Invalid "workspaceUrlTemplate": credentials, query strings and fragments are not allowed.'
        );
    }
}

/**
 * Build the base URL of a workspace from a (validated) template and assert that the
 * resulting host is exactly the one expected from the template, so that the API key
 * can never be sent to another host.
 * @throws InvalidWorkspaceUuidError | InvalidWorkspaceUrlError
 */
export function buildWorkspaceBaseUrl(template: string, workspaceUuid: unknown): string {
    const normalizedUuid = normalizeWorkspaceUuid(workspaceUuid);
    const reference = new URL(template.replace(WORKSPACE_UUID_PLACEHOLDER, SENTINEL_UUID));
    const expectedHost = reference.hostname.split(SENTINEL_UUID).join(normalizedUuid);
    // Base domain = template host without the workspace label (or the whole host if the
    // placeholder is in the path).
    const baseDomain = reference.hostname.startsWith(`${SENTINEL_UUID}.`)
        ? reference.hostname.slice(SENTINEL_UUID.length + 1)
        : reference.hostname;

    const baseUrl = template.replace(WORKSPACE_UUID_PLACEHOLDER, normalizedUuid);
    let built: URL;
    try {
        built = new URL(baseUrl);
    } catch {
        throw new InvalidWorkspaceUrlError('Invalid workspace URL.');
    }
    const hostOk =
        built.hostname === expectedHost &&
        (built.hostname === baseDomain || built.hostname.endsWith(`.${baseDomain}`)) &&
        built.protocol === reference.protocol &&
        built.port === reference.port &&
        !built.username &&
        !built.password;
    if (!hostOk) {
        throw new InvalidWorkspaceUrlError('Workspace URL does not match the configured workspace domain.');
    }
    return baseUrl;
}

export function resolveWorkspaceUrlTemplate(options: WorkspaceUrlOptions): string {
    const hasTemplate = Boolean(options.workspaceUrlTemplate);
    const hasEnvironment = Boolean(options.environment);

    if (hasTemplate && hasEnvironment) {
        throw new Error(
            'Cannot set both "workspaceUrlTemplate" and "environment". Use "environment" ("dev", "int", or "prod") or provide "workspaceUrlTemplate" alone.'
        );
    }
    if (hasTemplate) {
        assertSafeWorkspaceUrlTemplate(options.workspaceUrlTemplate!);
        return options.workspaceUrlTemplate!;
    }
    if (!options.environment) {
        throw new Error(
            'Missing workspace URL configuration: set "environment" to "dev", "int", or "prod", or provide "workspaceUrlTemplate".'
        );
    }
    const template = WORKSPACE_URL_TEMPLATES[options.environment];
    if (!template) {
        throw new Error(
            `Invalid "environment" value "${options.environment}". Expected one of: dev, int, prod.`
        );
    }
    return template;
}
