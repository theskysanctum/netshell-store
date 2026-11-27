# packages

Zips the store installs instead of downloading from a publisher. A catalog entry names one with
`"package": "<file>"`, and the store fetches it from this folder at install time — the same shape
GridShell used for Dolphin in `gridshell-store/store-catalog/packages`.

This is for emulators with no Windows build the store can fetch: xemu publishes source builds, so
its zip lives here.

The repo named in `catalog.json` (`packages.repo`, `packages.ref`, `packages.path`) is the only
source. A public repo is fetched from the raw host; a private one goes through the API, so paste a
GitHub token into the store first.
