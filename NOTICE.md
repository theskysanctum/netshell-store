# NOTICE

This repository's own code is licensed under the MIT License; see `LICENSE`.

Some of what is committed here is third-party work under its own terms, and the
MIT License does not apply to it:

- `packages/xemu.zip` is a build of xemu (<https://xemu.app>), which is released
  under the GNU General Public License, version 2. Its license and copyright
  notices travel with the build inside the zip. If you redistribute that zip,
  the GPL's terms apply to it, including keeping its notices intact and making
  the corresponding source available.
- `fonts/Exo2.ttf` is Exo 2, licensed under the SIL Open Font License 1.1; the
  license text sits beside it in `fonts/Exo2.LICENSE.txt`.

Everything else — the Electron app (`main.js`, `preload.js`, `renderer.js`,
`store.js`, `paths.js`, `index.html`, `styles.css`), `catalog.json`, the icons
and the vendored `vendor/netshell-core` — is MIT, on the same terms as `LICENSE`.

`catalog.json` entries are addresses, not copies: the emulators and tools it
names are downloaded from their own publishers at install time and are never
redistributed in this repository.
