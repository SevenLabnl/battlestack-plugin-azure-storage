# Azure Blob Storage

Added by `@sevenlabnl/battlestack-plugin-azure-storage` (feature `nuxt4:azure-storage`).
Same HTTP contract as battlestack's S3 `nuxt4:storage`, with Azure Blob Storage behind it.

## Local development

`docker-compose.override.yml` runs **Azurite** (the Azure Storage emulator). `docker compose`
merges that file automatically, so `battlestack up` / `battlestack dev` start it next to
Postgres. The blob endpoint is `http://localhost:$AZURITE_BLOB_PORT`, and `.env` holds a
connection string with Azurite's public development key. The container is created on boot.

After adding the feature, generate and apply the migration for the `files` table and
`users.avatar_key`:

```sh
pnpm db:generate && pnpm db:migrate
```

## In Azure

Leave `NUXT_AZURE_STORAGE_CONNECTION_STRING` empty and set:

| Key | Value |
| --- | --- |
| `NUXT_AZURE_STORAGE_ACCOUNT_URL` | `https://<account>.blob.core.windows.net` |
| `NUXT_AZURE_STORAGE_CLIENT_ID` | client id of the app's user-assigned managed identity |
| `NUXT_AZURE_STORAGE_CONTAINER` | the app's container |

The identity needs *Storage Blob Data Contributor* on the container and *Storage Blob
Delegator* on the storage account. The full setup (portal, Azure CLI and Terraform),
network notes and troubleshooting are in the plugin README:
https://github.com/SevenLabnl/battlestack-plugin-azure-storage#setting-up-azure

## Code map

| Path | What |
| --- | --- |
| `server/utils/azure-storage.ts` | the only file that talks to the Azure SDK: client, upload, head, delete, SAS URLs |
| `server/plugins/azure-storage-init.ts` | creates the container on boot when allowed |
| `modules/azure-storage/` | registers the `runtimeConfig` keys; widens the dev CSP for Azurite |
| `server/api/files/*` | upload, register, list, download URL, delete |
| `server/api/auth/avatar.*` | profile avatar |
| `app/composables/useBlobUpload.ts`, `app/components/FileUpload.vue` | browser side |

Download URLs are 5-minute, read-only SAS URLs. With a managed identity they are *user
delegation* SAS: no account key exists anywhere in the app. `?mode=public` returns an
unsigned URL that only works for publicly readable blobs.

The `files.bucket` column holds the container name; the schema is shared with the S3
feature on purpose.
