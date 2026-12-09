/**
 * Base class for errors raised by the Wecan Comply SDK.
 */
export class WecanComplyError extends Error {
    constructor(message: string) {
        super(message);
        this.name = new.target.name;
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

/**
 * Raised when a workspace UUID is not a valid UUID (32 hex chars, dashes optional).
 */
export class InvalidWorkspaceUuidError extends WecanComplyError {}

/**
 * Raised when the workspace URL configuration is unsafe (non-HTTPS template,
 * placeholder outside of the host, or a built URL whose host does not match
 * the configured domain).
 */
export class InvalidWorkspaceUrlError extends WecanComplyError {}

/**
 * Raised when encrypted content cannot be decrypted or fails integrity checks
 * (bad key, corrupted message, invalid padding...).
 */
export class DecryptionError extends WecanComplyError {
    public readonly cause?: unknown;

    constructor(message: string, cause?: unknown) {
        super(message);
        this.cause = cause;
    }
}
