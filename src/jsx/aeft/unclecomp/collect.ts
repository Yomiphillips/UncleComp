/**
 * UncleComp Engine — collecting footage into the library (ARCHITECTURE.md §6.1).
 *
 * A symbol's footage has to live in the library, not in whichever project
 * folder it happened to be imported from: teammates can't reach someone else's
 * desktop, and a master that leans on files outside the library isn't a single
 * source of truth. So every file-backed footage item in the open project whose
 * file is outside the library is copied into the symbol's `footage/` folder and
 * relinked to the copy.
 *
 * Footage already in the library stays put. That is mostly a symbol used inside
 * this one: its footage is in its own `footage/` (which delete keeps), and
 * copying it here would duplicate it again on every publish after it updates.
 *
 * This always runs on a project that lives in the library (the master, or the
 * copy that is about to become it), never on the user's working project, whose
 * footage must stay exactly where it was.
 *
 * Collected files are never overwritten. A consumer still on v1 points at the
 * files v1 collected; overwriting one in place would change their timeline
 * without them pressing Update (§7). A clashing name gets a numbered sibling.
 */

import { CollectReport, EngineResult } from "../../../shared/unclecomp-types";

/** Formats AE imports as numbered image sequences when the footage isn't a still. */
var SEQUENCE_EXT = /\.(png|jpe?g|tiff?|exr|dpx|tga|psd|bmp|cin|hdr|sgi|rgb|iff|dng|webp)$/i;

/** Dynamic Link footage: copying the project file alone would break the link. */
var LINKED_PROJECT_EXT = /\.(prproj|aep|aepx)$/i;

/** Slash- and case-insensitive containment check (Windows shares, macOS volumes). */
const isInside = (childPath: string, folderPath: string): boolean => {
  if (!folderPath) return false; // "/" would contain every macOS path
  var c = childPath.replace(/\\/g, "/").toLowerCase();
  var f = folderPath.replace(/\\/g, "/").toLowerCase();
  if (f.charAt(f.length - 1) !== "/") f += "/";
  return c.indexOf(f) === 0;
};

/**
 * A name in `folder` that nothing is using yet: `name`, else `stem_1.ext`, ...
 * Works on URI-encoded names (`File.name`) so names containing `%` or spaces
 * round-trip through the File constructor intact.
 */
const freeName = (folder: Folder, name: string): string => {
  var dot = name.lastIndexOf(".");
  var stem = dot > 0 ? name.substring(0, dot) : name;
  var ext = dot > 0 ? name.substring(dot) : "";
  var candidate = name;
  var n = 1;
  while (
    new File(folder.absoluteURI + "/" + candidate).exists ||
    new Folder(folder.absoluteURI + "/" + candidate).exists
  ) {
    candidate = stem + "_" + n + ext;
    n++;
  }
  return candidate;
};

/** Every frame of the numbered sequence `first` belongs to, in folder order. */
const sequenceFrames = (first: File): File[] => {
  var m = first.name.match(/^(.*?)(\d+)(\.[^.]+)$/);
  if (!m) return [first];
  var prefix = m[1];
  var ext = m[3].toLowerCase();
  var entries = first.parent.getFiles();
  var frames: File[] = [];
  for (var i = 0; i < entries.length; i++) {
    var f = entries[i];
    if (!(f instanceof File)) continue;
    var name = f.name;
    if (name.length <= prefix.length + ext.length) continue;
    if (name.indexOf(prefix) !== 0) continue;
    if (name.substring(name.length - ext.length).toLowerCase() !== ext) continue;
    if (!/^\d+$/.test(name.substring(prefix.length, name.length - ext.length))) continue;
    frames.push(f);
  }
  return frames.length ? frames : [first];
};

/** Interpretation settings to carry across a relink, in the order they must be set. */
var SOURCE_SETTINGS = [
  "alphaMode",
  "premulColor",
  "invertAlpha",
  "fieldSeparationType",
  "highQualityFieldSeparation",
  "removePulldown",
  "loop",
  "conformFrameRate",
];

/**
 * Snapshot what the user set in Interpret Footage, plus the item's name —
 * expressions can address footage by name (`footage("logo.png")`), and a
 * relink to a renamed copy would otherwise rename the item and break them.
 * Each read is guarded: not every setting applies to every kind of footage.
 */
const captureInterpretation = (item: FootageItem): { [key: string]: any } => {
  var saved: { [key: string]: any } = {};
  var source = item.mainSource as any;
  for (var i = 0; i < SOURCE_SETTINGS.length; i++) {
    try {
      saved[SOURCE_SETTINGS[i]] = source[SOURCE_SETTINGS[i]];
    } catch (e) {
      /* not applicable to this footage */
    }
  }
  try {
    saved.pixelAspect = item.pixelAspect;
  } catch (e) {
    /* not applicable */
  }
  saved.name = item.name;
  return saved;
};

