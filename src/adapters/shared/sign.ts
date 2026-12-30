import { createHmac, randomBytes } from 'node:crypto';

import { normalizeScope, type MemoryScope } from '../../contracts/identity.js';

export const newSecret = (): Buffer => randomBytes(32);

/** 128 bits for each text, in letters that an HTML comment may have anywhere. */
export function signWith(secret: Buffer, scope: MemoryScope, texts: string[]): string[] {
  const { tenant_id: tenant } = normalizeScope(scope);
  return texts.map((text) =>
    createHmac('sha256', secret)
      .update(JSON.stringify([tenant, text]))
      .digest('hex')
      .slice(0, 32),
  );
}
