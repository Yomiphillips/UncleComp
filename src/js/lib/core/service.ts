/**
 * UncleComp Core Service — flow orchestration.
 *
 * The panel calls these; they compose the ExtendScript engine (AE DOM work) with
 * the Node store (manifest, registry, settings). Keeping the composition here means
 * the UI holds no protocol knowledge and the engine holds no state.
 */

import { fs, os, path } from "../cep/node";
import { evalTS } from "../utils/bolt";
import {
  CollectReport,
  SelectedCompInfo,
  SymbolMeta,
  SymbolOrigin,
  PendingUpdate,
  SymbolInstanceInfo,
} from "../../../shared/unclecomp-types";
import {
  ensureLibrary,
  ensureSymbolDir,
  getSymbol,
  hashFile,
  listSymbols,
  readManifest,
  removeSymbol,
  removeSymbolAssets,
  removeSymbolDir,
  upsertSymbol,
} from "./manifest";
import { findPendingUpdates, readRegistry, recordInstance, reconcile } from "./registry";
import {
  footageDir,
  masterPath,
  packagePath,
  posterPath,
  previewPath,
} from "./paths";

/** Preview shape: short, low frame rate, quarter-size — see engine renderPreview. */
const PREVIEW_MAX_SECONDS = 3;
const PREVIEW_FPS = 15;

export interface FlowResult {
  ok: boolean;
  message: string;
  data?: any;
}

const currentUser = (): string => {
  try {
    return os.userInfo().username;
  } catch {
    return "unknown";
  }
};

export const loadLibrary = (root: string): SymbolMeta[] => {
  if (!root) return [];
  ensureLibrary(root);
  return listSymbols(root).sort((a, b) => a.name.localeCompare(b.name));
};

/**
 * Spelling-insensitive form of a path: slash direction, case, a trailing slash,
 * and Unicode form — macOS can hand back accented names decomposed (NFD) where
 * Node has them composed (NFC), and the two never compare equal as strings.
 */
const normPath = (p: string): string =>
  p.normalize("NFC").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

const expandHome = (p: string): string =>
  p === "~" || p.indexOf("~/") === 0 ? path.join(os.homedir(), p.slice(1)) : p;

/** The file's on-disk identity, or "" when it can't be read (or the volume has no inode numbers). */
const fileId = (p: string): string => {
  try {
    const s: any = (fs as any).statSync(expandHome(p), { bigint: true });
    return s.ino ? `${s.dev}:${s.ino}` : "";
  } catch {
    return "";
  }
};

const realPath = (p: string): string => {
  try {
    const real = (fs as any).realpathSync.native || fs.realpathSync;
    return normPath(real(expandHome(p)));
  } catch {
    return "";
  }
};

/**
 * Do two paths name the same file?
 *
 * Paths reach us two ways — built by Node from the library root, and reported by
 * After Effects for the open project — and on macOS the two can spell one file
 * differently: through a symlink (cloud drives, mounted shares), with "~", in a
 * different Unicode form. Comparing strings alone made a library master fail to
 * recognise itself there: no Publish button, and "+" calling it a linked copy.
 * So when the spelling differs, ask the filesystem.
 */
export const samePath = (a: string, b: string): boolean => {
  if (!a || !b) return false;
  if (normPath(a) === normPath(b)) return true;
  const ra = realPath(a);
  if (ra && ra === realPath(b)) return true;
  const ia = fileId(a);
  return !!ia && ia === fileId(b);
};

/**
 * Where a symbol is authored. A symbol added since masters moved into the
 * library has `symbols/<id>/master.aep`; that path is derived from this
 * machine's library root rather than read from the manifest, because the share
 * can be mounted at a different path on every machine. Symbols published before
 * that still point at the project they came from (`sourceProject`) until their
 * next publish moves them in.
 */
export const locateMaster = (
  root: string,
  meta: SymbolMeta
): { path: string; inLibrary: boolean } => {
  if (root) {
    const held = masterPath(root, meta.symbolId);
    if (fs.existsSync(held)) return { path: held, inLibrary: true };
  }
  return { path: meta.sourceProject || "", inLibrary: false };
};

