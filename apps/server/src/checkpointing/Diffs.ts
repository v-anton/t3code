import { isBinaryFormat } from "../vcs/binaryFormatDiff.ts";

export interface TurnDiffFileSummary {
  readonly path: string;
  readonly previousPath?: string;
  readonly additions: number;
  readonly deletions: number;
  /** Its patch only says that it differs, and its line counts are 0. */
  readonly binary?: true;
}

export function parseTurnDiffFilesFromNumstat(numstat: string): ReadonlyArray<TurnDiffFileSummary> {
  const records = numstat.split("\0");
  const files: TurnDiffFileSummary[] = [];

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const counts = /^(\d+|-)\t(\d+|-)\t/.exec(record);
    if (!counts) continue;

    let path = record.slice(counts[0].length);
    let previousPath: string | undefined;
    if (path.length === 0) {
      previousPath = records[index + 1];
      path = records[index + 2] ?? "";
      index += 2;
    }
    if (path.length === 0) continue;

    const binary = counts[1] === "-" || isBinaryFormat(path);
    files.push({
      path,
      ...(previousPath === undefined ? {} : { previousPath }),
      additions: binary ? 0 : Number(counts[1]),
      deletions: binary ? 0 : Number(counts[2]),
      ...(binary ? { binary } : {}),
    });
  }

  return files.toSorted((left, right) => left.path.localeCompare(right.path));
}

export function isGitImport(
  file: TurnDiffFileSummary,
  authoredPaths: ReadonlySet<string> | null,
): boolean {
  return (
    authoredPaths !== null &&
    !authoredPaths.has(file.path) &&
    (file.previousPath === undefined || !authoredPaths.has(file.previousPath))
  );
}

/** The leading files whose JSON fits, and the bytes it takes. */
export function fitFileList(files: ReadonlyArray<TurnDiffFileSummary>, maxBytes: number) {
  let bytes = 0;
  for (const [index, file] of files.entries()) {
    const fileBytes = Buffer.byteLength(JSON.stringify(file)) + 1;
    if (bytes + fileBytes > maxBytes) return { files: files.slice(0, index), bytes };
    bytes += fileBytes;
  }
  return { files, bytes };
}
