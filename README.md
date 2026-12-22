# battlestack-plugin-azure-storage

A [battlestack](https://github.com/SevenLabnl/battlestack) plugin that puts **Azure Blob
Storage** behind a Nuxt project's file uploads, downloads and profile avatars. Locally it
runs against [Azurite](https://github.com/Azure/Azurite), the Azure Storage emulator. In
Azure it signs in with a **managed identity**, so the app holds no storage key, and hands
out short-lived read-only **user delegation SAS** download links.

It is a drop-in alternative to battlestack's own `nuxt4:storage` (S3 / RustFS): the same
`/api/files` routes, `files` table, avatar endpoints and upload component, with a
different backend.

| | |
| --- | --- |
| npm package | `@sevenlabnl/battlestack-plugin-azure-storage` |
| Feature | `nuxt4:azure-storage` |
| Templates | `nuxt4-fullstack`, `nuxt4-ai` (optional, off by default) |
| Requires | battlestack CLI 1.3 or newer (1.7 to switch from `nuxt4:storage`), the `nuxt4:auth` and `nuxt4:database` features |
| Replaces | `nuxt4:storage` (the two cannot be installed together; [switching](#a-project-that-already-uses-nuxt4storage)) |

**Contents**

- [Install](#install)
- [What it adds to a project](#what-it-adds-to-a-project)
- [How it authenticates](#how-it-authenticates)
- [Configuration](#configuration)
- [Setting up Azure](#setting-up-azure)
  - [What has to exist](#what-has-to-exist)
  - [In the Azure portal](#in-the-azure-portal)
  - [With the Azure CLI](#with-the-azure-cli)
  - [With Terraform](#with-terraform)
  - [Checklist](#checklist)
  - [Fallback: a connection string](#fallback-a-connection-string)
- [Network and upload size](#network-and-upload-size)
- [Local development](#local-development)
- [Troubleshooting](#troubleshooting)
- [Known limitations](#known-limitations)
- [Developing the plugin](#developing-the-plugin)
- [Releasing](#releasing)

## Install

Install the plugin once per machine. battlestack keeps plugins in its own store, not in
your project, so the app you ship gets no extra dependency from this step:

```sh
battlestack plugin add @sevenlabnl/battlestack-plugin-azure-storage
battlestack plugins        # lists it as "(via store)"
```

### A new project

Turn off the S3 feature and turn this one on when you scaffold:

```sh
battlestack my-app nuxt4-fullstack --disable nuxt4:storage --features nuxt4:azure-storage
cd my-app
battlestack dev            # Postgres, Azurite and Nuxt
```

The initial migration already contains the `files` table and `users.avatar_key`.

### An existing project

For a project on `nuxt4-fullstack` or `nuxt4-ai` that does not use `nuxt4:storage`:

```sh
battlestack add nuxt4:azure-storage
pnpm db:generate && pnpm db:migrate     # files table + users.avatar_key
battlestack dev
```

Type the id as `nuxt4:azure-storage`; a bare `azure-storage` is not found.

`battlestack add` does not regenerate `AGENTS.md`, so its pointer to
`docs/battlestack/azure-storage.md` appears at the next docs regeneration. The project
also gets its own `docs/azure-storage.md` straight away.

### A project that already uses `nuxt4:storage`

The two features cannot be installed together, because both own the same routes, table
and profile page. Switching means removing `nuxt4:storage`, adding this feature and
copying the stored files to Azure. The database needs no migration: the `files` table
and `users.avatar_key` stay as they are, and the object keys `nuxt4:storage` writes are
valid blob names.

This needs battlestack 1.7 or newer (`battlestack --version`). Older versions refuse
`battlestack remove nuxt4:storage`, because the profile page is shared with
`nuxt4:dashboard-shell`.

**1. Set up Azure** as described in [Setting up Azure](#setting-up-azure). The person
who copies the files needs *Storage Blob Data Contributor* on the container and
*Storage Blob Delegator* on the storage account for the duration of the copy.

**2. Copy the files** with [rclone](https://rclone.org) while the app still runs on S3.
The source is the bucket from the app's `NUXT_S3_*` settings. The destination is a
container-scoped user delegation SAS, so no storage account key is involved and the
access ends when the SAS expires:

```sh
# Source: the app's NUXT_S3_ENDPOINT, NUXT_S3_REGION, keys and NUXT_S3_BUCKET.
export RCLONE_CONFIG_S3SRC_TYPE=s3
export RCLONE_CONFIG_S3SRC_PROVIDER=Scaleway        # AWS, Minio, Other, ... (rclone help backend s3)
export RCLONE_CONFIG_S3SRC_ENDPOINT=https://s3.nl-ams.scw.cloud
export RCLONE_CONFIG_S3SRC_REGION=nl-ams
export RCLONE_CONFIG_S3SRC_ACCESS_KEY_ID=...
export RCLONE_CONFIG_S3SRC_SECRET_ACCESS_KEY=...
# export RCLONE_CONFIG_S3SRC_FORCE_PATH_STYLE=true  # RustFS, MinIO
S3_BUCKET=my-bucket

# Destination: valid for two hours. On macOS: date -u -v+2H +%Y-%m-%dT%H:%MZ
SAS=$(az storage container generate-sas --account-name "$ACCOUNT" --name "$CONTAINER" \
  --as-user --auth-mode login --permissions racwl --https-only \
  --expiry "$(date -u -d '+2 hours' +%Y-%m-%dT%H:%MZ)" -o tsv)
export RCLONE_CONFIG_AZDST_TYPE=azureblob
export RCLONE_CONFIG_AZDST_SAS_URL="https://$ACCOUNT.blob.core.windows.net/$CONTAINER?$SAS"

rclone copy "s3src:$S3_BUCKET" "azdst:$CONTAINER" --checksum --progress
```

rclone keeps each object's key and `Content-Type`. Running the copy again transfers
only what is new or changed.

**3. Switch the project**, on a clean working tree:

```sh
battlestack pull                         # start from an up-to-date project
battlestack remove nuxt4:storage
battlestack add nuxt4:azure-storage
pnpm db:generate                         # expect "No schema changes"
```

`remove` gives `app/pages/dashboard/profile.vue` back to `nuxt4:dashboard-shell`, and
`add` writes this feature's version. If you edited the profile page, `remove` merges
your edits or stages the file in `.battlestack/pull/` with exit code 2: resolve it as
after a `battlestack pull`.

Two things stay behind for you to remove: the `rustfs` service and its volume in
`docker-compose.yml`, and the `NUXT_S3_*` and `S3_*` keys in `.env` (`remove` lists
them). After removing the service, `docker compose up -d --remove-orphans` stops the
local RustFS container. Set the `NUXT_AZURE_STORAGE_*` variables from [Configuration](#configuration) in
each environment.

**4. Deploy, then copy again and verify.** The second copy picks up files uploaded
between the first copy and the deploy. Until it has run, those files cannot be
downloaded. Generate a new SAS first if the old one has expired.

```sh
rclone copy "s3src:$S3_BUCKET" "azdst:$CONTAINER" --checksum --progress
rclone check "s3src:$S3_BUCKET" "azdst:$CONTAINER" --one-way --download   # expect "0 differences found"
```

**5. Update the database.** `files.bucket` still holds the S3 bucket name. Only
`?mode=public` download links read it, but update it so the rows describe where the
files are now:

```sql
UPDATE files SET bucket = 'my-app' WHERE bucket = 'my-bucket';   -- container, S3 bucket

-- Expect no rows. A key listed here was not written by nuxt4:storage, and this
-- plugin refuses to serve it.
SELECT key FROM files
WHERE key !~ '^[a-z0-9-]{1,32}/[0-9]{4}-[0-9]{2}-[0-9]{2}/[0-9a-f]{32}(\.[a-z0-9]{1,8})?$'
UNION ALL
SELECT avatar_key FROM users
WHERE avatar_key !~ '^[a-z0-9-]{1,32}/[0-9]{4}-[0-9]{2}-[0-9]{2}/[0-9a-f]{32}(\.[a-z0-9]{1,8})?$';
```

`files.etag` keeps the S3 ETag of each copied file. Nothing in the app compares it with
the blob's ETag.

Keep the S3 bucket until the app has run on Azure for a while. Switching back works the
same way: `battlestack remove nuxt4:azure-storage`, `battlestack add nuxt4:storage`, and
an rclone copy in the other direction.

## What it adds to a project

| Path | What |
| --- | --- |
| `server/utils/azure-storage.ts` | The only file that talks to the Azure SDK: client, upload, head, delete, SAS and public URLs |
| `server/plugins/azure-storage-init.ts` | Creates the container on boot if it is missing and the identity is allowed to |
| `server/api/files/*` | Upload, register, list, download URL, delete |
| `server/api/auth/avatar.*` | Upload, read and delete the profile avatar |
| `server/database/schema/files.ts` | The `files` table; `users.avatarKey` is patched into the users schema |
| `app/composables/useBlobUpload.ts`, `app/components/FileUpload.vue` | Browser side of the upload |
| `app/pages/dashboard/profile.vue` | Profile page with avatar |
| `modules/azure-storage/` | Registers the `runtimeConfig` keys; in dev only, lets the CSP load images from Azurite |
| `docker-compose.override.yml` | Azurite. A project that already has an override file keeps it; add the `azurite` service from this repo's [template](templates/azure-storage/docker-compose.override.yml) to it by hand |
| `docs/azure-storage.md` | Project-facing summary |
| `test/e2e/api/storage.test.ts` | End-to-end tests, including upload → register → SAS download → delete |

It also adds the `@azure/storage-blob` and `@azure/identity` dependencies and the
environment variables below.

The HTTP contract:

- `POST /api/files/upload-url`: `multipart/form-data` with a `file` field, at most
  100 MB. The server uploads the blob, records the uploader in the blob's metadata and
  returns `{ key, size, mime }`.
- `POST /api/files`: records a `files` row for a blob the caller uploaded. A key that is
  not one the server generated is refused with `400`, and a blob that is missing or
  was uploaded by someone else with `404`.
- `GET /api/files`: rows the caller owns (admins see all).
- `GET /api/files/:id/download-url`: a 5-minute read-only SAS URL. SVG files are served
  as a download rather than rendered, since SVG can carry script. With `?mode=public`,
  a stable unsigned URL that only works for publicly readable blobs.
- `DELETE /api/files/:id`: deletes the blob, then the row (owner or admin).

## How it authenticates

The app picks its credential at the first storage call:

1. **`NUXT_AZURE_STORAGE_CONNECTION_STRING` is set:** shared key. This is how it talks to
   Azurite locally. In Azure it is only a temporary fallback, see
   [the connection string fallback](#fallback-a-connection-string).
2. **Otherwise** it uses `NUXT_AZURE_STORAGE_ACCOUNT_URL` with a token from Microsoft
   Entra ID:
   - `ManagedIdentityCredential` for the user-assigned identity whose client id is in
     `NUXT_AZURE_STORAGE_CLIENT_ID`;
   - `DefaultAzureCredential` when no client id is set, for example `az login` on a
     developer machine.

   Download links are then **user delegation SAS**, signed with a key the app requests
   from Entra ID. No account key exists anywhere in the app.

Uploads go through the app. The browser never writes to storage, so no CORS rule and no
write SAS are needed. Downloads are fetched by the browser straight from the storage
account, using the SAS URL.

```
browser ──upload (multipart)──▶ app ──Entra ID token──▶ storage account / container
browser ◀──SAS URL (5 min, read)── app
browser ──GET <blob URL>?<SAS>───────────────────────▶ storage account
```

## Configuration

All keys are environment variables, mapped onto Nuxt `runtimeConfig`. The `.env` that
battlestack writes has working local values.

| Variable | Local (`.env`) | In Azure |
| --- | --- | --- |
| `NUXT_AZURE_STORAGE_CONNECTION_STRING` | Azurite connection string (its public development key) | **unset or empty**; when set it wins over the identity |
| `NUXT_AZURE_STORAGE_ACCOUNT_URL` | empty | `https://<account>.blob.core.windows.net` |
| `NUXT_AZURE_STORAGE_CLIENT_ID` | empty | the **client id** of the app's user-assigned identity, not its object (principal) id |
| `NUXT_AZURE_STORAGE_CONTAINER` | the project name, as a valid container name | the app's container |
| `NUXT_AZURE_STORAGE_PUBLIC_BASE_URL` | empty | optional; the URL that serves the container's root, such as a CDN route, for `?mode=public` links to publicly readable blobs |
| `AZURITE_BLOB_PORT` | Azurite's host port, derived from the project name so it stays the same | not used |

None of the Azure values is a secret. They can live next to the app's other settings,
for example in the Key Vault secret or app settings that feed its environment.

## Setting up Azure

The plugin creates no Azure resources. This section is what has to exist before an app
with this feature can store files in Azure, done in the portal, with the Azure CLI or
with Terraform. Pick one.

### What has to exist

| Resource | Setting |
| --- | --- |
| **Storage account** (one per environment, shared by apps) | StorageV2, Standard; secure transfer required; minimum TLS 1.2; anonymous access **off**; storage account key access **off** (recommended); reachable from your users' browsers |
| **Container** (one per app) | private (no anonymous access) |
| **User-assigned managed identity** (one per app) | attached to the app (Container App, App Service, …) |
| **Role:** *Storage Blob Data Contributor* | for the app's identity, scoped to **its container** |
| **Role:** *Storage Blob Delegator* | for the app's identity, scoped to **the storage account** |
| **App settings** | `NUXT_AZURE_STORAGE_ACCOUNT_URL`, `NUXT_AZURE_STORAGE_CLIENT_ID`, `NUXT_AZURE_STORAGE_CONTAINER` |

Why two roles:

- *Storage Blob Data Contributor* lets the app read, write and delete blobs. Scoped to
  one container, the app cannot touch any other app's files on a shared account.
- Signing a user delegation SAS needs a delegation key. Azure only issues one for a role
  assigned at the storage account, resource group or subscription, so a
  container-scoped role cannot provide it. *Storage Blob Delegator* grants exactly that
  action and no data access, so the app stays confined to its container.

A simpler, less isolated alternative is a single *Storage Blob Data Contributor* on the
whole account. It covers both needs and lets the app create its own container, but
every app on the account can then read every other app's files.

> **Creating role assignments takes more than Contributor.** It needs
> `Microsoft.Authorization/roleAssignments/write`, which comes with *Owner*,
> *User Access Administrator* or *Role Based Access Control Administrator*. If your
> deployment pipeline runs as Contributor, someone with one of those roles has to create
> the two assignments by hand, once per app. Alternatively, give the pipeline
> *Role Based Access Control Administrator*, ideally with a condition that limits it to
> these two roles.

Role assignments can take up to ten minutes to take effect. A `403
AuthorizationPermissionMismatch` right after creating one usually clears by itself.

### In the Azure portal

**1. Storage account** (skip if the environment already has one)

1. Search for **Storage accounts**, open it and select **Create**.
2. **Basics:** choose the subscription and resource group, a **Storage account name**
   (3 to 24 lowercase letters and digits, globally unique) and the **Region**. Set
   **Performance** to *Standard* and pick a **Redundancy** (LRS is enough for
   development).
3. **Security:**
   - **Require secure transfer for REST API operations**: on.
   - **Allow enabling anonymous access on individual containers**: off.
   - **Enable storage account key access**: off. If you need the
     [connection string fallback](#fallback-a-connection-string), leave it on for now.
   - **Default to Microsoft Entra authorization in the Azure portal**: on, so the portal
     itself works without keys.
   - **Minimum TLS version**: *Version 1.2*.
4. **Networking:** keep public network access enabled from all networks, or limit it as
   described in [Network](#network-and-upload-size). Browsers download straight from the
   account.
5. **Data protection:** turn on **Enable soft delete for blobs** and **Enable soft
   delete for containers** (7 to 30 days). This is cheap protection against an
   accidental delete.
6. **Review + create**, then **Create**.

**2. Container**

1. Open the storage account. Under **Data storage**, select **Containers**.
2. Select **+ Container**. Enter the app's container **Name** (3 to 63 lowercase letters,
   digits and hyphens). Set **Anonymous access level** to **Private (no anonymous
   access)**. Select **Create**.

**3. Managed identity** (skip if the app already has a user-assigned identity)

1. Search for **Managed Identities** and **Create** one in the app's resource group and
   region.
2. Attach it to the app. For a Container App: open the app, select **Identity** under
   **Settings**, open the **User assigned** tab, select **Add**, choose the identity and
   select **Add**.
3. Open the identity and copy its **Client ID** from the **Overview** page. This is
   `NUXT_AZURE_STORAGE_CLIENT_ID`.

**4. Storage Blob Data Contributor on the container**

1. Open the container (storage account → **Containers** → the container).
2. Select **Access control (IAM)** → **Add** → **Add role assignment**.
3. On the **Role** tab (under **Job function roles**), select **Storage Blob Data
   Contributor** and select **Next**.
4. On the **Members** tab, choose **Managed identity**, then **Select members**. Pick the
   app's user-assigned identity and select **Select**.
5. **Review + assign**.

**5. Storage Blob Delegator on the storage account**

Repeat step 4 on the **storage account** itself, not on the container, with the role
**Storage Blob Delegator**.

**6. App settings**

Set these on the app, for example as Container App environment variables or in the
secret that feeds its environment:

```sh
NUXT_AZURE_STORAGE_ACCOUNT_URL=https://<account>.blob.core.windows.net
NUXT_AZURE_STORAGE_CLIENT_ID=<client id from step 3>
NUXT_AZURE_STORAGE_CONTAINER=<container from step 2>
```

Make sure `NUXT_AZURE_STORAGE_CONNECTION_STRING` is not set.

To browse the container yourself in the portal once keys are off, your own account
needs a data role such as *Storage Blob Data Reader* on the account or container.

### With the Azure CLI

Fill in the variables, then run the blocks in order. Creating the role assignments
needs the rights described [above](#what-has-to-exist).

```sh
RG=my-resource-group
LOCATION=westeurope
ACCOUNT=myappfiles            # 3-24 lowercase letters and digits, globally unique
CONTAINER=my-app              # 3-63 lowercase letters, digits and hyphens
IDENTITY=id-my-app            # the app's user-assigned identity
```

Storage account (once per environment) and soft delete:

```sh
az storage account create -g "$RG" -n "$ACCOUNT" -l "$LOCATION" \
  --kind StorageV2 --sku Standard_LRS \
  --https-only true --min-tls-version TLS1_2 \
  --allow-blob-public-access false --allow-shared-key-access false

az storage account update -g "$RG" -n "$ACCOUNT" --set properties.defaultToOAuthAuthentication=true

az storage account blob-service-properties update -g "$RG" --account-name "$ACCOUNT" \
  --enable-delete-retention true --delete-retention-days 14 \
  --enable-container-delete-retention true --container-delete-retention-days 14
```

Container (through Azure Resource Manager, so it works with keys off and needs no data
role):

```sh
az storage container-rm create -g "$RG" --storage-account "$ACCOUNT" -n "$CONTAINER" --public-access off
```

Identity (skip if the app already has one; attaching it to the app depends on the
hosting service, for example `az containerapp identity assign --user-assigned`):

```sh
az identity create -g "$RG" -n "$IDENTITY" -l "$LOCATION"
```

The two role assignments:

```sh
PRINCIPAL_ID=$(az identity show -g "$RG" -n "$IDENTITY" --query principalId -o tsv)
ACCOUNT_ID=$(az storage account show -g "$RG" -n "$ACCOUNT" --query id -o tsv)

az role assignment create --assignee-object-id "$PRINCIPAL_ID" --assignee-principal-type ServicePrincipal \
  --role "Storage Blob Data Contributor" --scope "$ACCOUNT_ID/blobServices/default/containers/$CONTAINER"

az role assignment create --assignee-object-id "$PRINCIPAL_ID" --assignee-principal-type ServicePrincipal \
  --role "Storage Blob Delegator" --scope "$ACCOUNT_ID"
```

The values for the app:

```sh
echo "NUXT_AZURE_STORAGE_ACCOUNT_URL=$(az storage account show -g "$RG" -n "$ACCOUNT" --query primaryEndpoints.blob -o tsv | sed 's:/*$::')"
echo "NUXT_AZURE_STORAGE_CLIENT_ID=$(az identity show -g "$RG" -n "$IDENTITY" --query clientId -o tsv)"
echo "NUXT_AZURE_STORAGE_CONTAINER=$CONTAINER"
```

### With Terraform

For the azurerm provider 4.x. `var.apps` is a map of app name to settings, and
`azurerm_user_assigned_identity.app` is each app's identity, defined elsewhere:

```hcl
provider "azurerm" {
  features {}
  # Needed once shared key access is off: the provider then reaches storage with Entra ID.
  storage_use_azuread = true
}

resource "azurerm_storage_account" "files" {
  name                            = "myappfiles" # 3-24 lowercase letters and digits, globally unique
  resource_group_name             = azurerm_resource_group.this.name
  location                        = azurerm_resource_group.this.location
  account_kind                    = "StorageV2"
  account_tier                    = "Standard"
  account_replication_type        = "LRS"
  min_tls_version                 = "TLS1_2"
  https_traffic_only_enabled      = true
  allow_nested_items_to_be_public = false
  shared_access_key_enabled       = false
  default_to_oauth_authentication = true

  blob_properties {
    delete_retention_policy {
      days = 14
    }
    container_delete_retention_policy {
      days = 14
    }
  }
}

resource "azurerm_storage_container" "app" {
  for_each              = var.apps
  name                  = each.key
  storage_account_id    = azurerm_storage_account.files.id
  container_access_type = "private"
}

# Both need Owner, User Access Administrator or RBAC Administrator, not Contributor.
resource "azurerm_role_assignment" "blob_data" {
  for_each             = azurerm_storage_container.app
  scope                = each.value.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.app[each.key].principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "blob_delegator" {
  for_each             = azurerm_storage_container.app
  scope                = azurerm_storage_account.files.id
  role_definition_name = "Storage Blob Delegator"
  principal_id         = azurerm_user_assigned_identity.app[each.key].principal_id
  principal_type       = "ServicePrincipal"
}
```

Then pass `azurerm_storage_account.files.primary_blob_endpoint` (without its trailing
`/`), the identity's `client_id` and the container name to the app as the three settings.

### Checklist

- [ ] A storage account exists for the environment, with anonymous access off and
      (recommended) key access off
- [ ] The app's container exists and is private
- [ ] The app's identity has *Storage Blob Data Contributor* on the container
- [ ] The app's identity has *Storage Blob Delegator* on the storage account
- [ ] The app has `NUXT_AZURE_STORAGE_ACCOUNT_URL`, `NUXT_AZURE_STORAGE_CLIENT_ID` and
      `NUXT_AZURE_STORAGE_CONTAINER`, and no connection string
- [ ] The migration with the `files` table and `users.avatar_key` is deployed
- [ ] Smoke test: upload an avatar on `/dashboard/profile` and see it appear

### Fallback: a connection string

If the role assignments cannot be made yet, put a connection string that contains an
account key in `NUXT_AZURE_STORAGE_CONNECTION_STRING`. The app then uses shared-key
authentication and signs SAS URLs with the account key. This works with Contributor
rights alone, but it requires storage account key access to be on, and the key is a
long-lived secret with full access to **every** container in the account. Store it as a
secret, treat it as temporary, and switch to the identity as soon as you can: remove the
connection string, then rotate the account key.

## Network and upload size

- **Downloads come from the browser.** The blob endpoint must be reachable from wherever
  your users are. An account reachable only through a private endpoint breaks downloads,
  because the app does not proxy them.
- If you limit the account to selected networks, allow the app's outbound IP addresses
  (or its subnet, for a VNet-integrated environment) for uploads, and your users'
  networks for downloads.
- **Content Security Policy:** the generated app allows `https:` images and media, which
  covers `*.blob.core.windows.net`. A `NUXT_AZURE_STORAGE_PUBLIC_BASE_URL` on another
  scheme needs a CSP change.
- **Upload size:** uploads are buffered in the app's memory, 100 MB at most per file
  (`server/api/files/upload-url.post.ts`). A larger request is refused from its
  `Content-Length` header before anything is read. Size the app's memory for the
  largest upload times the number of concurrent uploads. Anything in front of the app, such as Front
  Door, Application Gateway or a WAF policy, must allow request bodies that large; WAF
  policies often cap them far lower by default.

## Local development

`battlestack dev` and `battlestack up` start Azurite next to Postgres, because
`docker compose` merges `docker-compose.override.yml` automatically. The blob endpoint is
`http://localhost:$AZURITE_BLOB_PORT`, and the container is created on boot. Blobs
survive restarts in the `azurite_data` volume.

To develop against a real storage account instead, empty
`NUXT_AZURE_STORAGE_CONNECTION_STRING`, set `NUXT_AZURE_STORAGE_ACCOUNT_URL` and the
container, leave `NUXT_AZURE_STORAGE_CLIENT_ID` empty and run `az login`. Your own
account then needs the same two roles as the app.

## Troubleshooting

Look for these messages in the app's log.

| In the log | Cause and fix |
| --- | --- |
| `Object storage not configured` | Neither a connection string nor an account URL is set. |
| `AuthorizationPermissionMismatch` on uploads | The identity lacks *Storage Blob Data Contributor* on the container, or the assignment has not propagated yet (up to ten minutes). |
| `AuthorizationPermissionMismatch` only on download URLs, while uploads work | *Storage Blob Delegator* is missing, or it is scoped to the container instead of the storage account. |
| `ManagedIdentityCredential: Authentication failed` | `NUXT_AZURE_STORAGE_CLIENT_ID` is not the client id of an identity attached to the app. The object (principal) id does not work here. |
| `KeyBasedAuthenticationNotPermitted` | A connection string is set while key access is off. Remove the connection string. |
| `AuthenticationFailed` with a connection string | The account key in the connection string is wrong or was rotated. |
| `[azure-storage] could not ensure container exists` in the log | The container is missing and the identity may not create it, since its role is scoped to that container. Create the container. The warning does not appear when the container exists. |
| Avatars do not load locally | The browser blocked `http://localhost:<port>`. The dev CSP allows it; check that `modules/azure-storage` is still in place. |

## Known limitations

- battlestack 1.6 and older cannot remove `nuxt4:storage` or this feature, because
  `profile.vue` is shared with `nuxt4:dashboard-shell`. Switching needs 1.7; see
  [above](#a-project-that-already-uses-nuxt4storage).
- `battlestack describe` and battlestack's Docker summary list only the services of
  battlestack's own features, so they do not show Azurite.
- The managed identity path cannot run against Azurite, which only supports shared
  keys. The automated tests cover the shared-key path; the identity path is verified
  against a real storage account before a release changes it.

## Developing the plugin

```sh
pnpm install
pnpm tsc && pnpm test
pnpm build && pnpm pack:check   # pack the tarball and run the feature from it
```

Try it in a project without installing it, from a checkout:

```sh
pnpm build
BATTLESTACK_PLUGINS=/path/to/battlestack-plugin-azure-storage \
  battlestack my-app nuxt4-fullstack --disable nuxt4:storage --features nuxt4:azure-storage
```

**When you change what the feature emits** (anything under `templates/`, or
`src/features/azure-storage.ts`), bump `version` in `src/features/azure-storage.ts`.
`battlestack pull` compares that version and skips the feature when it is unchanged, so
existing projects would never receive the change. CI enforces this on pull requests;
the `skip-bump-check` label overrides it for changes that do not alter the output. This
feature version is independent of the npm package version.

CI also scaffolds a real project with the published battlestack CLI and this checkout,
then runs that project's lint, typecheck and full test suite against Azurite, and checks
that `battlestack add` and `battlestack pull` behave on an existing project.

## Releasing

Releases are driven by git tags. Pushing `v<version>` runs the
[Release](.github/workflows/release.yml) workflow, which:

1. checks that the tag matches `package.json`, points at a commit on `main`, has a
   `## v<version>` section in `CHANGELOG.md` and is not on npm yet;
2. runs the type-check, the tests, the build and the pack check;
3. waits for approval on the `npm` environment;
4. publishes to npm with provenance, under the `latest` dist-tag (or `next` for a
   version such as `0.2.0-next.0`);
5. creates the GitHub release with the changelog section as its notes.

### Cutting a release

1. In a pull request, set the new `version` in `package.json` and move the entries under
   `## Unreleased` in `CHANGELOG.md` to a new `## v<version>` section.
2. Merge it into `main`.
3. Tag the merge commit and push the tag:

   ```sh
   git switch main && git pull
   git tag v0.2.0
   git push origin v0.2.0
   ```

4. Approve the `npm` deployment in the workflow run.

A version on npm can never be reused. If a release turns out bad, deprecate it with
`npm deprecate` and release a fix.

### One-time setup

1. **npm:** the `@sevenlabnl` scope must exist on npmjs.com as an organization, with
   the publishing account as a member.
2. **GitHub:** under **Settings → Environments**, create an environment named `npm`.
   Add required reviewers, and under deployment branches and tags allow only tags
   matching `v*`.
3. **First publish.** npm only accepts a trusted publisher for a package that already
   exists, so the first release uses a token:
   1. On npmjs.com, create a granular access token with read and write access to the
      `@sevenlabnl` scope, short-lived, with *bypass two-factor authentication*
      enabled.
   2. Add it as the secret `NPM_TOKEN` on the `npm` environment.
   3. Cut the release as above.
4. **Switch to trusted publishing.** In the package's **Settings** on npmjs.com, add a
   trusted publisher: GitHub Actions, organization `SevenLabnl`, repository
   `battlestack-plugin-azure-storage`, workflow `release.yml`, environment `npm`. Then:
   1. Set publishing access to require two-factor authentication and disallow tokens.
   2. Delete the `NPM_TOKEN` secret.
   3. Revoke the token.

   Every later release publishes through OIDC with no stored credential.

## License

[MIT](LICENSE)
