// Regression test for lib/door-queue.ts, the offline queue behind the door
// registration screen. apps/web has no test runner, so this transpiles the real
// file from disk and runs it under plain Node (same approach as
// test-month-buckets.mjs).
//
// Run: pnpm --filter @orkora/web test:door   (or: node scripts/test-door-queue.mjs)
import { readFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const self = fileURLToPath(import.meta.url);
const src = readFileSync(join(dirname(self), '..', 'lib', 'door-queue.ts'), 'utf8');
let js;
if (typeof nodeModule.stripTypeScriptTypes === 'function') {
  js = nodeModule.stripTypeScriptTypes(src);
} else {
  const ts = nodeModule.createRequire(import.meta.url)('typescript');
  js = ts.transpileModule(src, { compilerOptions: { target: 99 /* ESNext */ } }).outputText;
}
js = js.replace(/^export /gm, '');
const lib = new Function(
  `${js}; return { queueKey, locationKey, newRequestId, loadQueue, saveQueue, enqueue, removeEntry, markFailed, markAttempt, isRetryable, pendingEntries, parseAlreadyRegistered, parseLocationLines };`,
)();

let failures = 0;
let checks = 0;
const same = (actual, expected, msg) => {
  checks++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    failures++;
    console.error(`FAIL ${msg}: expected ${e}, got ${a}`);
  }
};

const memoryStore = (initial = {}) => {
  const m = new Map(Object.entries(initial));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => void m.set(k, v),
    _m: m,
  };
};

const entry = (id, extra = {}) => ({
  requestId: id,
  payload: { fullName: 'Ada Obi', phone: '08031234567', location: 'Yaba', formResponses: { n: 5 }, requestId: id },
  queuedAt: '2026-12-05T08:00:00.000Z',
  attempts: 0,
  failure: null,
  ...extra,
});

// Keys are per event so two events on one phone never mix.
same(lib.queueKey('e1') === lib.queueKey('e2'), false, 'queue key differs per event');
same(lib.locationKey('e1') === lib.locationKey('e2'), false, 'location key differs per event');

// Request ids are v4 UUIDs and do not repeat.
const ids = new Set();
for (let i = 0; i < 300; i++) ids.add(lib.newRequestId());
same(ids.size, 300, 'request ids are unique');
for (const id of ids) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
    same(id, 'a v4 uuid', 'request id format');
    break;
  }
}

// The fallback generator (no crypto.randomUUID) still yields valid v4 ids.
{
  const real = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  const id = lib.newRequestId();
  same(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id), true, 'fallback id is a v4 uuid');
  if (real) Object.defineProperty(globalThis, 'crypto', real);
  else delete globalThis.crypto;
}

// Round trip through storage.
{
  const store = memoryStore();
  const key = lib.queueKey('e1');
  same(lib.loadQueue(store, key), [], 'empty store gives an empty queue');
  same(lib.saveQueue(store, key, [entry('a'), entry('b')]), true, 'save reports success');
  same(lib.loadQueue(store, key).map((e) => e.requestId), ['a', 'b'], 'queue survives a reload, in order');
}

// Bad storage never throws.
same(lib.loadQueue(null, 'k'), [], 'no storage gives an empty queue');
same(lib.saveQueue(null, 'k', []), false, 'no storage cannot save');
same(lib.loadQueue(memoryStore({ k: '{not json' }), 'k'), [], 'corrupt JSON is ignored');
same(lib.loadQueue(memoryStore({ k: '{"a":1}' }), 'k'), [], 'non-array JSON is ignored');
same(
  lib.loadQueue(memoryStore({ k: JSON.stringify([entry('ok'), { requestId: 'x' }, null, 5, { requestId: 'y', payload: {} }]) }), 'k').map((e) => e.requestId),
  ['ok'],
  'malformed entries are dropped, good ones kept',
);
same(
  lib.saveQueue({ getItem: () => null, setItem: () => { throw new Error('quota'); } }, 'k', [entry('a')]),
  false,
  'a refused write returns false instead of throwing',
);
same(
  lib.loadQueue({ getItem: () => { throw new Error('denied'); }, setItem: () => {} }, 'k'),
  [],
  'a refused read gives an empty queue',
);

// Queue operations.
{
  let q = [];
  q = lib.enqueue(q, entry('a'));
  q = lib.enqueue(q, entry('b'));
  q = lib.enqueue(q, entry('a', { attempts: 3 }));
  same(q.map((e) => e.requestId), ['b', 'a'], 'enqueue replaces the same request id, never duplicates');
  same(q.find((e) => e.requestId === 'a').attempts, 3, 'replacement carries the new data');
  q = lib.markAttempt(q, 'b');
  same(q.find((e) => e.requestId === 'b').attempts, 1, 'markAttempt counts');
  q = lib.markFailed(q, 'b', 'That phone number is not valid.');
  same(q.find((e) => e.requestId === 'b').failure, 'That phone number is not valid.', 'markFailed stores the reason');
  same(lib.pendingEntries(q).map((e) => e.requestId), ['a'], 'failed entries are not pending');
  q = lib.removeEntry(q, 'a');
  same(q.map((e) => e.requestId), ['b'], 'removeEntry removes only that entry');
  same(lib.removeEntry(q, 'nope').length, 1, 'removing an unknown id is a no-op');
}

// Which failures are worth retrying.
for (const s of [0, 408, 429, 500, 502, 503, 504]) same(lib.isRetryable(s), true, `status ${s} is retryable`);
for (const s of [400, 401, 403, 404, 409, 422]) same(lib.isRetryable(s), false, `status ${s} is not retryable`);

// Reading the duplicate warning.
same(lib.parseAlreadyRegistered(null), null, 'no body, no duplicate');
same(lib.parseAlreadyRegistered({ code: 'OTHER' }), null, 'other codes are not duplicates');
same(
  lib.parseAlreadyRegistered({
    code: 'ALREADY_REGISTERED',
    existing: { fullName: 'Ada Obi', location: 'Yaba', registeredAt: '2026-12-05T08:00:00Z', ticketCode: 'ABCDEFGHJK' },
  }),
  { fullName: 'Ada Obi', location: 'Yaba', registeredAt: '2026-12-05T08:00:00Z', ticketCode: 'ABCDEFGHJK' },
  'duplicate details are read',
);
same(
  lib.parseAlreadyRegistered({ code: 'ALREADY_REGISTERED' }),
  { fullName: null, location: null, registeredAt: null, ticketCode: null },
  'a duplicate with no details still warns',
);

// Locations textarea.
same(lib.parseLocationLines('Yaba\n  Ikeja   Centre \r\n\n\nLekki'), ['Yaba', 'Ikeja Centre', 'Lekki'], 'one site per line, tidied');
same(lib.parseLocationLines(''), [], 'blank text gives no sites');

if (failures > 0) {
  console.error(`door-queue: ${failures} of ${checks} checks FAILED`);
  process.exit(1);
}
console.log(`door-queue: all ${checks} checks passed`);
