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
