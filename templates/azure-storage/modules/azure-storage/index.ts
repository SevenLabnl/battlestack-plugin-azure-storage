import { defineNuxtModule } from 'nuxt/kit'

// Nuxt only maps NUXT_* env vars onto runtimeConfig keys that exist at build time.
const RUNTIME_KEYS = [
    'azureStorageConnectionString',
    'azureStorageAccountUrl',
    'azureStorageClientId',
    'azureStorageContainer',
    'azureStoragePublicBaseUrl',
] as const

type CspDirectives = Record<string, string[] | string | boolean | undefined>

export default defineNuxtModule({
    meta: { name: 'azure-storage' },
    setup(_options, nuxt) {
        for (const key of RUNTIME_KEYS) {
            nuxt.options.runtimeConfig[key] ??= ''
        }

        // Dev only: SAS URLs point at Azurite over plain http on localhost, which `https:` does not cover.
        if (!nuxt.options.dev) return
        const csp = (nuxt.options as { security?: { headers?: { contentSecurityPolicy?: CspDirectives } } })
            .security?.headers?.contentSecurityPolicy
        if (!csp || typeof csp !== 'object') return
        for (const directive of ['img-src', 'media-src']) {
            const sources = csp[directive]
            if (Array.isArray(sources) && !sources.includes('http://localhost:*')) sources.push('http://localhost:*')
        }
    },
})
