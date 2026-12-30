/**
 * UncleComp Engine — symbol identity.
 *
 * A symbol's UUID lives in the comp's `comment` field so it survives being
 * packaged and imported into another project (ARCHITECTURE.md §5.1).
 * Validated by spike/02_package_and_reimport.jsx.
 */

import {
  EngineResult,
  formatTag,
  parseNestedMark,
  parseTag,
  stripTag,
  SymbolTag,
  SymbolInstanceInfo,
} from "../../../shared/unclecomp-types";

/** RFC4122 v4, ES3-safe (no crypto in ExtendScript). */
export const generateSymbolId = (): string => {
  var hex = "0123456789abcdef";
  var s = "";
  for (var i = 0; i < 32; i++) {
    if (i === 8 || i === 12 || i === 16 || i === 20) s += "-";
    if (i === 12) {
      s += "4";
      continue;
    }
    if (i === 16) {
      s += hex.charAt((Math.floor(Math.random() * 16) & 0x3) | 0x8);
      continue;
    }
    s += hex.charAt(Math.floor(Math.random() * 16));
  }
  return s;
};

export const readSymbolTag = (item: Item): SymbolTag | null => {
  return parseTag(item.comment);
};

export const writeSymbolTag = (
  item: Item,
  symbolId: string,
  version: number
): void => {
  item.comment = formatTag(symbolId, version);
};

/** Every symbolId some comp in the open project carries, nested copies included. */
export const symbolIdsPresent = (): { [symbolId: string]: boolean } => {
  var present: { [symbolId: string]: boolean } = {};
  var proj = app.project;
  for (var i = 1; i <= proj.numItems; i++) {
    var it = proj.item(i);
    if (!(it instanceof CompItem)) continue;
    var tag = parseTag(it.comment);
    if (tag) present[tag.symbolId] = true;
  }
  return present;
};

/**
 * The symbol whose internals `item` is part of, or "" when it stands on its own
 * in this project.
 *
 * A package carries copies of every symbol its comp uses, so importing "Lower
 * Third" also brings in its own copy of "Logo". That copy belongs to Lower
 * Third: it is replaced when Lower Third updates, and treating it as an
 * instance of Logo is what made a standalone Logo import look like a duplicate,
 * raised Logo badges nobody asked for, and let a Logo update rewrite — or
 * delete footage out from under — Lower Third's internals.
 *
 * Two signals, so imports made before the mark existed are still recognised:
 * - the `UNCLECOMP-IN:<owner>` mark written at import (survives the user
 *   reorganising the Project panel) — honoured only while the owner is still in
 *   the project, so a copy pulled out and kept on its own isn't hidden forever;
 * - its folders: a nested copy sits in its *own* tagged folder (from the
 *   owner's master), which sits inside the owner's import folder. A comp lying
 *   directly in another symbol's folder is not a copy — AE files new comps in
 *   whichever folder is selected, so that is just where the user made it, and
 *   reading it as nested hid freshly added symbols from their own master.
 *
 * In a symbol's *master*, the symbols it uses were imported on their own, so
 * they are not nested there and stay updatable — which is how an author pulls a
 * newer Logo into Lower Third before republishing it.
 */
export const enclosingSymbol = (
  item: Item,
  ownId: string,
  present: { [symbolId: string]: boolean }
): string => {
  var owner = parseNestedMark(item.comment);
  if (owner && owner !== ownId && present[owner]) return owner;

  // A tagged folder is its own symbol's folder; a comp still has to be found
  // inside one before a differently tagged ancestor means anything.
  var inOwnFolder = item instanceof FolderItem;
  var rootId = app.project.rootFolder.id;
  var folder = item.parentFolder;
  while (folder && folder.id !== rootId) {
    var tag = parseTag(folder.comment);
    if (tag) {
      if (tag.symbolId === ownId) {
        inOwnFolder = true;
      } else {
        return inOwnFolder ? tag.symbolId : "";
      }
    }
    folder = folder.parentFolder;
  }
  return "";
};

/**
 * Every comp claiming a given symbolId. Normally one — more than one means the
 * user duplicated the comp, because AE copies `comment` along with it. Copies
 * nested inside another symbol don't claim anything (see enclosingSymbol).
 */
