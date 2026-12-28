# Contributing

Thanks for helping. Bug reports, ideas and pull requests are all welcome.

## Reporting bugs and ideas

Open an [issue](https://github.com/GronuJ/zotero-paper-buddy/issues/new/choose) and fill in the form. Remove API keys from anything you paste.

## Project layout

```
addon/                  Everything that ships in the .xpi
  manifest.json         Plugin ID, version, supported Zotero versions, update URL
  bootstrap.js          Zotero startup and shutdown hooks
  prefs.js              Default settings
  content/buddy.js      All plugin logic: sidebar panel, popup, API calls, notes
  content/panel.css     Panel styles
  content/prefs.xhtml   Settings pane
  content/prefs-pane.js Settings pane logic
  content/margin-notes.js Draws the Q&A margin column for "Export PDF with answers"
  content/lib/          pdf-lib 1.17.1 (MIT), unmodified dist/pdf-lib.min.js from npm
  locale/en-US/         Fluent strings
CHANGELOG.md            What changed in each version
docs/images/            Screenshots for the README, and the preview image for GitHub
scripts/build.mjs       Builds the .xpi and update.json into build/
scripts/release.mjs     Bumps the version, tags and pushes a release
```

The plugin is plain JavaScript with no bundler. Its one dependency, pdf-lib, is vendored as a single file and only loaded when you export a PDF.

## Development setup

You need Zotero 7 or later, Node.js 18 or later, and `zip`.

1. Clone the repository.
2. Build the plugin:
   ```
   npm run build
   ```
   This writes `build/zotero-paper-buddy-<version>.xpi`.
3. Install that file in Zotero through **Tools › Plugins › gear icon › Install Plugin From File…**.
4. After changing code, build again, install over the old version and restart Zotero. Open PDF tabs keep old popup styles until Zotero restarts.

Tips for faster iteration:

- Use a separate Zotero profile for testing (start Zotero with `-P`), so you don't mix test annotations into your library.
- Plugin errors are logged to **Help › Debug Output Logging** and the Error Console.
- **Tools › Developer › Run JavaScript** lets you inspect `Zotero.PaperBuddy` while Zotero is running.

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Keep each pull request to one change, and describe what you tested in Zotero (version, provider, what you clicked).
3. Run `npm run check` before pushing. CI runs the same check and a build on every pull request.
4. If people using the plugin will notice the change, add a line under "Unreleased" in `CHANGELOG.md`.
5. Don't change the version in `addon/manifest.json`. That happens when a release is made.

Please match the existing code style: tabs for indentation, double quotes, and short comments only where the code isn't obvious.

## Releasing (maintainers)

Every release is delivered to all users automatically. Installed copies check the `update_url` in `addon/manifest.json`, which points at the `update.json` attached to the latest GitHub release.

1. Make sure `main` is clean and has everything you want to ship.
2. Run one of:
   ```
   npm run release -- patch    # 0.6.2 -> 0.6.3, fixes
   npm run release -- minor    # 0.6.2 -> 0.7.0, new features
   npm run release -- major    # 0.6.2 -> 1.0.0
   ```
   This bumps `version` in `addon/manifest.json`, puts the version and date on the "Unreleased" part of `CHANGELOG.md`, runs the checks, commits "Release vX.Y.Z", tags `vX.Y.Z` and pushes both. Add `--no-push` to only commit and tag locally.
3. The Release workflow checks that the tag matches the manifest, builds the `.xpi` and `update.json`, writes release notes from the commit messages since the last release, and publishes the release.

Zotero installs the update within about a day, or right away through **Settings › Paper Buddy › Check for updates**.

Never change the plugin ID in `manifest.json`. Zotero uses it to match updates to installed copies.
