import { defineBattlestackPlugin } from '@battlestack/core'
import { azureStorageFeature, FEATURE_ID } from './features/azure-storage.js'

// Optional, not default-on: projects opt in with `battlestack add nuxt4:azure-storage`.
// `nuxt4-minimal` has no auth or database, which this feature requires.
const TEMPLATES = ['nuxt4-fullstack', 'nuxt4-ai']

export default defineBattlestackPlugin({
    name: '@sevenlabnl/battlestack-plugin-azure-storage',
    apiVersion: 1,
    register(battlestack) {
        battlestack.addFeature(azureStorageFeature)
        for (const templateId of TEMPLATES) {
            battlestack.extendTemplate({ templateId, addOptionalFeatures: [FEATURE_ID] })
        }
    },
})
