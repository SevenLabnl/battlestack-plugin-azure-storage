import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { db } from '#server/database/client'
import { files } from '#server/database/schema/files'
import { containerName, headObject, isObjectKey } from '#server/utils/azure-storage'
import { tryLogAudit } from '#server/utils/audit-bridge'

const schema = z.object({
    key: z.string().refine(isObjectKey, 'Invalid object key'),
})

export default defineEventHandler(async (event) => {
    const { user } = await requireUserSession(event)
    const { key } = await readValidatedBody(event, schema.parse)

    // Someone else's upload is reported exactly like a missing one.
    const head = await headObject(key).catch(() => null)
    if (!head || head.uploadedBy !== String(user.id)) {
        throw createError({ statusCode: 404, statusMessage: 'Object not found in container' })
    }

    const [existing] = await db.select().from(files).where(eq(files.key, key)).limit(1)
    if (existing) {
        if (existing.userId !== user.id) throw createError({ statusCode: 409, statusMessage: 'Object already registered' })
        return existing
    }

    const [row] = await db
        .insert(files)
        .values({
            userId: user.id,
            bucket: containerName(),
            key,
            size: head.size,
            mime: head.contentType,
            etag: head.etag,
        })
        .returning()

    await tryLogAudit(event, 'file.uploaded', user.id, {
        key,
        size: head.size,
    })

    return row
})
