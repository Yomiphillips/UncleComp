/**
 * UncleComp Engine — publishing (ARCHITECTURE.md §6.1).
 *
 * A symbol's master lives in the library, never in the project it came from.
 * Adding a comp copies it out: the session is Save-As'ed into the library, and
 * only that copy is reduced, has its footage collected and gets the identity
 * tag. The user's working project is never tagged, relinked or reduced, and the
 * panel reopens it afterwards (`reopenProject`).
 *
 * Republishing happens in that library master (`bumpSymbol` + `packageSymbol`),
 * which is where "Edit Symbol" takes the author.
 */

import { EngineResult, parseTag, SelectedCompInfo } from "../../../shared/unclecomp-types";
import { duplicateClaimError, findSymbolComp, writeSymbolTag, getProjectPath } from "./identity";
import { collectInto } from "./collect";

/** Slash- and case-insensitive path equality (Windows shares). */
const samePath = (a: string, b: string): boolean =>
  a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();

/**
 * Same last `count` path segments. A library master always ends in
 * `symbols/<uuid>/master.aep`, and the uuid makes that tail unique — so this
 * still recognises the master when the panel and After Effects spell the rest
 * of its path differently (symlinked or mounted volumes on macOS).
 */
const sameTail = (a: string, b: string, count: number): boolean => {
  var pa = a.replace(/\\/g, "/").toLowerCase().split("/");
  var pb = b.replace(/\\/g, "/").toLowerCase().split("/");
  if (pa.length < count || pb.length < count) return false;
  for (var i = 1; i <= count; i++) {
    if (pa[pa.length - i] !== pb[pb.length - i]) return false;
  }
  return true;
};

/**
 * Every comp the user has selected (else the active comp), as stable item ids.
 *
 * Multi-publish must capture its targets *before* the first publish: each one
 * bounces the session (Save-As into the library, then reopen), which destroys
 * the selection. Item ids are stored in the project file, so they survive every
 * bounce and let each subsequent publish address its comp exactly. The tag rides
 * along so the panel can tell a new comp from one that is already a symbol.
 */
export const listSelectedComps = (): SelectedCompInfo[] => {
  var out: SelectedCompInfo[] = [];
  var sel = app.project.selection;
  for (var i = 0; i < sel.length; i++) {
    var it = sel[i];
    if (it instanceof CompItem) {
      out.push({ itemId: it.id, name: it.name, tag: parseTag(it.comment) });
    }
  }
  if (out.length === 0) {
    var active = app.project.activeItem;
    if (active && active instanceof CompItem) {
      out.push({ itemId: active.id, name: active.name, tag: parseTag(active.comment) });
    }
  }
  return out;
};

/** What the Core Service records about a freshly stamped symbol comp. */
const describe = (comp: CompItem, symbolId: string, version: number, isNew: boolean): any => ({
  symbolId: symbolId,
  version: version,
  itemId: comp.id, // lets a later scan tell this comp from a duplicate
  name: comp.name,
  width: comp.width,
  height: comp.height,
  duration: comp.duration,
  frameRate: comp.frameRate,
  sourceProject: getProjectPath(),
  isNew: isNew,
});

/**
 * Copy a comp out of the open project into the library, where the copy becomes
 * the symbol's master. The working project is left exactly as it was.
 *
 * Save-As moves the session onto `masterPath` *first*, so every mutation after
 * it — reduce, footage relinks, the identity tag — lands in the copy. The
 * session is left on the master so the panel can render previews from it; the
 * panel then calls `reopenProject` to put the user back in their own project,
 * on success or failure alike.
 *
 * `symbolId`/`version` are chosen by the Core Service: a fresh id at v1 for a
 * new symbol, or an existing id at the next version when a symbol whose master
 * still lived in a working project moves into the library.
 */
export const adoptComp = (
  itemId: number,
  symbolId: string,
  version: number,
  masterPath: string,
  footageDirPath: string,
  libraryRoot: string
): EngineResult => {
  var workingPath = "";
  try {
    var found = app.project.itemByID(itemId);
    if (!found || !(found instanceof CompItem)) {
      return { ok: false, error: "That comp is no longer in this project." };
    }
    var comp = found as CompItem;
    if (!app.project.file) {
      return { ok: false, error: "Save your project before adding it to the library." };
    }
    workingPath = app.project.file.fsName;

    // Moving an existing symbol in: refuse while two comps claim it, or the copy
    // that becomes the master would be picked by scan order (see identity.ts).
    var tag = parseTag(comp.comment);
    if (tag && tag.symbolId === symbolId) {
      var ambiguous = duplicateClaimError(symbolId);
      if (ambiguous) return { ok: false, error: ambiguous };
    }

    // The copy is taken from what is on screen, but the working project is
    // reopened from disk afterwards — so unsaved edits would vanish in the
    // bounce. Save the user's own work first (and only that: nothing UncleComp
    // does below reaches this file). `dirty` is checked when AE exposes it;
    // otherwise saving is the safe default.
    var savedWorking = false;
    if ((app.project as any).dirty !== false) {
      app.project.save();
      savedWorking = true;
    }

    app.project.save(new File(masterPath)); // the session is now the master copy

    app.project.reduceProject([comp]);
    // The symbol's comp goes to the top of its master. In the working project
    // it may have been made inside an imported symbol's folder (AE files new
    // comps in the selected folder); left there, updating that symbol in the
    // master would treat the folder — and this comp — as its to retire.
    comp.parentFolder = app.project.rootFolder;
    var collected = collectInto(footageDirPath, libraryRoot);
    writeSymbolTag(comp, symbolId, version);
    app.project.save();

    var data = describe(comp, symbolId, version, version === 1);
    data.workingProject = workingPath;
    data.savedWorking = savedWorking;
    data.collected = collected;
    return { ok: true, data: data };
  } catch (e) {
    return { ok: false, error: (e as any).toString(), data: { workingProject: workingPath } };
  }
};