/** The manifest entry for a publish whose package is already on disk. */
const recordPublish = (
  root: string,
  made: any,
  previewOk: boolean,
  sourceProject: string,
  origin?: SymbolOrigin
): SymbolMeta => {
  const { symbolId } = made;
  const previous = getSymbol(root, symbolId);
  const meta: SymbolMeta = {
    symbolId,
    name: made.name,
    sourceProject,
    origin: origin || (previous ? previous.origin : undefined),
    currentVersion: made.version,
    contentHash: hashFile(packagePath(root, symbolId)),
    packageFile: packagePath(root, symbolId),
    poster: posterPath(root, symbolId),
    preview: previewOk ? previewPath(root, symbolId) : "",
    dependencies: [], // nested-symbol resolution is Phase 2
    // Curation survives a republish — only the artifact and version change.
    tags: previous ? previous.tags : [],
    updatedAt: new Date().toISOString(),
    updatedBy: currentUser(),
    width: made.width,
    height: made.height,
    duration: made.duration,
    frameRate: made.frameRate,
  };
  upsertSymbol(root, meta);
  return meta;
};

/** Poster + preview loop of a symbol comp in the open project. */
const renderPreviews = async (root: string, symbolId: string) => {
  await evalTS("renderPoster", symbolId, posterPath(root, symbolId));
  return evalTS(
    "renderPreview",
    symbolId,
    previewPath(root, symbolId),
    PREVIEW_MAX_SECONDS,
    PREVIEW_FPS
  );
};

/** One-line summary of a footage collect, for the status bar. */
const describeCollect = (c: CollectReport | undefined): string => {
  if (!c) return "";
  const parts: string[] = [];
  if (c.copied) parts.push(`collected ${c.copied} footage file${c.copied === 1 ? "" : "s"}`);
  if (c.missing.length) {
    parts.push(`${c.missing.length} missing, not collected: ${c.missing.join(", ")}`);
  }
  if (c.failed.length) parts.push(`couldn't collect: ${c.failed.join(", ")}`);
  return parts.length ? ` — ${parts.join(" · ")}` : "";
};

/**
 * Copy a comp into the library as a symbol's master (ARCHITECTURE.md §6.1).
 *
 * The working project is the *source* of the copy and nothing more: the engine
 * Save-As'es the session into the library, reduces that copy to the comp,
 * collects its footage into the symbol's folder and tags it there. The package
 * consumers import is a byte copy of that master — it is already reduced, so a
 * second reduce would produce the same file at the cost of another bounce.
 *
 * However this ends, the user is put back in their own project. A failed first
 * add leaves nothing in the library; a failed move-in leaves the symbol as it was.
 */
const addToLibrary = async (
  root: string,
  comp: SelectedCompInfo,
  symbolId: string,
  version: number
): Promise<FlowResult> => {
  const working = await evalTS("getProjectPath");
  if (!working) return { ok: false, message: "Save your project before adding it to the library." };

  const isNew = !getSymbol(root, symbolId);
  const master = masterPath(root, symbolId);
  ensureSymbolDir(root, symbolId);

  let meta: SymbolMeta | null = null;
  let adopted: any = null;
  let previewNote = "";
  let failure = "";
  try {
    const res = await evalTS(
      "adoptComp",
      comp.itemId,
      symbolId,
      version,
      master,
      footageDir(root, symbolId),
      root
    );
    if (!res.ok) {
      failure = res.error || "Could not copy the comp into the library.";
    } else {
      adopted = res.data;
      // Save-As carried the working project's registry into the master; rebuild
      // it from what the master actually holds, so the cache doesn't lie.
      await reconcile(master, await evalTS("listSymbolInstances"));
      const saved = await evalTS("saveProject");
      if (!saved.ok) {
        failure = saved.error || "Could not save the library master.";
      } else {
        const preview = await renderPreviews(root, symbolId);
        if (!preview.ok) previewNote = ` (no preview: ${preview.error})`;
        // Copy only now, right before the manifest write: a package must never
        // be on disk ahead of the manifest entry that describes its version.
        fs.copyFileSync(master, packagePath(root, symbolId));
        meta = recordPublish(root, adopted, preview.ok, master, {
          project: working,
          compName: comp.name,
          itemId: comp.itemId,
        });
      }
    }
  } catch (e: any) {
    failure = e && e.message ? e.message : String(e);
  } finally {
    // The master as After Effects spells it, once it exists — that is what the
    // open session reports, so it is what reopenProject compares against.
    const scratch = adopted && adopted.sourceProject ? adopted.sourceProject : master;
    const back = await evalTS("reopenProject", working, scratch);
    if (!back.ok) failure = failure || `Added, but couldn't reopen your project: ${back.error}`;
  }

  if (!meta) {
    // Undo the half-made library entry. A new symbol has nothing else in its
    // folder; a symbol moving in keeps its last published package and previews.
    try {
      if (isNew) removeSymbolDir(root, symbolId);
      else if (fs.existsSync(master)) fs.unlinkSync(master);
    } catch {
      /* leftovers are inert — no manifest entry points at them */
    }
    return { ok: false, message: failure };
  }

  const kept = adopted.savedWorking
    ? " Your project was saved first; nothing else in it changed."
    : " Your project is untouched.";
  return {
    ok: true,
    message:
      (isNew
        ? `Added "${meta.name}" to the library`
        : `Moved "${meta.name}" into the library as v${meta.currentVersion}`) +
      `${describeCollect(adopted.collected)}${previewNote}.${kept}` +
      (failure ? ` ${failure}` : ""),
    data: meta,
  };
};

