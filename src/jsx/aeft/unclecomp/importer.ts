/**
 * UncleComp Engine — importing a packaged symbol (ARCHITECTURE.md §6.3).
 *
 * Packages are single-comp .aep files with the identity already baked into the
 * comp's comment, so an import is self-describing: we read the UUID back out
 * rather than trusting anything about the destination project.
 */

import {
  EngineResult,
  formatNestedMark,
  formatTag,
  parseNestedMark,
  parseTag,
  stripNestedMark,
} from "../../../shared/unclecomp-types";

var UNCLECOMP_BIN = "UncleComp";

/** A package import: the symbol's comp, plus every item the import created. */
export interface ImportedPackage {
  comp: CompItem;
  items: Item[];
}

/**
 * Namespaced bin so imported symbols never collide with the user's own items.
 *
 * Only a bin at the top of the project counts. Every package carries its
 * master's own UncleComp bin (holding the symbols it uses), so after importing
 * a symbol that uses another one there is a second "UncleComp" folder *inside*
 * that symbol's import. Taking it would file later imports inside another
 * symbol — where they look like its internals and are swept away when it updates.
 */
const ensureUncleCompBin = (): FolderItem => {
  var proj = app.project;
  var root = proj.rootFolder;
  for (var i = 1; i <= root.numItems; i++) {
    var it = root.item(i);
    if (it instanceof FolderItem && it.name === UNCLECOMP_BIN) return it;
  }
  return proj.items.addFolder(UNCLECOMP_BIN); // created at the root
};

/**
 * The comp the user is working in, or null when none is focused. Captured
 * *before* the import runs: importing changes the Project-panel selection, and
 * `activeItem` follows it — reading afterwards could return the wrong comp.
 */
const captureActiveComp = (): CompItem | null => {
  var active = app.project.activeItem;
  return active instanceof CompItem ? active : null;
};

const snapshotItemIds = (): { [id: number]: boolean } => {
  var ids: { [id: number]: boolean } = {};
  var proj = app.project;
  for (var i = 1; i <= proj.numItems; i++) ids[proj.item(i).id] = true;
  return ids;
};

/**
 * Import a package and return its comp *and* everything else it dragged in.
 *
 * The full item list matters: a package carries the symbol's precomps, footage
 * and solids, and an update has to be able to retire exactly that set later
 * rather than orphaning it (see cleanup.ts).
 *
 * We diff item IDs across the import rather than searching by tag alone: during a
 * sync the *old* comp carries the same symbolId, so tag matching on its own would
 * happily return the stale comp we are trying to replace.
 */
export const importSymbolPackage = (
  packagePath: string,
  expectSymbolId?: string
): ImportedPackage | null => {
  var file = new File(packagePath);
  if (!file.exists) return null;

  var before = snapshotItemIds();
  app.project.importFile(new ImportOptions(file));

  var proj = app.project;
  var items: Item[] = [];
  var tagged: CompItem[] = [];
  var comp: CompItem | null = null;

  for (var i = 1; i <= proj.numItems; i++) {
    var it = proj.item(i);
    if (before[it.id]) continue; // pre-existing, not from this import
    items.push(it);
    if (!(it instanceof CompItem)) continue;
    var tag = parseTag(it.comment);
    if (!tag) continue;
    tagged.push(it);
    // A package nested in another symbol's master can still carry a mark from
    // there — the comp being imported is never nested in its own package.
    if (!comp && (!expectSymbolId || tag.symbolId === expectSymbolId) && !parseNestedMark(it.comment)) {
      comp = it;
    }
  }

  // A package whose comp is tagged differently from what the manifest expects is
  // only usable when it holds a single symbol. With nested symbols in it,
  // picking "any tagged comp" would import a nested copy as if it were the symbol.
  if (!comp && tagged.length === 1) comp = tagged[0];
  if (!comp) return null;

  markNestedCopies(comp, tagged);
  return { comp: comp, items: items };
};

/**
 * Mark every other symbol comp the package brought in as part of `comp`'s
 * internals (see enclosingSymbol in identity.ts). Copies already marked — a
 * symbol inside a symbol inside this one — keep their nearer owner.
 */
const markNestedCopies = (comp: CompItem, tagged: CompItem[]): void => {
  var main = parseTag(comp.comment);
  if (!main) return;
  if (parseNestedMark(comp.comment)) comp.comment = stripNestedMark(comp.comment);
  for (var i = 0; i < tagged.length; i++) {
    var copy = tagged[i];
    if (copy.id === comp.id || parseNestedMark(copy.comment)) continue;
    copy.comment = copy.comment + " " + formatNestedMark(main.symbolId);
  }
};

/**
 * Park an import in its own tagged folder under the UncleComp bin.
 *
 * The folder tag is what lets a later update find and retire precisely this
 * version's items — the comp's own tag only identifies the comp. Only the
 * import's top-level items are moved, so the package's internal folder structure
 * survives intact.
 */
export const organiseImport = (
  imported: ImportedPackage,
  symbolId: string,
  version: number,
  folderName: string
): FolderItem => {
  var fromImport: { [id: number]: boolean } = {};
  for (var i = 0; i < imported.items.length; i++) {
    fromImport[imported.items[i].id] = true;
  }

  // Rename AE's own import folder rather than nesting inside it — wrapping would
  // just push the stale "package.aep" name one level down instead of removing it.
  var container: FolderItem | null = null;
  for (var j = 0; j < imported.items.length; j++) {
    var candidate = imported.items[j];
    if (!(candidate instanceof FolderItem)) continue;
    var candidateParent = candidate.parentFolder;
    if (candidateParent && fromImport[candidateParent.id]) continue; // nested
    container = candidate;
    break;
  }

  if (container) {
    container.name = folderName;
  } else {
    container = app.project.items.addFolder(folderName); // package had no folder
  }
  container.parentFolder = ensureUncleCompBin();
  container.comment = formatTag(symbolId, version);

  for (var k = 0; k < imported.items.length; k++) {
    var item = imported.items[k];
    if (item.id === container.id) continue;
    var parent = item.parentFolder;
    if (parent && fromImport[parent.id]) continue; // already nested in the import
    item.parentFolder = container;
  }

  return container;
};

/** Panel-facing import: bring a symbol into the open project for the first time. */
export const importSymbol = (
  packagePath: string,
  symbolId: string
): EngineResult => {
  app.beginUndoGroup("UncleComp: import symbol");
  try {
    // Where the user is working — resolved before the import touches selection.
    var target = captureActiveComp();

    var imported = importSymbolPackage(packagePath, symbolId);
    if (!imported) {
      return { ok: false, error: "No tagged comp found in package: " + packagePath };
    }
    var comp = imported.comp;
    var tag = parseTag(comp.comment);
    organiseImport(imported, symbolId, tag ? tag.version : 0, comp.name);

    // Drop the symbol straight into the comp the user was focused in: layer at
    // the top of the stack, starting at the playhead — importing is a "place it
    // here" gesture, and here means where the user is parked in time. With no
    // comp focused, the import simply lands in the UncleComp bin as before.
    if (target) {
      var layer = target.layers.add(comp);
      layer.startTime = target.time;
    }

    return {
      ok: true,
      data: {
        symbolId: tag ? tag.symbolId : symbolId,
        version: tag ? tag.version : 0,
        compName: comp.name,
        itemId: comp.id,
        placedIn: target ? target.name : "",
      },
    };
  } catch (e) {
    return { ok: false, error: (e as any).toString() };
  } finally {
    app.endUndoGroup();
  }
};
