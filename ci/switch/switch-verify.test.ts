// Copied into the project after the switch. Phase 2, on nuxt4:azure-storage: the same user gets the same bytes from Azure.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { apiDelete, apiGet, loginAs } from '~~/test/helpers/setup'

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

it('serves every migrated file and the avatar from Azure', async () => {
    const state = JSON.parse(readFileSync(process.env.SWITCH_STATE!, 'utf8'))
    const cookie = await loginAs(state.email, state.password)
    const list = await apiGet<{ rows: { id: string, bucket: string }[] }>('/api/files', cookie)
    expect(list.status).toBe(200)
    expect(list.data!.rows.map((r) => r.id).sort()).toEqual(state.files.map((f: { id: string }) => f.id).sort())
    for (const r of list.data!.rows) expect(r.bucket).toBe(process.env.SWITCH_CONTAINER)

    for (const f of state.files) {
        const dl = await apiGet<{ url: string }>(`/api/files/${f.id}/download-url`, cookie)
        expect(dl.status).toBe(200)
        expect(dl.data!.url).toMatch(new RegExp(`/${process.env.SWITCH_CONTAINER}/${f.key}\\?`))
        const res = await fetch(dl.data!.url)
        expect(res.status).toBe(200)
        expect(res.headers.get('content-type')).toBe(f.mime)
        expect(sha(new Uint8Array(await res.arrayBuffer()))).toBe(f.sha)
    }
    const { data } = await apiGet<{ avatarUrl: string }>('/api/auth/avatar', cookie)
    const av = await fetch(data!.avatarUrl)
    expect(av.status).toBe(200)
    expect(sha(new Uint8Array(await av.arrayBuffer()))).toBe(state.avatarSha)

    const last = state.files.at(-1)
    expect((await apiDelete(`/api/files/${last.id}`, cookie)).status).toBe(200)
    expect((await apiGet(`/api/files/${last.id}/download-url`, cookie)).status).toBe(404)
}, 60_000)
