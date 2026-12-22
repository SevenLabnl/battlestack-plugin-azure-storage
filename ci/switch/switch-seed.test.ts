// Copied into a scaffolded project by the CI switch job. Phase 1, on nuxt4:storage: real uploads, read back through signed URLs.
import { createHash, randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { apiGet, apiPost, BASE_URL } from '~~/test/helpers/setup'
import { createTestUser } from '~~/test/helpers/users'

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex')

it('uploads files and an avatar to S3 and reads them back', async () => {
    const password = 'Mountain-Pine42!'
    const user = await createTestUser({ password })
    const inputs = [
        { name: 'photo.png', mime: 'image/png', data: PNG },
        { name: 'report.pdf', mime: 'application/pdf', data: Buffer.concat([Buffer.from('%PDF-1.4\n'), randomBytes(200_000)]) },
        { name: 'notes.txt', mime: 'text/plain', data: Buffer.from('hello from S3\n'.repeat(100)) },
        { name: 'archive.zip', mime: 'application/zip', data: randomBytes(3 * 1024 * 1024) },
    ]
    const files = []
    for (const f of inputs) {
        const form = new FormData()
        form.append('file', new Blob([f.data], { type: f.mime }), f.name)
        const up = await fetch(`${BASE_URL}/api/files/upload-url`, { method: 'POST', body: form, headers: { Cookie: user.cookie } })
        expect(up.status).toBe(200)
        const { key } = (await up.json()) as { key: string }
        const reg = await apiPost<{ id: string, bucket: string }>('/api/files', { key }, user.cookie)
        expect(reg.status).toBe(200)
        const dl = await apiGet<{ url: string }>(`/api/files/${reg.data!.id}/download-url`, user.cookie)
        const body = new Uint8Array(await (await fetch(dl.data!.url)).arrayBuffer())
        expect(sha(body)).toBe(sha(f.data))
        files.push({ id: reg.data!.id, key, mime: f.mime, sha: sha(f.data), bucket: reg.data!.bucket })
    }
    const form = new FormData()
    form.append('file', new Blob([PNG], { type: 'image/png' }), 'me.png')
    const av = await fetch(`${BASE_URL}/api/auth/avatar`, { method: 'POST', body: form, headers: { Cookie: user.cookie } })
    expect(av.status).toBe(200)
    const { data } = await apiGet<{ avatarUrl: string }>('/api/auth/avatar', user.cookie)
    expect(sha(new Uint8Array(await (await fetch(data!.avatarUrl)).arrayBuffer()))).toBe(sha(PNG))

    writeFileSync(process.env.SWITCH_STATE!, JSON.stringify({ email: user.email, password, files, avatarSha: sha(PNG) }, null, 2))
}, 60_000)
