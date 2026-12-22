import {
    BlobSASPermissions,
    BlobServiceClient,
    SASProtocol,
    StorageSharedKeyCredential,
    generateBlobSASQueryParameters,
    type BlobClient,
    type ContainerClient,
    type UserDelegationKey,
} from '@azure/storage-blob'
import { DefaultAzureCredential, ManagedIdentityCredential } from '@azure/identity'
import { randomBytes } from 'node:crypto'
import { createError, getRequestHeader, type H3Event } from 'h3'

let service: BlobServiceClient | null = null
let delegationKey: { key: UserDelegationKey, expiresOn: Date } | null = null

// Only keys `newObjectKey` can produce. The SDK resolves `../` in a blob name into another
// container, so a key from a client must never reach it unchecked.
const OBJECT_KEY = /^[a-z0-9-]{1,32}\/\d{4}-\d{2}-\d{2}\/[0-9a-f]{32}(\.[a-z0-9]{1,8})?$/

/** `sharedKey`: a connection string with an account key (Azurite, or the key fallback). `identity`: Microsoft Entra ID. */
export function authMode(): 'sharedKey' | 'identity' {
    return getServiceClient().credential instanceof StorageSharedKeyCredential ? 'sharedKey' : 'identity'
}

export function getServiceClient(): BlobServiceClient {
    if (service) return service
    const cfg = useRuntimeConfig()
    const connectionString = String(cfg.azureStorageConnectionString ?? '')
    if (connectionString) {
        // A SAS-only connection string cannot sign download URLs.
        if (!/(^|;)\s*AccountKey=/i.test(connectionString)) {
            throw createError({ statusCode: 500, statusMessage: 'Storage connection string must contain an AccountKey' })
        }
        service = BlobServiceClient.fromConnectionString(connectionString)
        return service
    }
    const accountUrl = String(cfg.azureStorageAccountUrl ?? '')
    if (!accountUrl) {
        throw createError({ statusCode: 500, statusMessage: 'Object storage not configured' })
    }
    const clientId = String(cfg.azureStorageClientId ?? '')
    const credential = clientId ? new ManagedIdentityCredential({ clientId }) : new DefaultAzureCredential()
    service = new BlobServiceClient(accountUrl, credential)
    return service
}

export function containerName(): string {
    const name = String(useRuntimeConfig().azureStorageContainer ?? '')
    if (!name) {
        throw createError({ statusCode: 500, statusMessage: 'Storage container not configured' })
    }
    return name
}

export function getContainerClient(): ContainerClient {
    return getServiceClient().getContainerClient(containerName())
}

export function isObjectKey(key: string): boolean {
    return OBJECT_KEY.test(key)
}

function blobClient(key: string): BlobClient {
    if (!isObjectKey(key)) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid object key' })
    }
    return getContainerClient().getBlobClient(key)
}

/** A random opaque object key under `prefix`; the extension is kept only if short and alphanumeric. */
export function newObjectKey(prefix = 'uploads', ext?: string): string {
    const id = randomBytes(16).toString('hex')
    const safeExt = ext && /^[a-zA-Z0-9]{1,8}$/.test(ext) ? `.${ext.toLowerCase()}` : ''
    return `${prefix}/${new Date().toISOString().slice(0, 10)}/${id}${safeExt}`
}

/** `uploadedBy` is kept as blob metadata, so only the uploader can register the blob later. */
export async function uploadObject(key: string, data: Buffer, contentType: string, uploadedBy: string): Promise<void> {
    await blobClient(key).getBlockBlobClient().uploadData(data, {
        blobHTTPHeaders: { blobContentType: contentType },
        metadata: { uploadedby: uploadedBy },
    })
}

async function userDelegationKey(validForMs: number): Promise<UserDelegationKey> {
    // A SAS stops working when the key that signed it expires, so a cached key is reused
    // only while it outlives the new SAS by a margin.
    const now = Date.now()
    const margin = 5 * 60 * 1000
    if (delegationKey && delegationKey.expiresOn.getTime() - now > validForMs + margin) return delegationKey.key
    const startsOn = new Date(now - margin)
    const expiresOn = new Date(now + Math.max(2 * 60 * 60 * 1000, validForMs + 2 * margin))
    const key = await getServiceClient().getUserDelegationKey(startsOn, expiresOn)
    delegationKey = { key, expiresOn }
    return key
}

/**
 * Time-limited read-only SAS URL for a private blob; a user delegation SAS when signed in with an
 * identity. `attachment` makes the browser download the blob instead of rendering it.
 */
export async function createDownloadUrl(key: string, expiresIn = 60 * 5, opts: { attachment?: boolean } = {}): Promise<string> {
    const blob = blobClient(key)
    const startsOn = new Date(Date.now() - 5 * 60 * 1000)
    const expiresOn = new Date(Date.now() + expiresIn * 1000)
    const permissions = BlobSASPermissions.parse('r')
    const contentDisposition = opts.attachment ? 'attachment' : undefined

    if (authMode() === 'sharedKey') {
        return blob.generateSasUrl({ permissions, startsOn, expiresOn, contentDisposition })
    }
    const sas = generateBlobSASQueryParameters(
        {
            containerName: containerName(),
            blobName: key,
            permissions,
            startsOn,
            expiresOn,
            contentDisposition,
            protocol: SASProtocol.Https,
        },
        await userDelegationKey(expiresIn * 1000),
        getServiceClient().accountName,
    ).toString()
    return `${blob.url}?${sas}`
}

/**
 * Unsigned URL that only resolves for a publicly readable blob. `NUXT_AZURE_STORAGE_PUBLIC_BASE_URL`
 * is the URL that serves the container's root, e.g. a CDN route.
 */
export function createPublicUrl(key: string, container: string = containerName()): string {
    if (!isObjectKey(key)) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid object key' })
    }
    const base = String(useRuntimeConfig().azureStoragePublicBaseUrl ?? '').replace(/\/+$/, '')
    if (base) return `${base}/${key}`
    return getServiceClient().getContainerClient(container).getBlobClient(key).url
}

export async function deleteObject(key: string): Promise<void> {
    await blobClient(key).deleteIfExists()
}

/** Blob properties, or `null` when the blob does not exist. */
export async function headObject(key: string): Promise<{ size: number, contentType: string | null, etag: string | null, uploadedBy: string | null } | null> {
    try {
        const props = await blobClient(key).getProperties()
        return {
            size: props.contentLength ?? 0,
            contentType: props.contentType ?? null,
            etag: props.etag?.replace(/"/g, '') ?? null,
            uploadedBy: props.metadata?.uploadedby ?? null,
        }
    } catch (err) {
        if ((err as { statusCode?: number }).statusCode === 404) return null
        throw err
    }
}

/**
 * Refuses a body over `maxBytes` before it is read into memory. Browsers always send
 * `Content-Length` with a `FormData` upload, so a request without one is refused too.
 */
export function assertUploadSize(event: H3Event, maxBytes: number): void {
    const length = Number(getRequestHeader(event, 'content-length'))
    if (!Number.isFinite(length) || length <= 0) {
        throw createError({ statusCode: 411, statusMessage: 'Content-Length required' })
    }
    // Room for the multipart boundaries and part headers around the file.
    if (length > maxBytes + 64 * 1024) {
        throw createError({ statusCode: 413, statusMessage: `File too large (max ${Math.round(maxBytes / 1024 / 1024)} MB)` })
    }
}
