/** Copies of the belief engine with a fault in them, to show that a law finds it. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type Fault = [file: string, from: string, to: string];

const source = fileURLToPath(new URL('../../', import.meta.url));

/** The named modules of core/belief as one object, taken from a copy with the faults in it. */
export async function broken<T>(modules: string[], faults: Fault[]): Promise<T> {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'belief-faults-'));
  try {
    fs.cpSync(path.join(source, 'core/belief'), copy, { recursive: true });
    for (const file of fs.readdirSync(copy)) {
      let text = fs.readFileSync(path.join(copy, file), 'utf8');
      for (const [where, from, to] of faults) {
        if (`${where}.ts` !== file) continue;
        if (text.split(from).length !== 2) throw new Error(`${file} must contain once: ${from}`);
        text = text.replace(from, () => to);
      }
      fs.writeFileSync(path.join(copy, file), text.replaceAll("'../../", `'${source}`).replaceAll("'../", `'${source}core/`));
    }
    const loaded = modules.map((file) => import(/* @vite-ignore */ path.join(copy, `${file}.ts`)));
    return Object.assign({}, ...(await Promise.all(loaded)));
  } finally {
    fs.rmSync(copy, { recursive: true });
  }
}
