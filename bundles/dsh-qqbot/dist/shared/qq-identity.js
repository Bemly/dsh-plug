import { cleanInboundText } from './mention-clean.js';

export function qqUserSource(msg, config, record) {
  const scope = msg?.kind === 'group' ? 'group' : msg?.kind === 'c2c' || msg?.kind === 'direct' ? 'c2c' : '';
  const peerId = scope === 'group' ? String(msg?.groupOpenid ?? '') : String(msg?.senderId ?? '');
  return {
    kind: 'user',
    qqbot: {
      appId: String(config?.appId ?? ''),
      scope,
      groupId: scope === 'group' ? String(msg?.groupOpenid ?? '') : '',
      peerId,
      senderId: String(msg?.senderId ?? ''),
      senderName: cleanInboundText(msg?.senderName ?? ''),
      sessionId: String(record?.sessionId ?? ''),
    },
  };
}

export function qqIdentityFromSource(source) {
  const qq = source?.qqbot;
  if (!qq || typeof qq !== 'object') return null;
  const senderId = String(qq.senderId ?? '').trim();
  const scope = qq.scope === 'group' || qq.scope === 'c2c' ? qq.scope : '';
  if (!senderId || !scope) return null;
  return {
    appId: String(qq.appId ?? ''),
    scope,
    groupId: String(qq.groupId ?? ''),
    peerId: String(qq.peerId ?? ''),
    senderId,
    senderName: cleanInboundText(qq.senderName ?? ''),
    sessionId: String(qq.sessionId ?? ''),
  };
}
