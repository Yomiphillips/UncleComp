# Changelog

All notable changes to UncleComp are listed here.

## [Unreleased]

### Changed
- **Adding a comp to the library no longer touches your project.** The comp and
  everything it uses are copied into the library, and that copy becomes the
  symbol's master. The project you added it from stays as it was.
- **Footage is collected into the library.** A symbol's footage is copied into
  its library folder, so everyone on the team can reach it. Footage you import
  into a master later is collected the next time you publish.
- **Edit opens the symbol's master in the library.**
- **Deleting a symbol keeps its footage**, so projects that already use it don't
  go offline.
- Shorter tooltips.

### Added
- **Publish from a newer After Effects.** Open a symbol's master with Edit, even
  one made in an older AE version, and publish as usual. It's still the next
  version of the same symbol, now saved in your current AE.
- Footage that's missing, and so can't be collected, is listed after adding or
  publishing.
- UncleComp now stops you adding the same comp twice, or adding a linked copy of
  a library symbol. Use Edit to change the symbol instead.

### Fixed
- **Symbols inside other symbols.** A symbol's copy inside another symbol no
  longer counts as a separate instance. That stops:
  - false duplicate warnings when you also import that symbol on its own;
  - update badges for symbols you never imported;
  - updates that changed, or removed footage from, the other symbol's contents.
- **Publishing from a master on macOS.** Opening a symbol's master with Edit
  now shows the Publish button. Before, the panel could fail to recognise the
  master when the library was on a shared or cloud drive, and treated it as a
  linked copy.
- **New symbols made inside an imported symbol's folder** can now be published
  from their master. Before, UncleComp mistook them for part of that symbol.
- Updating a symbol no longer deletes comps you made inside its folder.
- New imports no longer get filed inside another symbol's folder.
- Footage that's already in the library is no longer copied again when you
  publish.

### Upgrading
- Symbols published with earlier builds move into the library the next time you
  publish them. The project they came from then shows that symbol as one version
  behind.

### Known limitations
- A symbol published from a newer After Effects can't be opened or imported in
  older versions.
- If your project has unsaved changes, it's saved before the copy is made.
- Proxies and fonts aren't collected.
- A symbol used inside another one doesn't update by itself. Open the outer
  symbol's master, update the inner one there, then publish.