/**
 * Bump an existing symbol's version in its master — the "Publish update" path,
 * run in the library master that "Edit Symbol" opened.
 *
 * The tag MUST be durable before packaging: packageSymbol Save-As'es the
 * session elsewhere and then reopens this project from disk, so an in-memory
 * tag would be lost in that bounce and the symbol could never reach the next
 * version.
 */
export const bumpSymbol = (symbolId: string): EngineResult => {
  app.beginUndoGroup("UncleComp: publish update");
  try {
    var comp = findSymbolComp(symbolId);
    if (!comp) {
      return {
        ok: false,
        error: "That symbol's comp isn't in this project — open its master to publish an update.",
      };
    }
    if (!app.project.file) {
      return { ok: false, error: "Save the master project before publishing." };
    }

    // Never publish while two comps claim the id: the "right" one would be
    // picked by scan order, so a scratch duplicate could be packaged and shipped.
    var ambiguous = duplicateClaimError(symbolId);
    if (ambiguous) return { ok: false, error: ambiguous };

    var existing = parseTag(comp.comment);
    var version = existing ? existing.version + 1 : 1;
    writeSymbolTag(comp, symbolId, version);
    app.project.save();

    return { ok: true, data: describe(comp, symbolId, version, false) };
  } catch (e) {
    return { ok: false, error: (e as any).toString() };
  } finally {
    app.endUndoGroup();
  }
};

/**
 * Write a single-comp package .aep for a symbol from its open master.
 *
 * `reduceProject()` mutates the open project, so the only way to do this from
 * inside a session is: Save-As to the package path, reduce, save, then re-open
 * the master. The master on disk is never modified — authors can keep scratch
 * comps in it without shipping them.
 * (v2 moves this into an isolated process — ARCHITECTURE.md §6.1.)
 */
export const packageSymbol = (symbolId: string, destPath: string): EngineResult => {
  try {
    var comp = findSymbolComp(symbolId);
    if (!comp) return { ok: false, error: "Symbol not found in this project." };

    var originalFile = app.project.file;
    if (!originalFile) {
      return { ok: false, error: "Save the master project before publishing." };
    }
    var originalPath = originalFile.fsName;

    app.project.save(new File(destPath));
    app.project.reduceProject([comp]);
    app.project.save();

    app.open(new File(originalPath)); // restore the master session

    return { ok: true, data: { packagePath: destPath, sourceProject: originalPath } };
  } catch (e) {
    return { ok: false, error: (e as any).toString() };
  }
};

/**
 * Save the open session to `destPath`. How a master that After Effects opened
 * by converting it from an older version — a session with no file — is written
 * back over itself, in this version's format, before it is published.
 */
export const saveProjectAs = (destPath: string): EngineResult => {
  try {
    app.project.save(new File(destPath));
    return { ok: true, data: { path: getProjectPath() } };
  } catch (e) {
    return { ok: false, error: (e as any).toString() };
  }
};

/** Save the open project in place. */
export const saveProject = (): EngineResult => {
  try {
    if (!app.project.file) return { ok: false, error: "The project has never been saved." };
    app.project.save();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as any).toString() };
  }
};

/**
 * Put the user back in their own project after `adoptComp`.
 *
 * Unsaved changes are discarded only when the open project is `scratchPath` —
 * the library master this flow just created and saved, whose only unsaved
 * changes are the preview render's temporary wrapper. Any other project gets
 * AE's normal save prompt rather than being silently thrown away. When the
 * user's project is already open (the copy never started) nothing happens.
 */
export const reopenProject = (projectPath: string, scratchPath: string): EngineResult => {
  try {
    var current = app.project.file ? app.project.file.fsName : "";
    if (current && samePath(current, projectPath)) {
      return { ok: true, data: { reopened: false } };
    }
    var file = new File(projectPath);
    if (!file.exists) return { ok: false, error: "Couldn't find " + projectPath + " to reopen it." };

    var discard =
      current !== "" && (samePath(current, scratchPath) || sameTail(current, scratchPath, 3));
    var closed = app.project.close(
      discard ? CloseOptions.DO_NOT_SAVE_CHANGES : CloseOptions.PROMPT_TO_SAVE_CHANGES
    );
    if (!closed) return { ok: false, error: "Reopening " + projectPath + " was cancelled." };
    app.open(file);
    return { ok: true, data: { reopened: true } };
  } catch (e) {
    return { ok: false, error: (e as any).toString() };
  }
};
