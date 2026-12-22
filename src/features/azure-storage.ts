import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import * as core from '@battlestack/core'
import {
    copyTemplateDirRecorded,
    exists,
    isFeatureEnabled,
    templatesDir,
    updateFromTemplateDir,
    STAGE,
    type EnvVar,
    type Feature,
    type InstalledFeatureRecord,
    type RunContext,
    type UpdateReport,
} from '@battlestack/core'

export const FEATURE_ID = 'nuxt4:azure-storage'

const COMPOSE_OVERRIDE = 'docker-compose.override.yml'

/** Azurite's documented, public development account. Not a secret. */
export const AZURITE_ACCOUNT = 'devstoreaccount1'
export const AZURITE_KEY = 'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw=='

function templateSrc(): string {
    return templatesDir(import.meta.url, '..', '..', 'templates', 'azure-storage')
}

/** Host port for Azurite's blob endpoint, stable per project. Core's `PortKind` is a closed set, so this mirrors its hashing in a range core does not use. */
export function azuriteBlobPort(projectName: string): number {
    const digest = createHash('sha256').update(`${projectName}:azurite-blob`).digest()
    return 20000 + (digest.readUInt16BE(0) % 900)
}

/** Azure container names: 3-63 chars, lowercase letters, digits and single hyphens, alphanumeric at both ends. */
export function toContainerName(projectName: string): string {
    const name = projectName
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 63)
        .replace(/-+$/g, '')
    return name.length >= 3 ? name : `${name || 'app'}-files`.slice(0, 63)
}

export function azuriteConnectionString(port: number): string {
    return `DefaultEndpointsProtocol=http;AccountName=${AZURITE_ACCOUNT};AccountKey=${AZURITE_KEY};BlobEndpoint=http://localhost:${port}/${AZURITE_ACCOUNT};`
}

function assertNoS3Storage(ctx: RunContext): void {
    if (isFeatureEnabled(ctx, 'nuxt4:storage')) {
        throw new Error(
            'nuxt4:azure-storage cannot be installed next to nuxt4:storage: both own /api/files, the files table '
            + 'and the avatar routes. Use it in a project scaffolded with `--disable nuxt4:storage`; the plugin README '
            + 'covers switching an existing project.',
        )
    }
}

/** A compose override the user already had is theirs: never overwrite it. */
async function excludeForeignOverride(ctx: RunContext, prev: InstalledFeatureRecord | null) {
    const ours = prev?.files?.[COMPOSE_OVERRIDE] !== undefined
    const foreign = !ours && (await exists(path.join(ctx.projectDir, COMPOSE_OVERRIDE)))
    if (foreign) {
        console.warn(
            `[azure-storage] ${COMPOSE_OVERRIDE} already exists and was left alone; `
            + 'add the azurite service from the plugin README to it by hand.',
        )
    }
    return { exclude: (rel: string) => foreign && rel === COMPOSE_OVERRIDE }
}

/**
 * Same column the S3 feature adds, so the avatar routes work unchanged. The unpatched file is
 * stored as a merge base (core 1.6+), so a later `pull` can merge users.ts instead of staging it.
 */
async function patchUsersSchema(projectDir: string): Promise<void> {
    const schemaPath = path.join(projectDir, 'server/database/schema/users.ts')
    let content: string
    try {
        content = await readFile(schemaPath, 'utf8')
    } catch {
        return
    }
    if (content.includes('avatarKey')) return
    await (core as Partial<typeof core>).storeBase?.(projectDir, Buffer.from(content, 'utf8'))
    const patched = content.replace(
        /locale: text\('locale'\)\.notNull\(\)\.default\('nl'\),/,
        'locale: text(\'locale\').notNull().default(\'nl\'),\n    avatarKey: text(\'avatar_key\'),',
    )
    if (patched !== content) await writeFile(schemaPath, patched, 'utf8')
}

