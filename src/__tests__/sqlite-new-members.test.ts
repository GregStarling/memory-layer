import { afterEach, describe, it } from 'vitest';

import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import type { StorageAdapter } from '../contracts/storage.js';
import { NEW_MEMBERS, type StoreWithNewMembers } from './contract-new-members.js';

describe('the storage members added after 5.1.0, on SQLite', () => {
  let store: StorageAdapter;
  afterEach(() => store.close());

  for (const [promise, check] of Object.entries(NEW_MEMBERS)) {
    it(promise, async () => {
      store = createSQLiteAdapter(':memory:');
      await check(store as StoreWithNewMembers);
    });
  }
});
