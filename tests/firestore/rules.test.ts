/**
 * Firestore security rules: the "Dirty Dozen" adversarial payloads from
 * security_spec.md, each paired with a positive control so a rule that simply
 * denies everything cannot pass. Requires the Firestore emulator:
 *
 *   bun run test:rules
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  setLogLevel,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  type Firestore,
} from 'firebase/firestore';

const PROJECT_ID = 'demo-kestrel';
const [host, portText] = (process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080').split(':');

let env: RulesTestEnvironment;

const verified = (uid: string): Firestore =>
  env.authenticatedContext(uid, { email: `${uid}@example.com`, email_verified: true }).firestore() as unknown as Firestore;
const anonymous = (): Firestore => env.unauthenticatedContext().firestore() as unknown as Firestore;

const userDoc = (uid: string) => ({
  uid,
  email: `${uid}@example.com`,
  createdAt: serverTimestamp(),
  updatedAt: serverTimestamp(),
});

const datasetEntry = (ownerId: string, extra: Record<string, unknown> = {}) => ({
  ownerId,
  entryType: 'qa',
  category: 'technical',
  title: 'Rate limiter design',
  priorityWeight: 1,
  embedding: [0.1, 0.2, 0.3],
  createdAt: serverTimestamp(),
  updatedAt: serverTimestamp(),
  ...extra,
});

const sessionRecord = (ownerId: string, extra: Record<string, unknown> = {}) => ({
  ownerId,
  title: 'Mock interview',
  company: 'Acme',
  role: 'SRE',
  notes: '',
  transcript: [],
  answers: [],
  createdAt: serverTimestamp(),
  updatedAt: serverTimestamp(),
  ...extra,
});

/** Seeds data bypassing rules (fixtures only). */
async function seed(write: (db: Firestore) => Promise<void>): Promise<void> {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await write(ctx.firestore() as unknown as Firestore);
  });
}

async function seedUserWithEntry(uid: string, entryId = 'entry1', ownerId = uid): Promise<void> {
  await seed(async (db) => {
    await setDoc(doc(db, 'users', uid), { uid, email: `${uid}@example.com`, createdAt: Timestamp.now(), updatedAt: Timestamp.now() });
    await setDoc(doc(db, 'users', uid, 'datasetEntries', entryId), {
      ...datasetEntry(ownerId),
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });
  });
}

before(async () => {
  setLogLevel('error'); // expected denials are logged as warnings by the SDK
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: readFileSync('firestore.rules', 'utf8'), host, port: Number(portText) },
  });
});

beforeEach(async () => {
  await env.clearFirestore();
});

after(async () => {
  await env?.cleanup();
});