/**
 * "Publish update" from a symbol's library master — the one place it's
 * authored. Footage the author imported since the last publish is collected
 * first, so the master never comes to depend on files outside the library.
 * Consumers see the new version on their next check (ARCHITECTURE.md §6.4).
 *
 * Packaging is last because it Save-As/reduce/re-opens the session, so every
 * render must already be on disk.
 */
const republishInPlace = async (root: string, symbolId: string): Promise<FlowResult> => {
  const collected = await evalTS("collectFootage", footageDir(root, symbolId), root);
  if (!collected.ok) return { ok: false, message: collected.error || "Collecting footage failed." };

  const made = await evalTS("bumpSymbol", symbolId);
  if (!made.ok) return { ok: false, message: made.error || "Could not publish." };

  const preview = await renderPreviews(root, symbolId);
  const packaged = await evalTS("packageSymbol", symbolId, packagePath(root, symbolId));
  if (!packaged.ok) return { ok: false, message: packaged.error || "Packaging failed." };

  const meta = recordPublish(root, made.data, preview.ok, masterPath(root, symbolId));

  // Register the master's own comp: without this we can't tell it from a
  // duplicate later, and the master is exactly where duplicating to try an idea
  // is most likely (and most costly — it is what gets published).
  await recordInstance(made.data.sourceProject, {
    symbolId,
    importedVersion: made.data.version,
    compName: made.data.name,
    itemId: made.data.itemId,
  });

  return {
    ok: true,
    message:
      `Published "${meta.name}" v${meta.currentVersion}` +
      `${describeCollect(collected.data)}${preview.ok ? "" : ` (no preview: ${preview.error})`}`,
    data: meta,
  };
};

/**
 * A library master that After Effects opened by converting it from an older
 * version. Such a session has no file ("(converted)" in the title) until it is
 * saved, so it can't be recognised by its path; Edit leaves a token on it (see
 * markSession) and keeps it here. Lives as long as the panel does — after a
 * restart, pressing Edit again recognises it again.
 */
let converted: { symbolId: string; token: string } | null = null;

const newToken = (): string =>
  Math.random().toString(36).slice(2) + Date.now().toString(36);

/**
 * The symbol whose library master the open session is, when that session was
 * converted from an older After Effects and has no file yet — else "".
 */
export const convertedMasterId = async (): Promise<string> => {
  if (!converted) return "";
  if (await evalTS("getProjectPath")) return ""; // saved since — its path says what it is
  const mark = await evalTS("sessionMark");
  return mark && mark === converted.token ? converted.symbolId : "";
};

/**
 * Publish from a master opened in a newer After Effects. It is still just the
 * next version of the same symbol: the session is first saved back over the
 * library master — now in this version's format — and then published exactly
 * as from any master, so the package is in this version too.
 */
const publishConverted = async (root: string, symbolId: string): Promise<FlowResult> => {
  await evalTS("markSession", ""); // its job is done; don't save it into the master
  const saved = await evalTS("saveProjectAs", masterPath(root, symbolId));
  if (!saved.ok) return { ok: false, message: saved.error || "Could not save the master." };
  converted = null;

  const res = await republishInPlace(root, symbolId);
  if (res.ok) {
    const version = await evalTS("getAeVersion");
    res.message += ` — now saved in AE ${version}; older versions can't open it`;
  }
  return res;
};

