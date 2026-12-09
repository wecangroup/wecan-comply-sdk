import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKey } from 'openpgp';
import { WecanComply } from './WecanComply.js';
import type { HttpClientLike, HttpRequest, HttpResponse } from '../http/HttpClient.js';
import {
    buildWorkspaceBaseUrl,
    normalizeWorkspaceUuid,
    resolveWorkspaceUrlTemplate,
} from './workspace-environment.js';
import { DecryptionError, InvalidWorkspaceUrlError, InvalidWorkspaceUuidError } from '../errors/index.js';
import {
    encryptForKeys,
    decryptForMyWorkspace,
    padData,
    unpadData,
    setOpenPgpConfigOverrides,
} from '../services/encryption.js';
import { KeyStore, setWorkspaceKeys, clearAllWorkspaceKeys } from '../services/key-store.js';
import { decryptAnswerContents } from './features/vault.js';
import { createShareablePayload } from './features/vault-sharing.js';
import type { WorkspaceClient } from './features/BaseFeature.js';

const WS = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const WS_COMPACT = 'a1b2c3d4e5f67890abcdef1234567890';

function createMockHttp(data: unknown = {}): HttpClientLike & { requests: HttpRequest[] } {
    const client: HttpClientLike & { requests: HttpRequest[] } = {
        requests: [],
        async request<T>(req: HttpRequest): Promise<HttpResponse<T>> {
            client.requests.push(req);
            return { status: 200, headers: {}, data: data as T, raw: undefined as unknown as Response };
        },
    };
    return client;
}

async function eccKeyPair() {
    const { privateKey, publicKey } = await generateKey({
        type: 'ecc',
        curve: 'curve25519',
        userIDs: [{ name: 'test' }],
        format: 'armored',
    });
    return { privateKey, publicKey };
}

