import { eq } from 'drizzle-orm'
import { db } from '#server/database/client'
import { files } from '#server/database/schema/files'
import { createDownloadUrl, createPublicUrl } from '#server/utils/azure-storage'
import { requireRouterParam } from '#server/utils/auth'

// `?mode=public` is a stable unsigned URL, e.g. to hand to an agent; it only resolves for a publicly readable blob.
export default defineEventHandler(async (event) => {
    const { user } = await requireUserSession(event)
    const id = requireRouterParam(event, 'id')
    const mode = getQuery(event).mode === 'public' ? 'public' : 'signed'

    const [file] = await db.select().from(files).where(eq(files.id, id)).limit(1)
    if (!file) throw createError({ statusCode: 404, statusMessage: 'Not found' })

    if (file.userId !== user.id && user.role !== 'admin') {
        throw createError({ statusCode: 403, statusMessage: 'Forbidden' })
    }

    if (mode === 'public') {
        return { url: createPublicUrl(file.key, file.bucket), mode, etag: file.etag }
    }
    // SVG can carry script, so it is downloaded rather than rendered.
    const url = await createDownloadUrl(file.key, 300, { attachment: file.mime === 'image/svg+xml' })
    return { url, mode, expiresIn: 300, etag: file.etag }
})