/**
 * Move a symbol whose master still lives in a working project (published by an
 * older build) into the library, as its next version. The working project is
 * left as it was — its comp keeps its old version tag, so it simply shows as a
 * linked copy one version behind.
 */
const moveIntoLibrary = async (
  root: string,
  meta: SymbolMeta,
  instance: SymbolInstanceInfo
): Promise<FlowResult> => {
  const version = Math.max(instance.version, meta.currentVersion) + 1;
  return addToLibrary(
    root,
    {
      itemId: instance.itemId,
      name: instance.compName,
      tag: { symbolId: meta.symbolId, version: instance.version },
    },
    meta.symbolId,
    version
  );
};

/**
 * Decide what pressing "+" on one selected comp means:
 *
 * - an ordinary comp → copy it into the library as a new symbol;
 * - the symbol comp in its library master → publish the next version;
 * - the comp of a symbol whose master is still this (pre-library) project →
 *   move it into the library;
 * - a linked copy of a library symbol → refuse: the master is where it changes,
 *   and a fork here would quietly become a second source of truth.
 */
const publishComp = async (
  root: string,
  comp: SelectedCompInfo,
  projectPath: string
): Promise<FlowResult> => {
  const meta = comp.tag ? getSymbol(root, comp.tag.symbolId) : undefined;
  if (meta) {
    const master = locateMaster(root, meta);
    if (samePath(master.path, projectPath)) {
      if (master.inLibrary) return republishInPlace(root, meta.symbolId);
      return moveIntoLibrary(root, meta, {
        symbolId: meta.symbolId,
        version: comp.tag!.version,
        compName: comp.name,
        itemId: comp.itemId,
      });
    }
    if (!projectPath) {
      if (master.inLibrary && (await convertedMasterId()) === meta.symbolId) {
        return publishConverted(root, meta.symbolId);
      }
      return {
        ok: false,
        message: `Open "${meta.name}" with Edit to publish it from this After Effects.`,
      };
    }
    return {
      ok: false,
      message: `"${comp.name}" is a linked copy of "${meta.name}" — press Edit on it to change it in its master.`,
    };
  }

  // A new symbol is copied out of the working project and the user is put back
  // in it afterwards — which needs it to be a file.
  if (!projectPath) {
    return { ok: false, message: "Save your project before adding it to the library." };
  }

  // The working project isn't tagged, so a second "+" on the same comp would
  // otherwise make a second, diverging symbol. Same project + same item id is
  // the same comp. (A tag naming a symbol this library doesn't have — deleted,
  // or from another library — is treated as an ordinary comp.)
  const already = listSymbols(root).find(
    (s) => s.origin && samePath(s.origin.project, projectPath) && s.origin.itemId === comp.itemId
  );
  if (already) {
    return {
      ok: false,
      message: `"${comp.name}" is already in the library as "${already.name}" — press Edit on it to change it there.`,
    };
  }

  const symbolId = await evalTS("generateSymbolId");
  return addToLibrary(root, comp, symbolId, 1);
};

/**
 * "Make Symbol" — add every comp selected in AE to the library, each as its own
 * symbol.
 *
 * Targets are captured as item ids before anything runs: each add bounces the
 * session (into the library and back), which destroys the selection, so the
 * remaining comps could not be found again by asking AE what is selected. They
 * run sequentially and independently — one failure doesn't stop the rest, and
 * whatever succeeded is already fully in the library.
 */
export const publishSelectedComps = async (root: string): Promise<FlowResult> => {
  if (!root) return { ok: false, message: "Set a library folder first." };
  ensureLibrary(root);

  const comps = await evalTS("listSelectedComps");
  if (!comps.length) return { ok: false, message: "Select a composition first." };
  // "" for a session with no file: publishComp still lets a converted master
  // publish, and refuses everything else.
  const projectPath = await evalTS("getProjectPath");
  if (comps.length === 1) return publishComp(root, comps[0], projectPath);

  const published: string[] = [];
  const failed: string[] = [];
  for (const comp of comps) {
    const res = await publishComp(root, comp, projectPath);
    if (res.ok && res.data) {
      published.push(`"${res.data.name}" v${res.data.currentVersion}`);
    } else {
      failed.push(`"${comp.name}": ${res.message}`);
    }
  }

  if (!failed.length) {
    return { ok: true, message: `Added ${published.length} symbols — ${published.join(", ")}` };
  }
  if (!published.length) {
    return { ok: false, message: `Nothing added — ${failed.join(" · ")}` };
  }
  return {
    ok: true,
    message:
      `Added ${published.length} of ${comps.length} — ${published.join(", ")}. ` +
      `Failed: ${failed.join(" · ")}`,
  };
};

