/// <reference types="bun" />
/**
 * The promise filesystem API isomorphic-git drives, in memory: a fetched
 * repository never touches the host disk, and no host path is reachable
 * through it. Only what isomorphic-git calls is implemented.
 */

import { Effect, Schema } from "effect"

type FileNode = { readonly kind: "file"; data: Uint8Array; mode: number }
type DirNode = { readonly kind: "dir"; readonly entries: Map<string, Node> }
type Node = FileNode | DirNode

/** A filesystem failure carrying the Node.js `code` isomorphic-git branches on. */
class FsError extends Schema.TaggedError<FsError, { readonly brand: unique symbol }>()("FsError", {
  code: Schema.Literals(["ENOENT", "EEXIST", "ENOTDIR", "EISDIR", "ENOTEMPTY"]),
  path: Schema.String,
  message: Schema.String
}) {}

const fsError = (code: FsError["code"], path: string) =>
  new FsError({ code, path: String(path), message: `${code}: ${path}` })

const parts = (path: string) => String(path).split("/").filter((part) => part !== "" && part !== ".")

/**
 * Every method answers with a promise and never throws: isomorphic-git
 * recognizes a promise filesystem by calling `readFile()` with no
 * arguments and checking for a promise. A failure rejects with its `FsError`.
 */
const later = <A>(effect: () => Effect.Effect<A, FsError>): Promise<A> => Effect.runPromise(Effect.suspend(effect))

const stats = (node: Node, ino: number) => ({
  type: node.kind === "dir" ? "dir" : "file",
  mode: node.kind === "dir" ? 0o40755 : node.mode,
  size: node.kind === "dir" ? 0 : node.data.length,
  ino,
  mtimeMs: 0,
  ctimeMs: 0,
  uid: 1,
  gid: 1,
  dev: 1,
  isFile: () => node.kind === "file",
  isDirectory: () => node.kind === "dir",
  isSymbolicLink: () => false
})

export class MemoryFs {
  private readonly root: Node = { kind: "dir", entries: new Map() }

  private lookup(path: string): Node | undefined {
    let node: Node | undefined = this.root
    for (const part of parts(path)) {
      if (node === undefined || node.kind !== "dir") return undefined
      node = node.entries.get(part)
    }
    return node
  }

  private existing(path: string): Effect.Effect<Node, FsError> {
    const node = this.lookup(path)
    return node === undefined ? Effect.fail(fsError("ENOENT", path)) : Effect.succeed(node)
  }

  private file(path: string): Effect.Effect<FileNode, FsError> {
    return this.existing(path).pipe(
      Effect.filterOrFail((node): node is FileNode => node.kind === "file", () => fsError("EISDIR", path))
    )
  }

  private directory(path: string): Effect.Effect<DirNode, FsError> {
    return this.existing(path).pipe(
      Effect.filterOrFail((node): node is DirNode => node.kind === "dir", () => fsError("ENOTDIR", path))
    )
  }

  private parent(path: string): Effect.Effect<{ readonly name: string; readonly entries: Map<string, Node> }, FsError> {
    const all = parts(path)
    const name = all.at(-1)
    const parent = this.lookup(all.slice(0, -1).join("/"))
    if (name === undefined || parent === undefined) return Effect.fail(fsError("ENOENT", path))
    if (parent.kind !== "dir") return Effect.fail(fsError("ENOTDIR", path))
    return Effect.succeed({ name, entries: parent.entries })
  }

  readonly promises = {
    readFile: (path: string, options?: string | { readonly encoding?: string }) =>
      later(() =>
        Effect.map(this.file(path), (node): Uint8Array | string => {
          const encoding = typeof options === "string" ? options : options?.encoding
          return encoding === undefined ? Buffer.from(node.data) : new TextDecoder().decode(node.data)
        })
      ),
    writeFile: (path: string, data: Uint8Array | string, options?: { readonly mode?: number }) =>
      later(() =>
        Effect.map(this.parent(path), ({ entries, name }) => {
          const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data)
          entries.set(name, { kind: "file", data: bytes, mode: options?.mode ?? 0o100644 })
        })
      ),
    unlink: (path: string) =>
      later(() =>
        this.file(path).pipe(
          Effect.andThen(this.parent(path)),
          Effect.map(({ entries, name }) => {
            entries.delete(name)
          })
        )
      ),
    readdir: (path: string) => later(() => Effect.map(this.directory(path), (node) => Array.from(node.entries.keys()))),
    mkdir: (path: string) =>
      later(() =>
        this.lookup(path) === undefined
          ? Effect.map(this.parent(path), ({ entries, name }) => {
            entries.set(name, { kind: "dir", entries: new Map() })
          })
          : Effect.fail(fsError("EEXIST", path))
      ),
    rmdir: (path: string) =>
      later(() =>
        this.directory(path).pipe(
          Effect.flatMap((node) => node.entries.size > 0 ? Effect.fail(fsError("ENOTEMPTY", path)) : this.parent(path)),
          Effect.map(({ entries, name }) => {
            entries.delete(name)
          })
        )
      ),
    stat: (path: string) => later(() => Effect.map(this.existing(path), (node) => stats(node, parts(path).length))),
    lstat: (path: string) => this.promises.stat(path),
    readlink: (path: string) => later(() => Effect.fail(fsError("ENOENT", path))),
    symlink: (_target: string, path: string) => later(() => Effect.fail(fsError("ENOENT", path))),
    chmod: () => later(() => Effect.void)
  }
}
