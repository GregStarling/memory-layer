import fs from 'node:fs';
import path from 'node:path';

/** The same paths on Node 20 and newer, with the separators used in the catalog. */
export function sourceFiles(root: string, suffix: '.ts' | '.test.ts'): string[] {
  return fs.readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8', withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    .sort();
}
