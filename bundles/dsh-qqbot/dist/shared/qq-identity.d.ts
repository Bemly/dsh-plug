export interface QqIdentity {
  appId: string;
  scope: 'group' | 'c2c';
  groupId: string;
  peerId: string;
  senderId: string;
  senderName: string;
  sessionId: string;
}

export function qqUserSource(msg: unknown, config: unknown, record: unknown): {
  kind: 'user';
  qqbot: QqIdentity;
};

export function qqIdentityFromSource(source: unknown): QqIdentity | null;
