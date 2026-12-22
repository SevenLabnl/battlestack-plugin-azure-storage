# Changelog

## Unreleased

- Switching from `nuxt4:storage`: the feature declares that it provides
  `nuxt4:storage`, so battlestack 1.7 and newer keep `users.avatarKey` and let
  `battlestack remove` hand the profile page back. The README describes the
  switch, including copying the files with rclone, and CI runs it end to end.

## v0.1.0

- First public release: the `nuxt4:azure-storage` feature for `nuxt4-fullstack` and
  `nuxt4-ai`. Azure Blob Storage behind the same `/api/files` and avatar routes as
  `nuxt4:storage`, Azurite for local development, and a managed identity with user
  delegation SAS downloads in Azure.
