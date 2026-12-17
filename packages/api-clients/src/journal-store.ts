// A read/write transaction owns the existence check and the write. Never hold
// an IndexedDB transaction open across a WebCrypto operation or a network call.
const table = 'pending';

function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

export function referenceStore(factory: IDBFactory, signal: AbortSignal, live: () => boolean) {
  type Change = { add: Uint8Array } | { remove: Uint8Array; permitted: () => boolean };

  function transact(slot: string, change?: Change) {
    return new Promise<Uint8Array | undefined>((resolve, reject) => {
      if (!live()) return reject();
      const open = factory.open('rmz.command-recovery', 1);
      let db: IDBDatabase | undefined;
      let transaction: IDBTransaction | undefined;
      let complete = false;
      let found: Uint8Array | undefined;

      function fail() {
        if (complete) return;
        complete = true;
        signal.removeEventListener('abort', fail);
        try { transaction?.abort(); } catch { /* Already completed. */ }
        db?.close();
        reject();
      }

      signal.addEventListener('abort', fail, { once: true });
      open.onblocked = open.onerror = fail;
      open.onupgradeneeded = () => {
        if (complete || !live()) open.transaction?.abort();
        else open.result.createObjectStore(table);
      };
      open.onsuccess = () => {
        db = open.result;
        if (complete) return db.close();
        if (!live()) return fail();
        db.onversionchange = fail;
        try {
          transaction = change ? db.transaction(table, 'readwrite', { durability: 'strict' })
            : db.transaction(table, 'readonly');
          transaction.onabort = transaction.onerror = fail;
          transaction.oncomplete = () => {
            if (!live()) return fail();
            complete = true;
            signal.removeEventListener('abort', fail);
            db?.close();
            resolve(found);
          };
          const store = transaction.objectStore(table);
          const read = store.get(slot);
          read.onsuccess = () => {
            if (!live()) return fail();
            const row: unknown = read.result;
            if (row !== undefined && !(row instanceof Uint8Array)) return fail();
            found = row;
            if (!change) return;
            if ('add' in change) {
              if (row !== undefined) return fail();
              store.add(change.add, slot);
            } else {
              if (!row || !sameBytes(row, change.remove) || !change.permitted()) return fail();
              store.delete(slot);
            }
          };
        } catch { fail(); }
      };
    });
  }
  return {
    read: (slot: string) => transact(slot),
    reserve: (slot: string, add: Uint8Array) => transact(slot, { add }),
    verify: async (slot: string, expected: Uint8Array) => {
      const current = await transact(slot);
      if (!current || !sameBytes(current, expected)) throw new Error();
      return current;
    },
    remove: (slot: string, remove: Uint8Array, permitted: () => boolean = live) => transact(slot, { remove, permitted }),
  };
}