export const azureStorageFeature: Feature = {
    id: FEATURE_ID,
    version: '0.1.0',
    label: 'Object storage (Azure Blob Storage)',
    description: 'File uploads and SAS downloads on Azure Blob Storage; Azurite locally, managed identity in Azure.',
    frameworks: ['nuxt4'],
    stage: STAGE.STORAGE,
    requires: ['nuxt4:auth', 'nuxt4:database'],
    // Same routes, `files` table and `users.avatarKey` as nuxt4:storage (core 1.7+; older cores ignore it).
    ...({ provides: ['nuxt4:storage'] } as Partial<Feature>),

    collectDeps() {
        return { prod: ['@azure/storage-blob', '@azure/identity'] }
    },

    collectEnv(ctx): EnvVar[] {
        const port = azuriteBlobPort(ctx.projectName)
        return [
            {
                key: 'NUXT_AZURE_STORAGE_CONNECTION_STRING',
                value: azuriteConnectionString(port),
                example: '',
                group: 'Azure Storage',
                secret: true,
                description:
                    'Dev: local Azurite (well-known public dev key). In Azure leave EMPTY and use the account URL + managed identity below; '
                    + 'a real connection string here takes precedence and uses the account key.',
            },
            {
                key: 'NUXT_AZURE_STORAGE_ACCOUNT_URL',
                value: '',
                example: 'https://mystorageaccount.blob.core.windows.net',
                group: 'Azure Storage',
                description: 'Blob endpoint of the storage account. Used when no connection string is set.',
            },
            {
                key: 'NUXT_AZURE_STORAGE_CLIENT_ID',
                value: '',
                example: '00000000-0000-0000-0000-000000000000',
                group: 'Azure Storage',
                description:
                    'Client id of the user-assigned managed identity. Empty: DefaultAzureCredential (e.g. `az login` locally).',
            },
            {
                key: 'NUXT_AZURE_STORAGE_CONTAINER',
                value: toContainerName(ctx.projectName),
                example: 'my-app',
                group: 'Azure Storage',
                description: 'Blob container. Created on boot if missing and the identity is allowed to.',
            },
            {
                key: 'NUXT_AZURE_STORAGE_PUBLIC_BASE_URL',
                value: '',
                example: 'https://cdn.example.com',
                group: 'Azure Storage',
                description:
                    'Optional. URL that serves the container root (CDN / Front Door route), used for `?mode=public` links. Only meaningful for publicly readable blobs.',
            },
            {
                key: 'AZURITE_BLOB_PORT',
                value: String(port),
                example: '10000',
                group: 'Azure Storage',
                description: 'Dev-only: host port of the Azurite blob endpoint in docker-compose.override.yml.',
            },
        ]
    },

    collectDocs() {
        return [
            {
                heading: 'Storage (Azure Blob Storage)',
                body: [
                    'Azure Blob Storage, added by `@sevenlabnl/battlestack-plugin-azure-storage`. Same HTTP contract as battlestack\'s `nuxt4:storage`, different backend. Uploads are proxied through the Nuxt server; downloads are time-limited read-only SAS URLs.',
                    '',
                    'Dev backend: **Azurite** in `docker-compose.override.yml` (merged automatically by `docker compose`, so `battlestack up` starts it). Blob endpoint on `http://localhost:$AZURITE_BLOB_PORT`.',
                    '',
                    'Credentials, in order: `NUXT_AZURE_STORAGE_CONNECTION_STRING` (Azurite locally; an account key if you must) or else `NUXT_AZURE_STORAGE_ACCOUNT_URL` with the managed identity in `NUXT_AZURE_STORAGE_CLIENT_ID`. With a managed identity, download URLs are **user delegation SAS**: no account key exists anywhere in the app.',
                    '',
                    '- `POST /api/files/upload-url` accepts `multipart/form-data` with a `file` field, uploads the blob, returns `{ key, size, mime }`',
                    '- `POST /api/files` records a `files` row once the blob exists (refuses an absent blob)',
                    '- `GET /api/files` lists rows the caller owns (admins see all)',
                    '- `GET /api/files/:id/download-url` returns a 5-minute read-only SAS URL; `?mode=public` a stable unsigned URL (only works for public blobs)',
                    '- `DELETE /api/files/:id` deletes blob then row (owner or admin)',
                    '- `useBlobUpload()` composable + `<FileUpload />` component handle the browser side',
                    '- `server/utils/azure-storage.ts` is the only file that talks to the SDK',
                    '',
                    'The `files.bucket` column holds the container name; it keeps the S3 feature\'s schema so the two are interchangeable.',
                    '',
                    'Object keys come only from `newObjectKey()`; every SDK call checks the key shape, and `POST /api/files` only registers a blob the caller uploaded (blob metadata `uploadedby`).',
                    '',
                    'MIME allowlist lives in `upload-url.post.ts`. Uploads are buffered in memory; bodies over 100 MB are refused from `Content-Length` before reading. A reverse proxy must allow bodies that large, and memory scales with concurrent uploads.',
                    '',
                    'Azure setup (storage account, container, managed identity, the two role assignments, app settings): https://github.com/SevenLabnl/battlestack-plugin-azure-storage#setting-up-azure',
                ].join('\n'),
                targets: ['agents'] as const satisfies Array<'readme' | 'agents'>,
            },
        ]
    },

    async execute(ctx: RunContext) {
        assertNoS3Storage(ctx)
        await copyTemplateDirRecorded(ctx, FEATURE_ID, templateSrc(), await excludeForeignOverride(ctx, null))
        await patchUsersSchema(ctx.projectDir)
    },

    async update(ctx: RunContext, prev: InstalledFeatureRecord | null): Promise<UpdateReport> {
        assertNoS3Storage(ctx)
        const report = await updateFromTemplateDir(ctx, FEATURE_ID, templateSrc(), prev, await excludeForeignOverride(ctx, prev))
        await patchUsersSchema(ctx.projectDir)
        return report
    },
}