function captureConsole() {
    const lines: string[] = [];
    const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
    const rec = (...args: unknown[]) => { lines.push(args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
    console.log = rec; console.error = rec; console.warn = rec; console.info = rec; console.debug = rec;
    return {
        lines,
        restore() { Object.assign(console, orig); },
    };
}

describe('workspace UUID validation', () => {
    const malicious = [
        'evil.tld/x#',
        'evil.tld/x?',
        'attacker.example@',
        '../../etc',
        'abc',
        '',
        'a1b2c3d4e5f67890abcdef123456789g',
        `${WS_COMPACT}.evil.tld`,
        `${WS_COMPACT}#`,
    ];

    it('normalizes valid UUIDs with or without dashes', () => {
        assert.equal(normalizeWorkspaceUuid(WS), WS_COMPACT);
        assert.equal(normalizeWorkspaceUuid(WS_COMPACT.toUpperCase()), WS_COMPACT);
    });

    for (const value of malicious) {
        it(`rejects ${JSON.stringify(value)} without sending any request`, async () => {
            const http = createMockHttp();
            const sdk = await WecanComply.create({ accessToken: 'secret-token', environment: 'prod', http });
            assert.throws(() => sdk.getWorkspaceClient(value), InvalidWorkspaceUuidError);
            await assert.rejects(() => sdk.getAllVaults(value), InvalidWorkspaceUuidError);
            await assert.rejects(() => sdk.getWorkspaceDetails(value), InvalidWorkspaceUuidError);
            await assert.rejects(() => sdk.listExternalFormRequests(value), InvalidWorkspaceUuidError);
            await assert.rejects(() => sdk.getVaultAnswers(value, 'x'), InvalidWorkspaceUuidError);
            await assert.rejects(() => sdk.submitExternalFormRequest(value, 'x', []), InvalidWorkspaceUuidError);
            assert.equal(http.requests.length, 0);
        });
    }

    it('rejects non-string values', () => {
        assert.throws(() => normalizeWorkspaceUuid(undefined), InvalidWorkspaceUuidError);
        assert.throws(() => normalizeWorkspaceUuid({}), InvalidWorkspaceUuidError);
    });

    it('rejects invalid workspace UUIDs in workspaceKeys at create()', async () => {
        const http = createMockHttp();
        await assert.rejects(
            () => WecanComply.create({
                accessToken: 't', environment: 'int', http,
                workspaceKeys: [{ workspaceUuid: 'evil.tld/x#', privateKey: 'x' }],
            }),
            InvalidWorkspaceUuidError,
        );
        assert.equal(http.requests.length, 0);
    });

    it('always targets the configured domain', async () => {
        const http = createMockHttp();
        const sdk = await WecanComply.create({ accessToken: 't', environment: 'prod', http });
        await sdk.getWorkspaceClient(WS).get('/api/workspace/');
        const url = new URL(http.requests[0].url);
        assert.equal(url.hostname, `${WS_COMPACT}.workspaces.wecancomply.arcanite.ch`);
    });
});

describe('workspace URL template validation', () => {
    it('rejects plain http templates', () => {
        assert.throws(
            () => resolveWorkspaceUrlTemplate({ workspaceUrlTemplate: 'http://{workspaceUuid}.example.com' }),
            InvalidWorkspaceUrlError,
        );
    });

    it('allows http://localhost for local development', () => {
        const t = 'http://localhost:8000/{workspaceUuid}';
        assert.equal(resolveWorkspaceUrlTemplate({ workspaceUrlTemplate: t }), t);
        const t2 = 'http://{workspaceUuid}.localhost:8000';
        assert.equal(resolveWorkspaceUrlTemplate({ workspaceUrlTemplate: t2 }), t2);
    });

    it('rejects templates without exactly one placeholder, or with credentials/query/fragment', () => {
        for (const t of [
            'https://example.com',
            'https://{workspaceUuid}.{workspaceUuid}.example.com',
            'https://user:pw@{workspaceUuid}.example.com',
            'https://{workspaceUuid}.example.com/?a=1',
            'https://{workspaceUuid}.example.com/#x',
            'ftp://{workspaceUuid}.example.com',
        ]) {
            assert.throws(() => resolveWorkspaceUrlTemplate({ workspaceUrlTemplate: t }), InvalidWorkspaceUrlError, t);
        }
    });

    it('builds the expected host for path-based templates', () => {
        assert.equal(
            buildWorkspaceBaseUrl('https://api.example.com/ws/{workspaceUuid}', WS),
            `https://api.example.com/ws/${WS_COMPACT}`,
        );
    });

    it('rejects WecanComply.create() with an http template', async () => {
        await assert.rejects(
            () => WecanComply.create({ accessToken: 't', workspaceUrlTemplate: 'http://{workspaceUuid}.example.com', http: createMockHttp() }),
            InvalidWorkspaceUrlError,
        );
    });
});

describe('debug logging', () => {
    it('logs method, path and status only (no body, no query, no token)', async () => {
        const http = createMockHttp();
        const sdk = await WecanComply.create({ accessToken: 'secret-token', environment: 'int', http, debug: true });
        const cap = captureConsole();
        try {
            await sdk.getWorkspaceClient(WS).post('/api/forms/answers/contents/?q=private', { secret: 'plaintext-value' });
        } finally {
            cap.restore();
        }
        const out = cap.lines.join('\n');
        assert.match(out, /POST \/api\/forms\/answers\/contents\/ -> 2xx/);
        assert.doesNotMatch(out, /plaintext-value|secret-token|q=private/);
    });
});

describe('padding', () => {
    it('round-trips padded data', () => {
        assert.equal(unpadData(padData('hello')), 'hello');
        assert.deepEqual(unpadData(padData({ a: [1, 2] })), { a: [1, 2] });
    });

    it('rejects out-of-bounds or malformed padding', () => {
        assert.throws(() => unpadData(''), DecryptionError);
        assert.throws(() => unpadData('00'), DecryptionError); // pad size 0
        assert.throws(() => unpadData('2241220a'), DecryptionError); // pad size 10 > length 4
        assert.throws(() => unpadData('abc'), DecryptionError); // odd length
        assert.throws(() => unpadData('zz'), DecryptionError); // not hex
        assert.throws(() => unpadData('ff01'), DecryptionError); // invalid UTF-8/JSON
    });
});

describe('encryption and key isolation', () => {
    let keys: { privateKey: string; publicKey: string };
    let otherKeys: { privateKey: string; publicKey: string };

    before(async () => {
        keys = await eccKeyPair();
        otherKeys = await eccKeyPair();
    });
    after(() => clearAllWorkspaceKeys());

    it('encrypts and decrypts with the hardened config', async () => {
        const store = new KeyStore();
        store.setWorkspaceKeys(WS, { public: keys.publicKey, private: keys.privateKey });
        const enc = await encryptForKeys([keys.publicKey], { v: 'x' });
        assert.deepEqual(await decryptForMyWorkspace(WS_COMPACT, enc, 'text', store), { v: 'x' });
    });

    it('throws DecryptionError on wrong key, corrupted message or missing key', async () => {
        const store = new KeyStore();
        store.setWorkspaceKeys(WS, { public: otherKeys.publicKey, private: otherKeys.privateKey });
        const enc = await encryptForKeys([keys.publicKey], 'x');
        await assert.rejects(() => decryptForMyWorkspace(WS, enc, 'text', store), DecryptionError);
        await assert.rejects(() => decryptForMyWorkspace(WS, 'garbage', 'text', store), DecryptionError);
        await assert.rejects(() => decryptForMyWorkspace(WS, enc, 'text', new KeyStore()), DecryptionError);
    });

    it('rejects RSA keys below 3072 bits unless explicitly overridden', async () => {
        const rsa = await generateKey({ type: 'rsa', rsaBits: 2048, userIDs: [{ name: 't' }], format: 'armored' });
        await assert.rejects(() => encryptForKeys([rsa.publicKey], 'x'));
        setOpenPgpConfigOverrides({ minRSABits: 2048 });
        try {
            assert.ok(await encryptForKeys([rsa.publicKey], 'x'));
        } finally {
            setOpenPgpConfigOverrides();
        }
    });

    it('keeps keys isolated between SDK instances', async () => {
        const http = createMockHttp({ public_key: keys.publicKey });
        const a = await WecanComply.create({
            accessToken: 't', environment: 'int', http,
            workspaceKeys: [{ workspaceUuid: WS, privateKey: keys.privateKey }],
        });
        const b = await WecanComply.create({ accessToken: 't', environment: 'int', http: createMockHttp() });
        assert.ok(a.keyStore.getPrivateKey(WS));
        assert.ok(a.keyStore.getPrivateKey(WS_COMPACT));
        assert.equal(b.keyStore.getPrivateKey(WS), undefined);
    });

    it('still honours keys set through the deprecated global helpers', async () => {
        setWorkspaceKeys(WS, { public: otherKeys.publicKey });
        const sdk = await WecanComply.create({ accessToken: 't', environment: 'int', http: createMockHttp() });
        assert.equal(sdk.keyStore.getPublicKey(WS), otherKeys.publicKey);
        clearAllWorkspaceKeys();
    });

    it('decryptAnswerContents is strict by default and lenient only with the legacy flag', async () => {
        const store = new KeyStore();
        store.setWorkspaceKeys(WS, { public: keys.publicKey, private: keys.privateKey });
        const good = await encryptForKeys([keys.publicKey], padData('ok'));
        const raw = (content: string) => [{
            uuid: 'a', content: { uuid: 'c', entries: [{ uuid: 'e', content_format: 'inline', content_is_padded: true, content }] },
        }];
        const [ok] = await decryptAnswerContents(WS, raw(good), store);
        assert.equal(ok.content[0].entries[0].content, 'ok');

        const cap = captureConsole();
        try {
            await assert.rejects(() => decryptAnswerContents(WS, raw('corrupted'), store), DecryptionError);
            const [legacy] = await decryptAnswerContents(WS, raw('corrupted'), store, true);
            assert.equal(legacy.content[0].entries[0].content, '');
        } finally {
            cap.restore();
        }
        assert.equal(cap.lines.length, 0);
    });

    it('re-encrypts shared content without logging encrypted or decrypted values', async () => {
        const store = new KeyStore();
        store.setWorkspaceKeys(WS, { public: keys.publicKey, private: keys.privateKey });
        const encrypted = await encryptForKeys([keys.publicKey], 'very-secret-plaintext');
        const client: WorkspaceClient = {
            get: async <T>() => ({ results: [{ uuid: 'r1', workspace_details: { public_key: otherKeys.publicKey } }] }) as T,
            post: async () => { throw new Error('unexpected'); },
            put: async () => { throw new Error('unexpected'); },
            patch: async () => { throw new Error('unexpected'); },
            delete: async () => { throw new Error('unexpected'); },
        };
        const cap = captureConsole();
        let payload: any;
        try {
            payload = await createShareablePayload(
                client, WS,
                { content: [{ uuid: 'c', entries: [{ uuid: 'e', content_format: 'inline', content: encrypted }] }] },
                async () => { throw new Error('unexpected'); },
                async () => { throw new Error('unexpected'); },
                store,
            );
        } finally {
            cap.restore();
        }
        assert.equal(cap.lines.length, 0);
        assert.deepEqual(payload.relation_uuids, ['r1']);
        const otherStore = new KeyStore();
        otherStore.setWorkspaceKeys(WS, { public: otherKeys.publicKey, private: otherKeys.privateKey });
        assert.equal(await decryptForMyWorkspace(WS, payload.content[0].entries[0].content, 'text', otherStore), 'very-secret-plaintext');
    });
});