/**
 * "Publish update" — the card button, shown only in the symbol's master. In a
 * library master that publishes the next version; in a pre-library master it
 * moves the symbol into the library first.
 */
export const publishSymbolUpdate = async (
  root: string,
  symbolId: string
): Promise<FlowResult> => {
  const meta = getSymbol(root, symbolId);
  if (!meta) return { ok: false, message: "Symbol not in library." };

  // Only the master may publish: anywhere else the comp is a linked copy, and
  // publishing it would ship that copy to the whole team.
  const master = locateMaster(root, meta);
  const projectPath = await evalTS("getProjectPath");
  if (!projectPath && master.inLibrary && (await convertedMasterId()) === symbolId) {
    return publishConverted(root, symbolId);
  }
  if (!samePath(master.path, projectPath)) {
    return {
      ok: false,
      message: projectPath
        ? `Open the master of "${meta.name}" (Edit) to publish an update.`
        : `Open "${meta.name}" with Edit to publish it from this After Effects.`,
    };
  }
  if (master.inLibrary) return republishInPlace(root, symbolId);

  const instances: SymbolInstanceInfo[] = (await evalTS("listSymbolInstances")).filter(
    (i: SymbolInstanceInfo) => i.symbolId === symbolId
  );
  if (!instances.length) {
    return {
      ok: false,
      message: "That symbol's comp isn't in this project — open its master to publish an update.",
    };
  }
  // Two claimants is refused by the engine (adoptComp); pass either through.
  return moveIntoLibrary(root, meta, instances[0]);
};

/** Bring a symbol into the open project and record it in the project registry. */
export const importSymbolToProject = async (
  root: string,
  symbolId: string
): Promise<FlowResult> => {
  const meta = getSymbol(root, symbolId);
  if (!meta) return { ok: false, message: "Symbol not in library." };

  const res = await evalTS("importSymbol", meta.packageFile, symbolId);
  if (!res.ok) return { ok: false, message: res.error || "Import failed." };

  const projectPath = await evalTS("getProjectPath");
  await recordInstance(projectPath, {
    symbolId,
    importedVersion: meta.currentVersion,
    compName: res.data.compName,
    itemId: res.data.itemId,
  });

  // Tell the user where it landed — in their comp, or just in the bin.
  const placed = res.data.placedIn
    ? ` — added to "${res.data.placedIn}"`
    : " — in the UncleComp folder";
  return { ok: true, message: `Imported "${meta.name}" v${meta.currentVersion}${placed}` };
};

/**
 * Every linked symbol the open project actually contains, scanned from comp
 * comments. Drives both the update diff and the "is this symbol's master open?"
 * question the panel asks to decide whether Publish update applies.
 */
export const listProjectSymbols = async (): Promise<SymbolInstanceInfo[]> => {
  return await evalTS("listSymbolInstances");
};

/** Absolute path of the open project, "" when it has never been saved. */
export const currentProjectPath = async (): Promise<string> => {
  return await evalTS("getProjectPath");
};

/** Two or more comps claiming one symbolId — i.e. someone duplicated the comp. */
export interface DuplicateClaim {
  symbolId: string;
  name: string;
  claimants: SymbolInstanceInfo[];
}

/**
 * Duplicated symbol comps in the open project.
 *
 * Needs no new engine call: AE copies a comp's `comment` on duplicate, so both
 * copies show up in `listSymbolInstances` under the same symbolId. Publish and
 * sync refuse to run while a symbol is in this state (see the engine's
 * duplicateClaimError), so the panel has to give the user a way to resolve it.
 */
