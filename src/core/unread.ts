// Files that are in the memory repository but whose text the store could not get. "Could not read" is never "does not
// exist": such a file is never offered as free to create, never edited, and named once in every answer it is missing from.
import { looksLikeInjection } from "./brief/untrusted.ts";
import { gitBlobSha } from "../store/memory.ts";
import { entryKind, MEMORY_ROOTS } from "./paths.ts";
import { MemoryError, type FileChange, type Snapshot, type StoredFile, type UnreadFile } from "./types.ts";

export const NOT_UTF8 = "it is not valid UTF-8 text";
export const NOT_SAME = "what arrived is not the text of the file";
export const NOT_TEXT = "it is not a text file";
export const NO_CONTENT = "GitHub sent no text for it";
export const SYMLINK = "it is a symbolic link";
export const SUBMODULE = "it is a Git submodule";
export const TOO_LARGE = "it is too large";
export const TOO_DEEP = "it is a folder too deep to read";

/** Why a text is not that of its blob: only a replacement character says that the bytes were no UTF-8. */
export const inexact = (content: string): string => (content.includes("\uFFFD") ? NOT_UTF8 : NOT_SAME);

/** The server uses this path, or could keep files below it. Pictures and the like in the repository are nobody's business. */
export function isUsedPath(path: string): boolean {
  if (entryKind(path) !== null) return true;
  const root = path.split("/")[0]!;
  return (MEMORY_ROOTS as readonly string[]).includes(root) && !path.slice(path.lastIndexOf("/") + 1).includes(".");
}

export function unreadError(path: string, reason: string): MemoryError {
  return new MemoryError("UPSTREAM_ERROR", `${path} is in the memory repository but could not be read: ${reason}.`, {
    hint: "Nothing was changed. Try again shortly. If it stays like this, the owner has to repair or remove the file in the memory repository.",
    details: { path, reason },
  });
}

/** The unread entry in the way of this path: the file itself, a parent that is not a folder, or something below it. */
export function unreadAt(unread: readonly UnreadFile[] | undefined, path: string): UnreadFile | undefined {
  return unread?.find((u) => u.path === path || path.startsWith(`${u.path}/`) || u.path.startsWith(`${path}/`));
}

export function assertRead(snap: Pick<Snapshot, "unread">, paths: Iterable<string>): void {
  for (const path of paths) {
    const u = unreadAt(snap.unread, path);
    if (u) throw unreadError(u.path, u.reason);
  }
}

/** The text is what the repository holds, byte for byte, so an edited copy of it changes nothing else. */
export async function assertExact(files: Iterable<StoredFile>): Promise<void> {
  for (const f of files) if ((await gitBlobSha(f.content)) !== f.version) throw unreadError(f.path, inexact(f.content));
}

/**
 * Checks a change planned on a snapshot, for a real write and for a dry run: it touches nothing unread, and the files it
 * edits were read exactly. Marks new files, so that the store makes sure of it at the commit's own head. evals/ is not in
 * the snapshot, so a change there says itself whether its file is new.
 */
export async function checkedChanges(snap: Snapshot, changes: FileChange[]): Promise<FileChange[]> {
  assertRead(snap, changes.map((c) => c.path));
  const byPath = new Map(snap.files.map((f) => [f.path, f]));
  await assertExact(changes.flatMap((c) => byPath.get(c.path) ?? []));
  return changes.map((c) => {
    if (c.content === null || c.path.startsWith("evals/") || byPath.has(c.path)) return c;
    const inTheWay = snap.files.find((f) => c.path.startsWith(`${f.path}/`) || f.path.startsWith(`${c.path}/`));
    if (inTheWay) {
      throw new MemoryError("INVALID_PATH", `${c.path} cannot be created, because ${inTheWay.path} is in the way.`, {
        hint: "One name is used as a file and as a folder. The owner can move one of them in the memory repository.",
      });
    }
    return { ...c, create: true as const };
  });
}

/**
 * The name of an unread file as a reply may print it. Nobody checked it when it was made, so it stays on one line, and one
 * that reads as an order to an AI or as a heading is not quoted.
 */
function printedName(path: string): string {
  const name = path.replace(/[\p{Cc}\s\u2028\u2029]+/gu, " ").trim();
  const heading = /(?:^|[\n\r\u0085\u2028\u2029/])\s*#{1,6}\s/.test(path);
  return heading || looksLikeInjection(name) || looksLikeInjection(name.replace(/[-_/.]+/g, " ")) ? "a file with an unusual name" : name;
}

/** One sentence for the reply of a tool that read the whole memory, or nothing when it could read all of it. It names `most` files; 0 only counts them. */
export function unreadWarning(unread: readonly UnreadFile[] | undefined, most = 5): string | undefined {
  const used = (unread ?? []).filter((u) => !u.path.startsWith("evals/"));
  if (used.length === 0) return undefined;
  const missing = "Do not take what they hold for missing; tell the user.";
  if (most === 0) return `Not included, because ${used.length} file${used.length === 1 ? "" : "s"} could not be read. ${missing}`;
  const named = used.slice(0, most).map((u) => `${printedName(u.path)} (${u.reason})`).join(", ");
  return `Not included, because ${used.length === 1 ? "this file" : "these files"} could not be read: ${named}${used.length > most ? ` and ${used.length - most} more` : ""}. ${missing}`;
}
