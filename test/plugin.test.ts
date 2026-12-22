import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    applyPlugin,
    BattlestackRegistries,
    defineBattlestackPlugin,
    finalizeRegistries,
    STAGE,
    type Feature,
    type RunContext,
} from '@battlestack/core'
import plugin from '../src/index.js'
import {
    azureStorageFeature,
    azuriteBlobPort,
    azuriteConnectionString,
    toContainerName,
} from '../src/features/azure-storage.js'

const stub = (id: string): Feature => ({ id, label: id, version: '1.0.0', stage: STAGE.BASE_CONFIG, async execute() {} })

/** Registries built through the real apply/finalize path, so bare and fully-qualified ids differ as in production. */
function realRegistries(): BattlestackRegistries {
    const registries = new BattlestackRegistries()
    const fakePreset = defineBattlestackPlugin({
        name: '@battlestack/preset-nuxt4',
        apiVersion: 1,
        namespace: 'nuxt4',
        register(b) {
            for (const id of ['nuxt4:auth', 'nuxt4:database', 'nuxt4:storage']) b.addFeature(stub(id))
            b.addFramework({ id: 'nuxt4', label: 'Nuxt', supportedFeatures: ['nuxt4:auth', 'nuxt4:database', 'nuxt4:storage'] })
            for (const id of ['nuxt4-fullstack', 'nuxt4-ai', 'nuxt4-minimal']) {
                b.addTemplate({ id, label: id, framework: 'nuxt4', requiredFeatures: [], optionalFeatures: ['nuxt4:storage'] })
            }
        },
    })
    const loaded = [applyPlugin(fakePreset, 'bundled', registries), applyPlugin(plugin, 'store', registries)]
    finalizeRegistries(registries, loaded.flatMap((l) => l.extensions))
    return registries
}

let projectDir: string

beforeEach(async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'bs-azure-storage-'))
    projectDir = path.join(parent, 'My_Demo App')
    await mkdir(path.join(projectDir, 'server/database/schema'), { recursive: true })
    await writeFile(
        path.join(projectDir, 'server/database/schema/users.ts'),
        'export const users = pgTable(\'users\', {\n    locale: text(\'locale\').notNull().default(\'nl\'),\n})\n',
    )
})

afterEach(async () => {
    await rm(path.dirname(projectDir), { recursive: true, force: true })
})

function ctx(enabled: string[], registries = realRegistries()): RunContext {
    const fq = (id: string) => registries.features.get(id).fqid
    return {
        projectName: path.basename(projectDir),
        projectDir,
        framework: { id: 'nuxt4', label: 'Nuxt', supportedFeatures: [] },
        template: { id: 'nuxt4-fullstack', label: 'x', framework: 'nuxt4', requiredFeatures: [], optionalFeatures: [] },
        enabledFeatures: new Set(enabled.map(fq)),
        state: {},
        debug: false,
        dryRun: false,
        registries,
    }
}

describe('plugin registration', () => {
    it('offers the feature as optional on the templates that have auth and a database, not on minimal', () => {
        const registries = realRegistries()
        const fqid = registries.features.get('nuxt4:azure-storage').fqid
        expect(fqid).toBe('sevenlabnl:nuxt4:azure-storage')
        expect(registries.templates.get('nuxt4-fullstack').optionalFeatures).toContain(fqid)
        expect(registries.templates.get('nuxt4-ai').optionalFeatures).toContain(fqid)
        expect(registries.templates.get('nuxt4-minimal').optionalFeatures).not.toContain(fqid)
        expect(registries.templates.get('nuxt4-fullstack').defaultEnabledOptional ?? []).not.toContain(fqid)
    })
})

