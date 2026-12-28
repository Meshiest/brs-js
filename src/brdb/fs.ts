// Container-agnostic filesystem seam consumed by WorldReader. Mirrors the
// reference reader trait: path lookups return the file's content id plus the
// created_at timestamp of the revision that wrote it (always 0 for .brz,
// which holds exactly one revision).
export interface FoundFile {
  contentId: number;
  createdAt: number;
}

export interface WorldFs {
  findFileByPath(path: string): FoundFile | null;
  /** The file revision whose [created_at, deleted_at) interval contains
   * date. For single-revision containers this is findFileByPath. */
  findFileByPathAtRevision(path: string, date: number): FoundFile | null;
  /** Decompressed blob content. */
  readBlob(contentId: number): Uint8Array;
  readFile(path: string): Uint8Array;
  /** Names of the subfolders of a folder path ('' = root). */
  childFolders(path: string): string[];
  /** Names of the files directly inside a folder path ('' = root). */
  childFiles(path: string): string[];
  /** The files below a folder path, at any depth, last written before `date`.
   * Optional: without it, they are found by walking the folders. */
  filesBefore?(path: string, date: number): SavedPath[];
}

/** A file and where it is. */
export interface SavedPath extends FoundFile {
  path: string;
}

/** See WorldFs.filesBefore. */
export function filesBefore(
  fs: WorldFs,
  path: string,
  date: number
): SavedPath[] {
  if (fs.filesBefore) return fs.filesBefore(path, date);
  const out: SavedPath[] = [];
  const walk = (folder: string) => {
    for (const name of fs.childFiles(folder)) {
      const found = fs.findFileByPath(`${folder}/${name}`);
      if (found && found.createdAt < date)
        out.push({ ...found, path: `${folder}/${name}` });
    }
    for (const name of fs.childFolders(folder)) walk(`${folder}/${name}`);
  };
  walk(path);
  return out;
}
