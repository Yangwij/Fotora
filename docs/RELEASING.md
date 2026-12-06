# Fotora Release Process

This document is the canonical release checklist for Fotora. A separate Codex
conversation should be able to follow it without relying on prior chat context.

## Release Rules

GitHub Release entries and their assets are immutable. A new app version gets a
new Release; an old Release and installer must remain downloadable.

Do not:

- force-move or reuse the legacy `latest` tag;
- delete or replace a previous Release asset;
- re-upload a different build under an existing version;
- display the internal version in the application UI.

## Version And Notes

1. Increment the patch version in both `package.json` and the two root version
   fields in `package-lock.json`.
2. Copy `docs/releases/TEMPLATE.md` to
   `docs/releases/<version>.md`.
   `docs/releases/1.0.24.md` is a filled-in example.
3. Replace the template version with the exact package version.
4. Describe user-visible changes under `新增`, `优化`, and `修复`. Write
   `无` for a category with no changes.

The notes body must follow this shape:

```html
<details open>
<summary><strong>1.2.3</strong></summary>

### 新增
- ...

### 优化
- ...

### 修复
- ...

</details>
```

The summary contains only the version number. Do not include `Fotora`,
`上一个版本`, or an installation footer in the body. Historical versions are
separate GitHub Releases, not duplicated inside the current Release body.

## Build And Verify

Run from the repository root:

```powershell
npm test
npm run check
npx electron-builder --win nsis
npm run verify:release
```

If the timing-sensitive full-suite run fails only in parallel scheduling,
confirm the same tests pass and then run the complete suite with:

```powershell
node --test --test-concurrency=1 "tests/*.test.js"
```

Check that `release/Fotora.exe` file version equals the package version and that
`npm run verify:release` confirms the packaged source hashes.

## Commit And Tag

Commit all source, tests, version, and release-note changes. Push `main`:

```powershell
git push origin main
```

Create and push a new lightweight version tag. Never force-push a tag:

```powershell
git tag vX.Y.Z
git push origin vX.Y.Z
```

Do not move the legacy `latest` tag.

## Publish

The publish script creates a draft Release, uploads the installer, writes the
versioned display label, then publishes and marks the new Release as latest.
It refuses to touch an existing tag or Release.

Preflight:

```powershell
npm run publish:github -- -Version X.Y.Z
```

Publish:

```powershell
npm run publish:github -- -Version X.Y.Z -Publish
```

The Release will use:

- tag: `vX.Y.Z`
- title: `Fotora X.Y.Z`
- actual asset name: `Fotora.exe`
- asset display label: `Fotora vX.Y.Z.exe`
- stable latest download:
  `https://github.com/Yangwij/Fotora/releases/latest/download/Fotora.exe`

The script verifies that `main`, the version tag, the package version, installer
metadata, notes format, release name, asset name, asset label, and asset size
all agree.

## Final Check

After publishing, verify:

- `main` and `vX.Y.Z` point to the intended commit;
- the new Release is marked latest;
- the previous Release and installer still exist;
- the new asset name is `Fotora.exe`;
- its display label is `Fotora vX.Y.Z.exe`;
- the downloadable file size equals the local installer;
- the Release body contains one expanded details block for the current version.