export const findDuplicateClaims = (instances: SymbolInstanceInfo[]): DuplicateClaim[] => {
  const bySymbol: { [id: string]: SymbolInstanceInfo[] } = {};
  instances.forEach((i) => {
    if (!bySymbol[i.symbolId]) bySymbol[i.symbolId] = [];
    bySymbol[i.symbolId].push(i);
  });

  const claims: DuplicateClaim[] = [];
  Object.keys(bySymbol).forEach((symbolId) => {
    const claimants = bySymbol[symbolId];
    if (claimants.length > 1) {
      claims.push({ symbolId, name: claimants[0].compName, claimants });
    }
  });
  return claims;
};

/**
 * Resolve a duplicate the way the user arbitrated it: keep the comp they chose
 * as the symbol, and detach every other comp claiming the same id in one undo
 * group. The survivor is left as the sole carrier of the symbolId — which is
 * exactly what publish and sync require — so the project can never end up with a
 * symbol that no comp claims.
 */
export const keepSymbolCopy = async (
  symbolId: string,
  keepItemId: number,
  keepName: string
): Promise<FlowResult> => {
  const res = await evalTS("keepSymbolComp", symbolId, keepItemId);
  if (!res.ok) return { ok: false, message: res.error || "Could not resolve the duplicate." };

  const detached: string[] = res.data.detached || [];
  if (!detached.length) {
    return { ok: true, message: `Kept "${keepName}" as the symbol.` };
  }
  const plural = detached.length === 1 ? "copy" : "copies";
  return {
    ok: true,
    message: `Kept "${keepName}" as the symbol — detached ${detached.length} ${plural} (${detached.join(
      ", "
    )}); now ordinary comps.`,
  };
};

/**
 * "Edit Symbol" — take the user to where the symbol is authored (ARCHITECTURE.md
 * §6.6). A symbol's internals live in exactly one place, its master project —
 * `symbols/<id>/master.aep` in the library — so editing opens that master and
 * focuses the comp rather than letting a consumer edit a linked copy in place.
 *
 * If the master is already the open project this only reveals the comp; otherwise
 * it opens the master .aep first. A stale hint (a pre-library master that moved)
 * comes back as `needsRelocate` so the panel can ask the user to point at the
 * file — the relink repair of §5.1/§8.
 */
export const editSymbol = async (root: string, symbolId: string): Promise<FlowResult> => {
  const meta = getSymbol(root, symbolId);
  if (!meta) return { ok: false, message: "Symbol not in library." };
  const located = locateMaster(root, meta);
  const master = located.path;
  if (!master) {
    return {
      ok: false,
      message: `No master project is recorded for "${meta.name}" — publish it from its master to set one.`,
    };
  }

  const openPath = await evalTS("getProjectPath");
  const alreadyOpen =
    samePath(openPath, master) || (!openPath && (await convertedMasterId()) === symbolId);
  if (!alreadyOpen) {
    const opened = await evalTS("openMasterProject", master);
    if (!opened.ok) {
      if (opened.error === "MASTER_NOT_FOUND") {
        return {
          ok: false,
          message: `Can't find the master for "${meta.name}" at ${master}.`,
          data: { needsRelocate: true, symbolId },
        };
      }
      return { ok: false, message: opened.error || "Could not open the master project." };
    }
  }

  // A master saved by an older After Effects opens converted, with no file.
  // Mark the session so Publish still knows it is this symbol's master.
  let note = "";
  if (!alreadyOpen && !(await evalTS("getProjectPath"))) {
    if (located.inLibrary) {
      const token = newToken();
      const marked = await evalTS("markSession", token);
      if (marked.ok) converted = { symbolId, token };
      note = " (from an older AE — publishing saves it in this one)";
    } else {
      note = " (from an older AE — save it over its original file before publishing)";
    }
  }

  const revealed = await evalTS("revealSymbol", symbolId);
  if (!revealed.ok) {
    // The master opened but its comp wasn't found to focus — still a success for
    // the user (they're in the right project), just note we couldn't jump to it.
    return {
      ok: true,
      message: `Opened the master for "${meta.name}"${note} — couldn't focus its comp (${revealed.error}).`,
    };
  }
  return { ok: true, message: `Editing "${meta.name}" in its master project${note}.` };
};

/**
 * Point a symbol at a moved/renamed master and open it. Called after the panel
 * has the user locate the file a stale `sourceProject` hint pointed at, so the
 * fix sticks for next time (ARCHITECTURE.md §8, "Master project moved/renamed").
 */
