import { randomBytes } from 'node:crypto'
import { request } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
    apiDelete,
    apiGet,
    apiPost,
    BASE_URL,
    isServerUp,
} from '~~/test/helpers/setup'
import { createTestUser } from '~~/test/helpers/users'

const serverUp = await isServerUp()

describe('e2e: azure storage', () => {
    it.skipIf(!serverUp)('upload-url requires a session', async () => {
        const form = new FormData()
        form.append('file', new Blob(['x'], { type: 'image/png' }), 'a.png')
        const res = await fetch(`${BASE_URL}/api/files/upload-url`, { method: 'POST', body: form })
        expect(res.status).toBe(401)
    })

    it.skipIf(!serverUp)('upload-url rejects disallowed MIME type', async () => {
        const user = await createTestUser()
        const form = new FormData()
        form.append('file', new Blob(['x'], { type: 'application/x-msdownload' }), 'evil.exe')
        const res = await fetch(`${BASE_URL}/api/files/upload-url`, {
            method: 'POST',
            body: form,
            headers: { Cookie: user.cookie },
        })
        expect(res.status).toBeGreaterThanOrEqual(400)
        expect(res.status).toBeLessThan(500)
    })

    it.skipIf(!serverUp)('upload-url accepts a body well over 1MB', async () => {
        const user = await createTestUser()
        // Over the 1 MB body limit many proxies default to. The blob is left behind: only a `files` row can delete it.
        const bytes = randomBytes(1.5 * 1024 * 1024)
        const form = new FormData()
        form.append('file', new Blob([bytes], { type: 'application/zip' }), 'big.bin')
        const res = await fetch(`${BASE_URL}/api/files/upload-url`, {
            method: 'POST',
            body: form,
            headers: { Cookie: user.cookie },
        })
        expect(res.status).toBe(200)
        const data = (await res.json()) as { key: string, size: number, mime: string }
        expect(data.size).toBe(bytes.length)
    })

    it.skipIf(!serverUp)('download-url requires a session', async () => {
        const { status } = await apiGet('/api/files/some-key/download-url')
        expect(status).toBe(401)
    })

    it.skipIf(!serverUp)('files list requires a session', async () => {
        const { status } = await apiGet('/api/files')
        expect(status).toBe(401)
    })

    it.skipIf(!serverUp)('files list returns an array for an authed user', async () => {
        const user = await createTestUser()
        const { status, data } = await apiGet<{ rows: unknown[] }>('/api/files', user.cookie)
        expect(status).toBe(200)
        expect(Array.isArray(data?.rows)).toBe(true)
    })

    it.skipIf(!serverUp)('register (POST /api/files) requires a session', async () => {
        const { status } = await apiPost('/api/files', { key: 'nope' })
        expect(status).toBe(401)
    })

    it.skipIf(!serverUp)('register 404s when the blob is not in the container', async () => {
        const user = await createTestUser()
        const { status } = await apiPost(
            '/api/files',
            { key: `uploads/2020-01-01/${randomBytes(16).toString('hex')}.bin` },
            user.cookie,
        )
        expect(status).toBe(404)
    })

    it.skipIf(!serverUp)('register refuses keys that are not object keys, such as ../ into another container', async () => {
        const user = await createTestUser()
        for (const key of ['../other-app/secret.pdf', 'uploads/../../x', '/uploads/a.pdf', 'uploads/nonexistent.bin']) {
            const { status } = await apiPost('/api/files', { key }, user.cookie)
            expect(status, key).toBe(400)
        }
    })

    it.skipIf(!serverUp)('register refuses a blob another user uploaded', async () => {
        const owner = await createTestUser()
        const other = await createTestUser()
        const form = new FormData()
        form.append('file', new Blob([randomBytes(64)], { type: 'application/pdf' }), 'mine.pdf')
        const up = await fetch(`${BASE_URL}/api/files/upload-url`, { method: 'POST', body: form, headers: { cookie: owner.cookie } })
        expect(up.status).toBe(200)
        const { key } = await up.json() as { key: string }

        expect((await apiPost('/api/files', { key }, other.cookie)).status).toBe(404)
        const reg = await apiPost<{ id: string }>('/api/files', { key }, owner.cookie)
        expect(reg.status).toBe(200)
        expect((await apiPost('/api/files', { key }, other.cookie)).status).toBe(404)
        expect((await apiDelete(`/api/files/${reg.data!.id}`, owner.cookie)).status).toBe(200)
    })

    it.skipIf(!serverUp)('upload-url refuses a body over the limit before reading it', async () => {
        const user = await createTestUser()
        // Announces 200 MB and sends none of it: the answer must come from the header alone.
        const status = await new Promise<number>((resolve, reject) => {
            const req = request(`${BASE_URL}/api/files/upload-url`, {
                method: 'POST',
                headers: {
                    'cookie': user.cookie,
                    'content-type': 'multipart/form-data; boundary=x',
                    'content-length': String(200 * 1024 * 1024),
                },
                timeout: 10_000,
            }, (res) => {
                resolve(res.statusCode ?? 0)
                res.resume()
                req.destroy()
            })
            req.on('timeout', () => req.destroy(new Error('no response before the body was sent')))
            req.on('error', reject)
            req.flushHeaders()
        })
        expect(status).toBe(413)
    })

    it.skipIf(!serverUp)('round trip: upload, register, SAS download, delete', async () => {
        const user = await createTestUser()
        const bytes = randomBytes(2048)
        const form = new FormData()
        form.append('file', new Blob([bytes], { type: 'application/pdf' }), 'roundtrip.pdf')
        const up = await fetch(`${BASE_URL}/api/files/upload-url`, {
            method: 'POST',
            body: form,
            headers: { cookie: user.cookie },
        })
        expect(up.status).toBe(200)
        const { key } = await up.json() as { key: string }

        const reg = await apiPost<{ id: string, size: number, mime: string }>('/api/files', { key }, user.cookie)
        expect(reg.status).toBe(200)
        expect(reg.data!.size).toBe(bytes.length)
        expect(reg.data!.mime).toBe('application/pdf')

        const dl = await apiGet<{ url: string }>(`/api/files/${reg.data!.id}/download-url`, user.cookie)
        expect(dl.status).toBe(200)
        const blob = await fetch(dl.data!.url)
        expect(blob.status).toBe(200)
        expect(Buffer.from(await blob.arrayBuffer()).equals(bytes)).toBe(true)

        const del = await apiDelete(`/api/files/${reg.data!.id}`, user.cookie)
        expect(del.status).toBe(200)
        expect((await fetch(dl.data!.url)).status).toBe(404)
    })

    it.skipIf(!serverUp)('delete by id requires a session', async () => {
        const { status } = await apiDelete('/api/files/00000000-0000-0000-0000-000000000000')
        expect(status).toBe(401)
    })

    if (!serverUp) {
        it('e2e suite skipped, no server up at TEST_BASE_URL', () => {
            expect(BASE_URL).toBeTypeOf('string')
        })
    }
})