describe('Dirty Dozen (security_spec.md §2)', () => {
  test('1. unauthenticated read is denied', async () => {
    await seedUserWithEntry('userA');
    await assertFails(getDoc(doc(anonymous(), 'users/userA/datasetEntries/entry1')));
    await assertSucceeds(getDoc(doc(verified('userA'), 'users/userA/datasetEntries/entry1')));
  });

  test('2. unverified email cannot create the user doc', async () => {
    const unverified = env
      .authenticatedContext('userA', { email: 'userA@example.com', email_verified: false })
      .firestore() as unknown as Firestore;
    await assertFails(setDoc(doc(unverified, 'users/userA'), userDoc('userA')));
    await assertSucceeds(setDoc(doc(verified('userA'), 'users/userA'), userDoc('userA')));
  });

  test('3. cross-user read is denied', async () => {
    await seedUserWithEntry('userA');
    await assertFails(getDoc(doc(verified('userB'), 'users/userA/datasetEntries/entry1')));
  });

  test('4. cross-user list scrape is denied', async () => {
    await seed(async (db) => {
      await setDoc(doc(db, 'users/userA/sessions/s1'), { ...sessionRecord('userA'), createdAt: Timestamp.now(), updatedAt: Timestamp.now() });
    });
    await assertFails(getDocs(collection(verified('userB'), 'users/userA/sessions')));
    await assertFails(
      getDocs(query(collection(verified('userB'), 'users/userA/sessions'), where('ownerId', '==', 'userB')))
    );
  });

  test('5. list without an owner filter is denied; owner-filtered list succeeds', async () => {
    await seedUserWithEntry('userA');
    const db = verified('userA');
    await assertFails(getDocs(collection(db, 'users/userA/datasetEntries')));
    await assertSucceeds(getDocs(query(collection(db, 'users/userA/datasetEntries'), where('ownerId', '==', 'userA'))));
  });

  test('6. spoofed ownerId on create is denied', async () => {
    await seed(async (db) => {
      await setDoc(doc(db, 'users/userA'), { uid: 'userA', email: 'a@example.com', createdAt: Timestamp.now(), updatedAt: Timestamp.now() });
    });
    const db = verified('userA');
    await assertFails(setDoc(doc(db, 'users/userA/datasetEntries/e1'), datasetEntry('userB')));
    await assertSucceeds(setDoc(doc(db, 'users/userA/datasetEntries/e1'), datasetEntry('userA')));
  });

  test('7. shadow field injection on the user doc is denied', async () => {
    const db = verified('userA');
    await assertFails(setDoc(doc(db, 'users/userA'), { ...userDoc('userA'), isAdmin: true }));
  });

  test('8. invalid document IDs are denied', async () => {
    await seed(async (db) => {
      await setDoc(doc(db, 'users/userA'), { uid: 'userA', email: 'a@example.com', createdAt: Timestamp.now(), updatedAt: Timestamp.now() });
    });
    const db = verified('userA');
    await assertFails(setDoc(doc(db, 'users/userA/datasetEntries/bad$id..1'), datasetEntry('userA')));
    await assertFails(setDoc(doc(db, 'users/userA/datasetEntries', 'x'.repeat(129)), datasetEntry('userA')));
    await assertSucceeds(setDoc(doc(db, 'users/userA/datasetEntries', 'x'.repeat(128)), datasetEntry('userA')));
  });

  test('9. subcollection create without a parent user doc is denied', async () => {
    const db = verified('userA');
    await assertFails(setDoc(doc(db, 'users/userA/datasetEntries/e1'), datasetEntry('userA')));
  });

  test('10. ownerId and createdAt are immutable on update', async () => {
    await seedUserWithEntry('userA', 'e1');
    const db = verified('userA');
    const ref = doc(db, 'users/userA/datasetEntries/e1');
    await assertFails(updateDoc(ref, { ownerId: 'userB', updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(ref, { createdAt: Timestamp.fromMillis(0), updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(ref, { title: 'Renamed', updatedAt: serverTimestamp() }));
  });

  test('11. client-forged timestamps are denied', async () => {
    await seed(async (db) => {
      await setDoc(doc(db, 'users/userA'), { uid: 'userA', email: 'a@example.com', createdAt: Timestamp.now(), updatedAt: Timestamp.now() });
    });
    const db = verified('userA');
    const past = Timestamp.fromDate(new Date('2020-01-01T00:00:00Z'));
    // Each timestamp is forged on its own so neither check can mask the other.
    await assertFails(setDoc(doc(db, 'users/userA/sessions/s1'), sessionRecord('userA', { createdAt: past })));
    await assertFails(setDoc(doc(db, 'users/userA/sessions/s1'), sessionRecord('userA', { updatedAt: past })));
    await assertSucceeds(setDoc(doc(db, 'users/userA/sessions/s1'), sessionRecord('userA')));
  });

  test('12. oversized embedding is denied', async () => {
    await seed(async (db) => {
      await setDoc(doc(db, 'users/userA'), { uid: 'userA', email: 'a@example.com', createdAt: Timestamp.now(), updatedAt: Timestamp.now() });
    });
    const db = verified('userA');
    await assertFails(
      setDoc(doc(db, 'users/userA/datasetEntries/e1'), datasetEntry('userA', { embedding: Array(2000).fill(0.5) }))
    );
    await assertSucceeds(
      setDoc(doc(db, 'users/userA/datasetEntries/e1'), datasetEntry('userA', { embedding: Array(512).fill(0.5) }))
    );
  });
});

describe('list element type spot-checks', () => {
  test('non-string last tag and non-map last transcript item are denied', async () => {
    await seed(async (db) => {
      await setDoc(doc(db, 'users/userA'), { uid: 'userA', email: 'a@example.com', createdAt: Timestamp.now(), updatedAt: Timestamp.now() });
    });
    const db = verified('userA');
    await assertFails(setDoc(doc(db, 'users/userA/datasetEntries/e1'), datasetEntry('userA', { tags: ['a', 7] })));
    await assertFails(setDoc(doc(db, 'users/userA/sessions/s1'), sessionRecord('userA', { transcript: [{ t: 'a' }, 'x'] })));
    await assertSucceeds(setDoc(doc(db, 'users/userA/sessions/s2'), sessionRecord('userA', { transcript: [{ t: 'a' }, { t: 'b' }] })));
  });
});