export const relocateMaster = async (
  root: string,
  symbolId: string,
  newPath: string
): Promise<FlowResult> => {
  const meta = getSymbol(root, symbolId);
  if (!meta) return { ok: false, message: "Symbol not in library." };
  meta.sourceProject = newPath;
  upsertSymbol(root, meta);
  return editSymbol(root, symbolId);
};

/**
 * Remove a symbol from the shared library: delete its master, package and
 * previews, then drop its manifest entry. Instances already imported into
 * projects are deliberately left untouched — they are independent copies that
 * keep working and simply stop receiving updates. That is also why collected
 * footage stays: those copies point at the files in `footage/`, and deleting
 * them would take every imported instance offline. Because this affects the
 * shared drive for the whole team, the panel confirms before calling it.
 */
export const deleteSymbol = async (root: string, symbolId: string): Promise<FlowResult> => {
  if (!root) return { ok: false, message: "Set a library folder first." };
  const meta = getSymbol(root, symbolId);
  if (!meta) return { ok: false, message: "Symbol not in library." };
  if (samePath(await evalTS("getProjectPath"), masterPath(root, symbolId))) {
    return { ok: false, message: `Close the master of "${meta.name}" before deleting it.` };
  }
  try {
    // Assets first, then the manifest entry — if the delete throws, the symbol
    // stays listed rather than becoming a manifest ghost with no package.
    const keptFootage = removeSymbolAssets(root, symbolId);
    removeSymbol(root, symbolId);
    return {
      ok: true,
      message:
        `Deleted "${meta.name}" from the library.` +
        (keptFootage ? " Its footage was kept — projects that imported it still use it." : ""),
    };
  } catch (e: any) {
    return { ok: false, message: "Delete failed: " + (e && e.message ? e.message : e) };
  }
};

/**
 * Diff what the open project holds against the library. Pass `instances` when
 * the caller has already scanned, to avoid a second round-trip into AE.
 */
export const checkForUpdates = async (
  root: string,
  instances?: SymbolInstanceInfo[]
): Promise<PendingUpdate[]> => {
  if (!root) return [];
  return findPendingUpdates(instances || (await listProjectSymbols()), readManifest(root));
};

/** Apply one symbol update to the open project. */
export const applyUpdate = async (root: string, symbolId: string): Promise<FlowResult> => {
  const meta = getSymbol(root, symbolId);
  if (!meta) return { ok: false, message: "Symbol not in library." };

  const res = await evalTS("syncSymbol", symbolId, meta.packageFile, meta.currentVersion);
  if (!res.ok) return { ok: false, message: res.error || "Sync failed." };

  const projectPath = await evalTS("getProjectPath");
  await recordInstance(projectPath, {
    symbolId,
    importedVersion: meta.currentVersion,
    compName: meta.name,
    itemId: res.data.itemId,
  });

  // `kept` items are old assets something else still uses — deliberately not
  // deleted, but worth surfacing so a project doesn't quietly accumulate them.
  const { swapped, removed, kept } = res.data;
  const keptNote =
    kept && kept.length ? ` · kept ${kept.length} still-in-use item(s): ${kept.join(", ")}` : "";

  return {
    ok: true,
    message:
      `Updated "${meta.name}" to v${meta.currentVersion} — ` +
      `${swapped} instance(s) repointed, ${removed} old item(s) removed${keptNote}`,
  };
};

/** Apply every pending update — what the panel's "Update all" button runs. */
export const applyAllUpdates = async (root: string): Promise<FlowResult> => {
  const pending = await checkForUpdates(root);
  if (!pending.length) return { ok: true, message: "Everything up to date." };
  let applied = 0;
  for (const update of pending) {
    const res = await applyUpdate(root, update.symbolId);
    if (res.ok) applied++;
  }
  return { ok: true, message: `Updated ${applied} of ${pending.length} symbol(s).` };
};

/**
 * Rebuild the registry from the project itself (repair path for lost or stale
 * registry data). Works even before the project is first saved — the registry
 * lives in the project's XMP, which needs no path.
 */
export const resyncRegistry = async (): Promise<FlowResult> => {
  const projectPath = await evalTS("getProjectPath");
  const instances: SymbolInstanceInfo[] = await evalTS("listSymbolInstances");
  const registry = await reconcile(projectPath, instances);
  return {
    ok: true,
    message: `Registry rebuilt: ${Object.keys(registry.instances).length} linked symbol(s).`,
  };
};

export { readRegistry };
