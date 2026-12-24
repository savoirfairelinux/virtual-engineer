/**
 * File access for system context on the orchestrator host. The checkouts are untrusted: a change can
 * commit symlinks or `..` paths, so every read stays inside its repository after resolving links and
 * never follows a link at the final component, and generated files never write through a link.
 */
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Canonical path of `subPath` inside `dir`, or null when it is absolute, climbs out lexically, or
 * resolves through a link to a place outside the canonical `dir`.
 */
export async function resolveContained(dir: string, subPath: string): Promise<string | null> {
  if (subPath === "" || isAbsolute(subPath) || subPath.split(/[/\\]/).includes("..")) return null;
  const lexical = resolve(dir, subPath);
  if (!inside(resolve(dir), lexical)) return null;
  try {
    const [root, target] = await Promise.all([realpath(dir), realpath(lexical)]);
    return inside(root, target) ? target : null;
  } catch {
    return null;
  }
}

/** Whether `subPath` is a directory inside `root` reached without any link. */
export async function isLinkFreeDir(root: string, subPath: string): Promise<boolean> {
  const path = await resolveContained(root, subPath);
  if (path === null) return false;
  try {
    return path === join(await realpath(root), subPath) && (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Text of a regular file of at most `maxBytes`, opened without following a final link; else null. */
export async function readBoundedText(path: string, maxBytes: number): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) return null;
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return length > maxBytes ? null : buffer.toString("utf8", 0, length);
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/** Text of `subPath` inside `dir` (see {@link resolveContained}), or null. */
export async function readContainedText(dir: string, subPath: string, maxBytes: number): Promise<string | null> {
  const path = await resolveContained(dir, subPath);
  return path === null ? null : readBoundedText(path, maxBytes);
}

/** Whether `subPath` is a regular file inside `dir` (see {@link resolveContained}). */
export async function containedFileExists(dir: string, subPath: string): Promise<boolean> {
  const path = await resolveContained(dir, subPath);
  if (path === null) return false;
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Write a host-generated file at `root/subDir/name`. Every directory component must be a real
 * directory (created when missing), and an existing entry at `name` is unlinked first, so a link
 * committed by the change is replaced instead of followed.
 */
export async function writeContainedFile(root: string, subDir: string, name: string, content: string): Promise<void> {
  if (name === "" || name.includes("/") || name === "." || name === "..") throw new Error(`Invalid file name: ${name}`);
  let current = root;
  for (const component of subDir.split("/").filter((part) => part !== "")) {
    if (component === "." || component === "..") throw new Error(`Invalid directory: ${subDir}`);
    current = join(current, component);
    try {
      const info = await lstat(current);
      if (!info.isDirectory()) throw new Error(`Not a directory: ${subDir}`);
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
      await mkdir(current);
    }
  }
  const path = join(current, name);
  try {
    const info = await lstat(path);
    if (info.isDirectory()) throw new Error(`Is a directory: ${name}`);
    await unlink(path);
  } catch (err) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
  }
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  try {
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
}
