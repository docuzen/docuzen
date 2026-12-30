// Unsaved text: merging it with a newer file on disk, and the drafts that keep it across a
// quit or a crash. Pure apart from localStorage; shell.ts owns the tabs it describes.
import { applyPatch, createPatch } from "diff";

/**
 * `mine` (edited from `base`) brought onto `theirs`, or null when the two changed the same
 * place. All three are document bodies as the app holds them.
 */
export function mergeEdits(base: string, mine: string, theirs: string): string | null {
  if (mine === base || mine === theirs) return theirs;
  if (theirs === base) return mine;
  const merged = applyPatch(theirs, createPatch("doc", base, mine));
  return merged === false ? null : merged;
}

export interface Draft {
  /** The unsaved text. */
  text: string;
  /** The file's text it was edited from, so a file changed since is noticed. */
  disk: string;
}

const DRAFTS_KEY = "docuzen:drafts:v1";

function readAll(): Record<string, Draft> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, Draft>) : {};
  } catch {
    return {};
  }
}

export function readDraft(docPath: string): Draft | undefined {
  const d = readAll()[docPath] as Draft | undefined;
  return d && typeof d.text === "string" && typeof d.disk === "string" ? d : undefined;
}

/** Store (or, with undefined, drop) a document's draft. False when storage refused it. */
export function writeDraft(docPath: string, draft: Draft | undefined): boolean {
  const all = readAll();
  if (!draft && !(docPath in all)) return true;
  if (draft) all[docPath] = draft;
  else delete all[docPath];
  try {
    if (Object.keys(all).length) localStorage.setItem(DRAFTS_KEY, JSON.stringify(all));
    else localStorage.removeItem(DRAFTS_KEY);
    return true;
  } catch {
    return false; // over quota, or storage unavailable
  }
}
