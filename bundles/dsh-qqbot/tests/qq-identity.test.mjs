import assert from 'node:assert/strict';
import test from 'node:test';
import { qqIdentityFromSource, qqUserSource } from '../dist/shared/qq-identity.js';

test('builds stable QQ identity metadata for user messages', () => {
  const source = qqUserSource({
    kind: 'group',
    groupOpenid: 'group-1',
    senderId: 'sender-1',
    senderName: '⁧Alice⁩',
  }, { appId: 'app-1' }, { sessionId: 'session-1' });
  assert.deepEqual(source, {
    kind: 'user',
    qqbot: {
      appId: 'app-1',
      scope: 'group',
      groupId: 'group-1',
      peerId: 'group-1',
      senderId: 'sender-1',
      senderName: 'Alice',
      sessionId: 'session-1',
    },
  });
  assert.deepEqual(qqIdentityFromSource(source), source.qqbot);
});

test('rejects identity metadata without a sender or scope', () => {
  assert.equal(qqIdentityFromSource({ kind: 'user' }), null);
  assert.equal(qqIdentityFromSource({ qqbot: { scope: 'group', senderId: '' } }), null);
  assert.equal(qqIdentityFromSource({ qqbot: { scope: 'other', senderId: 'u1' } }), null);
});
