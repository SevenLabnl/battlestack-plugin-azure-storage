import { getContainerClient } from '#server/utils/azure-storage'

/** Cold-boot bootstrap: create the container if it doesn't exist. Idempotent. */
export default defineNitroPlugin(async () => {
    const cfg = useRuntimeConfig()
    const configured = (cfg.azureStorageConnectionString || cfg.azureStorageAccountUrl) && cfg.azureStorageContainer
    if (!configured) return

    try {
        await getContainerClient().createIfNotExists()
    } catch (err) {
        // Not fatal: the container may be provisioned by infra and the identity may lack create rights.
        console.warn('[azure-storage] could not ensure container exists:', (err as Error).message)
    }
})