export const findSymbolComps = (symbolId: string): CompItem[] => {
  var found: CompItem[] = [];
  var present = symbolIdsPresent();
  var proj = app.project;
  for (var i = 1; i <= proj.numItems; i++) {
    var it = proj.item(i);
    if (it instanceof CompItem) {
      var tag = parseTag(it.comment);
      if (!tag || tag.symbolId !== symbolId) continue;
      if (enclosingSymbol(it, symbolId, present)) continue;
      found.push(it);
    }
  }
  return found;
};

/** Find the comp carrying a given symbolId in the open project. */
export const findSymbolComp = (symbolId: string): CompItem | null => {
  var comps = findSymbolComps(symbolId);
  return comps.length > 0 ? comps[0] : null;
};

/**
 * Guard against acting on a duplicated symbol — returns the problem, or "" when
 * exactly one comp claims the id.
 *
 * A symbolId names a single *definition*, and publish, sync and cleanup all
 * assume that. Resolving a tie by taking the first match in project scan order
 * is a coin flip with real consequences: publishing would package whichever copy
 * happened to be found (possibly a scratch duplicate, shipped to the whole team),
 * and syncing would repoint and retire one copy while layers using the other
 * silently keep the old version. So ambiguity is refused, never guessed.
 */
export const duplicateClaimError = (symbolId: string): string => {
  var comps = findSymbolComps(symbolId);
  if (comps.length < 2) return "";

  var names: string[] = [];
  for (var i = 0; i < comps.length; i++) names.push('"' + comps[i].name + '"');
  return (
    comps.length +
    " comps in this project claim this symbol (" +
    names.join(", ") +
    "). Duplicating a comp copies its UncleComp identity too. Detach the copy that " +
    "should not be the symbol, then try again."
  );
};

/**
 * Resolve a duplicate: keep the comp the user picked as the symbol, and strip
 * the UncleComp identity from every *other* comp claiming the same `symbolId`,
 * leaving them as ordinary comps.
 *
 * The user names the survivor, so there is no original to guess at — `keepItemId`
 * is addressed by item id rather than name because the whole point of a duplicate
 * is that the comps look alike, and names are exactly what cannot be trusted to
 * tell them apart. If the chosen comp is no longer present (deleted between the
 * scan and the click) we detach nothing and report it: detaching the rest would
 * otherwise strip the symbol's last tag, leaving no comp to receive updates.
 */
export const keepSymbolComp = (
  symbolId: string,
  keepItemId: number
): EngineResult => {
  app.beginUndoGroup("UncleComp: resolve duplicated symbol");
  try {
    var comps = findSymbolComps(symbolId);

    var keep: CompItem | null = null;
    for (var i = 0; i < comps.length; i++) {
      if (comps[i].id === keepItemId) keep = comps[i];
    }
    if (!keep) {
      return {
        ok: false,
        error: "That comp is no longer in this project — rescan and choose again.",
      };
    }

    var detached: string[] = [];
    for (var k = 0; k < comps.length; k++) {
      if (comps[k].id === keep.id) continue;
      comps[k].comment = stripTag(comps[k].comment);
      detached.push(comps[k].name);
    }
    return { ok: true, data: { detached: detached, kept: keep.name } };
  } catch (e) {
    return { ok: false, error: (e as any).toString() };
  } finally {
    app.endUndoGroup();
  }
};

/**
 * Every linked symbol in the open project. This is the authoritative answer —
 * the registry is only a cache, so lost registry data is always recoverable.
 * Copies nested inside another symbol are part of that symbol, not instances.
 */
export const listSymbolInstances = (): SymbolInstanceInfo[] => {
  var out: SymbolInstanceInfo[] = [];
  var present = symbolIdsPresent();
  var proj = app.project;
  for (var i = 1; i <= proj.numItems; i++) {
    var it = proj.item(i);
    if (it instanceof CompItem) {
      var tag = parseTag(it.comment);
      if (tag && !enclosingSymbol(it, tag.symbolId, present)) {
        out.push({
          symbolId: tag.symbolId,
          version: tag.version,
          compName: it.name,
          itemId: it.id,
        });
      }
    }
  }
  return out;
};

/** Absolute path of the open project, or "" when it has never been saved. */
export const getProjectPath = (): string => {
  return app.project.file ? app.project.file.fsName : "";
};
