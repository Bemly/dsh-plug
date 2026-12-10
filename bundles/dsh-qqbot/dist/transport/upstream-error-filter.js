function normalizeVisibleText(text) {
    return String(text ?? '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/\s+/g, ' ');
}
export function isRefusalText(text) {
    const value = normalizeVisibleText(text).toLowerCase();
    return value.includes('a language model')
        || value.includes('policies')
        || value.includes('policy')
        || value.includes('guideline');
}
/**
 * 上游 safety filter / content_filter 拒绝（确定性失败，重试无意义）。
 * 只用于回合异常判定，不并入 isRefusalText：避免正常聊天正文提到这些词被误判轮换。
 */
export function isContentFilterRefusal(text) {
    const value = normalizeVisibleText(text).toLowerCase();
    return value.includes('content_filter')
        || value.includes('content filter')
        || value.includes('safety filter')
        || value.includes('refused this request');
}
export function isUpstreamAuthError(text) {
    const value = String(text ?? '').trim();
    return /^⚠\s*UNAUTHENTICATED\s*\(code\s+401\):[\s\S]*invalid authentication credentials[\s\S]*OAuth 2 access token/i.test(value);
}
