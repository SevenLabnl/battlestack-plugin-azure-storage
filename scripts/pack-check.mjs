// Packs the tarball, installs nothing from the workspace, and runs the feature from the
// unpacked package: proves `files`, the template path and the default export as shipped.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, existsSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.cwd()
const tmp = mkdtempSync(path.join(os.tmpdir(), 'azure-storage-pack-'))
const fail = (msg) => {
    throw new Error(`pack check: ${msg}`)
}

try {
    const [packed] = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', tmp], { encoding: 'utf8' }))
    const files = packed.files.map((f) => f.path)

    const required = [
        'package.json',
        'README.md',
        'LICENSE',
        'CHANGELOG.md',
        'dist/index.js',
        'dist/index.d.ts',
        'dist/features/azure-storage.js',
        'templates/azure-storage/server/utils/azure-storage.ts',
        'templates/azure-storage/docker-compose.override.yml',
        'templates/azure-storage/modules/azure-storage/index.ts',
    ]
    for (const file of required) if (!files.includes(file)) fail(`${file} is missing from the tarball`)
    const stray = files.filter((f) => /^(src|test|scripts|\.github)\//.test(f))
    if (stray.length) fail(`unexpected files in the tarball: ${stray.join(', ')}`)

    const unpacked = path.join(tmp, 'unpacked')
    mkdirSync(unpacked)
    execFileSync('tar', ['-xzf', path.join(tmp, packed.filename), '-C', unpacked])
    const pkgDir = path.join(unpacked, 'package')
    // The peer dependency, resolved the way a plugin store would: next to the package.
    mkdirSync(path.join(pkgDir, 'node_modules', '@battlestack'), { recursive: true })
    symlinkSync(path.join(root, 'node_modules', '@battlestack', 'core'), path.join(pkgDir, 'node_modules', '@battlestack', 'core'))

    const plugin = (await import(pathToFileURL(path.join(pkgDir, 'dist', 'index.js')).href)).default
    if (plugin?.apiVersion !== 1) fail('default export is not a battlestack plugin with apiVersion 1')
    const { azureStorageFeature } = await import(pathToFileURL(path.join(pkgDir, 'dist', 'features', 'azure-storage.js')).href)

    const projectDir = path.join(tmp, 'project')
    mkdirSync(path.join(projectDir, 'server/database/schema'), { recursive: true })
    writeFileSync(path.join(projectDir, 'server/database/schema/users.ts'), "    locale: text('locale').notNull().default('nl'),\n")
    // Registries built through core's real loader path, as the CLI does.
    const core = await import(pathToFileURL(path.join(pkgDir, 'node_modules', '@battlestack', 'core', 'dist', 'index.js')).href)
    const registries = new core.BattlestackRegistries()
    const loaded = [core.applyPlugin(plugin, 'store', registries)]
    core.finalizeRegistries(registries, loaded.flatMap((l) => l.extensions))
    const ctx = {
        projectName: 'pack-check',
        projectDir,
        framework: { id: 'nuxt4', label: 'Nuxt', supportedFeatures: [] },
        template: { id: 'nuxt4-fullstack', label: 'x', framework: 'nuxt4', requiredFeatures: [], optionalFeatures: [] },
        enabledFeatures: new Set([registries.features.get('nuxt4:azure-storage').fqid]),
        state: {},
        debug: false,
        dryRun: false,
        registries,
    }
    await azureStorageFeature.execute(ctx)
    for (const file of ['server/utils/azure-storage.ts', 'docker-compose.override.yml', 'app/composables/useBlobUpload.ts']) {
        if (!existsSync(path.join(projectDir, file))) fail(`execute() from the packed package did not emit ${file}`)
    }
    console.log(`pack check: ${packed.filename}, ${files.length} files, feature emits from the packed templates`)
} finally {
    rmSync(tmp, { recursive: true, force: true })
}