const restoreInterpretation = (item: FootageItem, saved: { [key: string]: any }): void => {
  var source = item.mainSource as any;
  for (var i = 0; i < SOURCE_SETTINGS.length; i++) {
    var key = SOURCE_SETTINGS[i];
    if (!(key in saved)) continue;
    try {
      if (source[key] !== saved[key]) source[key] = saved[key];
    } catch (e) {
      /* the new source doesn't take this setting — keep AE's value */
    }
  }
  try {
    if ("pixelAspect" in saved && item.pixelAspect !== saved.pixelAspect) {
      item.pixelAspect = saved.pixelAspect;
    }
  } catch (e) {
    /* keep AE's value */
  }
  if (item.name !== saved.name) item.name = saved.name;
};

/**
 * Copy every file-backed footage item outside `libraryRoot` into
 * `footageDirPath` and relink it there. No undo group of its own — callers
 * decide (see below).
 */
export const collectInto = (footageDirPath: string, libraryRoot: string): CollectReport => {
  var report: CollectReport = { copied: 0, alreadyCollected: 0, missing: [], failed: [] };
  var dest = new Folder(footageDirPath);
  if (!dest.exists && !dest.create()) {
    report.failed.push("Could not create " + footageDirPath);
    return report;
  }

  // The same file imported twice is still one file — copy it once and point
  // both items at that copy, rather than collecting logo.png and logo_1.png.
  var copiedTo: { [sourceKey: string]: File } = {};
  var proj = app.project;

  for (var i = 1; i <= proj.numItems; i++) {
    var it = proj.item(i);
    if (!(it instanceof FootageItem)) continue;
    if (!(it.mainSource instanceof FileSource)) continue; // solids, placeholders

    if (it.footageMissing) {
      var lost = (it.mainSource as FileSource).missingFootagePath;
      report.missing.push(it.name + (lost ? " (" + lost + ")" : ""));
      continue;
    }

    var src = it.file;
    if (!src) continue;
    if (isInside(src.fsName, libraryRoot) || isInside(src.fsName, dest.fsName)) {
      report.alreadyCollected++;
      continue;
    }
    if (LINKED_PROJECT_EXT.test(src.name)) {
      report.failed.push(it.name + ": Dynamic Link footage can't be collected");
      continue;
    }

    var isSequence = !it.mainSource.isStill && SEQUENCE_EXT.test(src.name);
    var key = src.fsName.toLowerCase();

    try {
      var target = copiedTo[key];
      if (!target) {
        if (isSequence) {
          // A sequence gets its own folder so its frames never mix with other
          // footage, and frame names stay exactly what AE numbered them by.
          var stem = src.name.replace(/[-_. ]*\d+\.[^.]+$/, "") || "sequence";
          var seqFolder = new Folder(dest.absoluteURI + "/" + freeName(dest, stem));
          if (!seqFolder.create()) throw new Error("could not create " + seqFolder.fsName);
          var frames = sequenceFrames(src);
          for (var f = 0; f < frames.length; f++) {
            var frameCopy = new File(seqFolder.absoluteURI + "/" + frames[f].name);
            if (!frames[f].copy(frameCopy.absoluteURI)) throw new Error("could not copy " + frames[f].fsName);
          }
          target = new File(seqFolder.absoluteURI + "/" + src.name);
        } else {
          target = new File(dest.absoluteURI + "/" + freeName(dest, src.name));
          if (!src.copy(target.absoluteURI)) throw new Error("could not copy " + src.fsName);
        }
        copiedTo[key] = target;
        report.copied++;
      }

      var saved = captureInterpretation(it);
      if (isSequence) {
        it.replaceWithSequence(target, false);
      } else {
        it.replace(target);
      }
      restoreInterpretation(it, saved);
    } catch (e) {
      report.failed.push(it.name + ": " + (e as any).toString());
    }
  }

  return report;
};

/**
 * Collect the open project's footage — the republish path, run on a master
 * that already lives in the library, to pick up footage the author imported
 * since the last publish. One undo group, like every other DOM mutation.
 */
export const collectFootage = (footageDirPath: string, libraryRoot: string): EngineResult => {
  app.beginUndoGroup("UncleComp: collect footage");
  try {
    return { ok: true, data: collectInto(footageDirPath, libraryRoot) };
  } catch (e) {
    return { ok: false, error: (e as any).toString() };
  } finally {
    app.endUndoGroup();
  }
};