describe('azureStorageFeature', () => {
    it('emits the template tree and patches avatarKey into the users schema', async () => {
        await azureStorageFeature.execute(ctx(['nuxt4:azure-storage']))
        for (const rel of [
            'server/utils/azure-storage.ts',
            'server/plugins/azure-storage-init.ts',
            'server/api/files/upload-url.post.ts',
            'server/database/schema/files.ts',
            'modules/azure-storage/index.ts',
            'app/composables/useBlobUpload.ts',
            'docker-compose.override.yml',
            'docs/azure-storage.md',
        ]) {
            await expect(access(path.join(projectDir, rel))).resolves.toBeUndefined()
        }
        const users = await readFile(path.join(projectDir, 'server/database/schema/users.ts'), 'utf8')
        expect(users).toContain('avatarKey: text(\'avatar_key\')')
    })

    it('no emitted file still references the AWS SDK or the S3 util', async () => {
        await azureStorageFeature.execute(ctx(['nuxt4:azure-storage']))
        for (const rel of ['server/api/files/upload-url.post.ts', 'server/api/auth/avatar.post.ts', 'server/api/files/index.post.ts']) {
            const src = await readFile(path.join(projectDir, rel), 'utf8')
            expect(src).not.toMatch(/aws-sdk|utils\/storage'/)
        }
    })

    it('refuses to install next to nuxt4:storage, resolving the id through the registry', async () => {
        await expect(azureStorageFeature.execute(ctx(['nuxt4:azure-storage', 'nuxt4:storage']))).rejects.toThrow(/cannot be installed next to nuxt4:storage/)
    })

    it('leaves a docker-compose.override.yml the user already had untouched', async () => {
        const own = 'services: {}\n'
        await writeFile(path.join(projectDir, 'docker-compose.override.yml'), own)
        await azureStorageFeature.execute(ctx(['nuxt4:azure-storage']))
        expect(await readFile(path.join(projectDir, 'docker-compose.override.yml'), 'utf8')).toBe(own)
    })

    it('update() re-emits idempotently', async () => {
        const c = ctx(['nuxt4:azure-storage'])
        await azureStorageFeature.execute(c)
        const report = await azureStorageFeature.update!(c, null)
        expect(report.skipped).toEqual([])
        const users = await readFile(path.join(projectDir, 'server/database/schema/users.ts'), 'utf8')
        expect(users.match(/avatarKey/g)).toHaveLength(1)
    })

    it('collectEnv points dev at Azurite on the project port and derives a valid container name', () => {
        const c = ctx(['nuxt4:azure-storage'])
        const env = Object.fromEntries(azureStorageFeature.collectEnv!(c)!.map((e) => [e.key, e]))
        const port = azuriteBlobPort(c.projectName)
        expect(env.NUXT_AZURE_STORAGE_CONNECTION_STRING?.value).toBe(azuriteConnectionString(port))
        expect(env.NUXT_AZURE_STORAGE_CONNECTION_STRING?.example).toBe('')
        expect(env.AZURITE_BLOB_PORT?.value).toBe(String(port))
        expect(env.NUXT_AZURE_STORAGE_CONTAINER?.value).toBe('my-demo-app')
    })

    it('provides nuxt4:storage, so nuxt4:database keeps users.avatarKey', () => {
        expect((azureStorageFeature as { provides?: string[] }).provides).toEqual(['nuxt4:storage'])
    })

    it('collectDeps adds the Azure SDKs', () => {
        expect(azureStorageFeature.collectDeps!(ctx([]))?.prod).toEqual(['@azure/storage-blob', '@azure/identity'])
    })
})

describe('toContainerName', () => {
    it.each([
        ['acme-files', 'acme-files'],
        ['My_App', 'my-app'],
        ['--a--b--', 'a-b'],
        ['ab', 'ab-files'],
        ['x'.repeat(80), 'x'.repeat(63)],
    ])('%s -> %s', (input, expected) => {
        const name = toContainerName(input)
        expect(name).toBe(expected)
        expect(name).toMatch(/^[a-z0-9](?!.*--)[a-z0-9-]{1,61}[a-z0-9]$/)
    })

    it('azuriteBlobPort is stable and inside its range', () => {
        expect(azuriteBlobPort('acme-files')).toBe(azuriteBlobPort('acme-files'))
        expect(azuriteBlobPort('acme-files')).toBeGreaterThanOrEqual(20000)
        expect(azuriteBlobPort('acme-files')).toBeLessThan(20900)
    })
})
