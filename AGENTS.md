# Fotora Repository Instructions

## Release Publishing

When the user asks to update GitHub and release a new Fotora build, follow
`docs/RELEASING.md`. These rules are mandatory:

- Never delete, rename, overwrite, or replace an existing release or release
  asset. Every app version must have its own immutable GitHub Release.
- Use a version tag in the form `vX.Y.Z`. Do not move or reuse the legacy
  `latest` tag.
- Keep the internal app version in `package.json` and `package-lock.json`, but
  do not display the version in the application UI.
- Build the installer from the exact source commit being published. Do not
  upload an older `release/Fotora.exe`.
- The Release title must be `Fotora X.Y.Z`.
- Upload the actual asset name as `Fotora.exe`. Set the GitHub asset label to
  `Fotora vX.Y.Z.exe`, so the download is still named `Fotora.exe`.
- The Release body must contain only the current version in one expanded
  `<details>` block. Its summary must contain only the version number.
- Organize notes under `### 新增`, `### 优化`, and `### 修复` as applicable.
- Do not add a `Fotora` prefix to the version summary, a "上一个版本" label, or
  a redundant installation footer.
- Mark the new Release as latest. Preserve every older Release and installer.
- Verify that `releases/latest/download/Fotora.exe` resolves to the new asset
  and that its size matches the local installer.

Use `scripts/publish-github-release.ps1` for the remote Release step. It refuses
to publish when the tag or Release already exists and never modifies an older
Release. Run it without `-Publish` first for a preflight check.
