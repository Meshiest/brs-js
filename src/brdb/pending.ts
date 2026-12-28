import { blake3 } from '@noble/hashes/blake3.js';

// Pending virtual-filesystem tree: the interchange type between the world
// serializer and the container writers.
// Children are ordered; that order determines archive ids (BFS, Task 4).
export type PendingEntry = [name: string, node: PendingNode];
export type PendingNode =
  | { type: 'folder'; children: PendingEntry[] }
  | { type: 'file'; content: Uint8Array };

export const folder = (children: PendingEntry[]): PendingNode => ({
  type: 'folder',
  children,
});

export const file = (content: Uint8Array): PendingNode => ({
  type: 'file',
  content,
});

/** Put `node` at `path` (e.g. 'World/0/Terrain') in a pending tree,
 * replacing whatever is there and adding missing folders. A replaced folder
 * loses the entries `node` doesn't have. */
export function setPendingNode(
  tree: PendingEntry[],
  path: string,
  node: PendingNode
): void {
  const parts = path.split('/').filter(p => p !== '');
  if (parts.length === 0) throw new Error(`brdb: invalid pending path ${path}`);
  let children = tree;
  for (const part of parts.slice(0, -1)) {
    let entry = children.find(([n]) => n === part);
    if (!entry) {
      entry = [part, folder([])];
      children.push(entry);
    }
    if (entry[1].type !== 'folder')
      throw new Error(`brdb: ${part} in ${path} is a file`);
    children = entry[1].children;
  }
  const name = parts[parts.length - 1];
  const entry = children.find(([n]) => n === name);
  if (entry) entry[1] = node;
  else children.push([name, node]);
}

/** Where a file of a pending tree was read from. */
interface SavedFile {
  /** the database it is a row of */
  source: object;
  contentId: number;
  createdAt: number;
  /** Whether nothing replaced or edited its content since. */
  isUntouched: () => boolean;
  /** For a schema or name table with entries added for converted files:
   * whether the file at a path can use them. */
  usedBy?: (path: string) => boolean;
}

const savedFiles = new WeakMap<PendingNode, SavedFile>();
const currentFiles = new WeakSet<PendingNode>();

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/** A file whose content is only converted for a copy when something reads it.
 * Writing it back to the database it came from keeps the row it has there,
 * as long as its content was not changed. */
export function convertedFile(
  convert: () => Uint8Array,
  saved: Omit<SavedFile, 'isUntouched'>
): PendingNode {
  let content: Uint8Array | undefined;
  let hash: Uint8Array;
  const node: PendingNode = {
    type: 'file',
    get content() {
      if (content === undefined) {
        content = convert();
        hash = blake3(content);
      }
      return content;
    },
    set content(value) {
      hash ??= new Uint8Array(0);
      content = value;
    },
  };
  const isUntouched = () =>
    content === undefined || sameBytes(blake3(content), hash);
  savedFiles.set(node, { ...saved, isUntouched });
  return node;
}

/** The row of `source` that holds what `node` still is, if any. */
export function savedFile(
  node: PendingNode,
  source: object
): SavedFile | undefined {
  const saved = savedFiles.get(node);
  return saved?.source === source && saved.isUntouched() ? saved : undefined;
}

/** Mark every file of a tree as encoded with the tree's own schemas. */
export function markCurrent(tree: PendingEntry[]): PendingEntry[] {
  for (const [, node] of tree)
    if (node.type === 'folder') markCurrent(node.children);
    else currentFiles.add(node);
  return tree;
}

export const isCurrent = (node: PendingNode): boolean => currentFiles.has(node);
