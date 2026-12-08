# Security Specification: Kestrel Private Per-User Vaults

## 1. Data Invariants
1. Every document under `/users/{userId}` and its subcollections (`context`, `datasetEntries`, `sessions`, `chatMessages`) belongs exclusively to the verified user whose `request.auth.uid == userId`.
2. Users cannot list `/users` or read/list/write/delete any document under another user's `{userId}` path.
3. Every subcollection document carries an immutable `ownerId` equal to `request.auth.uid` and `userId`, plus server-validated `createdAt` and `updatedAt` timestamps (`request.time`).
4. All document IDs (`userId`, `contextId`, `entryId`, `sessionId`, `messageId`) must match `^[a-zA-Z0-9_\-]+$` and stay within 128 characters.
5. Every string and array enforces strict upper bounds to prevent oversized writes or quota abuse.

## 2. Adversarial Test Payloads ("Dirty Dozen")
1. **Unauthenticated read**: `get /users/userA/datasetEntries/entry1` with `auth == null` -> DENIED.
2. **Unverified email write**: `create /users/userA` with `auth.token.email_verified == false` -> DENIED.
3. **Cross-user read**: `get /users/userA/datasetEntries/entry1` signed in as `userB` -> DENIED.
4. **Cross-user list scrape**: `list /users/userA/sessions` signed in as `userB` -> DENIED.
5. **Cross-user collection list without owner filter**: `list /users/userA/datasetEntries` where document `ownerId != auth.uid` -> DENIED.
6. **Spoofed ownerId on create**: `create /users/userA/datasetEntries/e1` by `userA` with `ownerId: "userB"` -> DENIED.
7. **Shadow ghost field injection**: `create /users/userA` with extra `{ isAdmin: true }` -> DENIED.
8. **Invalid path ID poisoning**: `create /users/userA/datasetEntries/bad$id..1` -> DENIED.
9. **Missing parent user doc**: `create /users/userA/datasetEntries/e1` when `/users/userA` does not exist -> DENIED.
10. **Mutating immutable ownerId or createdAt on update**: `update /users/userA/datasetEntries/e1` changing `ownerId` or `createdAt` -> DENIED.
11. **Forged past timestamp**: `create /users/userA/sessions/s1` with client timestamp instead of `request.time` -> DENIED.
12. **Oversized array / embedding exhaustion**: `create /users/userA/datasetEntries/e1` with `embedding.size() == 2000` -> DENIED.
