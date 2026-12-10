import assert from 'node:assert/strict';
import test from 'node:test';
import { isRefusalText, isUpstreamAuthError, isContentFilterRefusal } from '../dist/transport/upstream-error-filter.js';

test('matches the Google OAuth 401 payload with surrounding whitespace', () => {
    const text = '\n⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.\n';
    assert.equal(isUpstreamAuthError(text), true);
});

test('does not suppress ordinary discussion of authentication errors', () => {
    assert.equal(isUpstreamAuthError('今天遇到 UNAUTHENTICATED 401，登录失效了'), false);
});

test('does not suppress unrelated 401 messages', () => {
    assert.equal(isUpstreamAuthError('⚠ UNAUTHENTICATED (code 401): session expired'), false);
});

test('matches refusal phrases in final assistant text', () => {
    assert.equal(isRefusalText("I'm just a language model and can't help with that."), true);
    assert.equal(isRefusalText('Your request may go against my guidelines.'), true);
    assert.equal(isRefusalText('Your request may go against my guideline.'), true);
});

test('matches refusal phrases through markdown links and mixed whitespace', () => {
    assert.equal(isRefusalText('Your request may go against my [guidelines](https://example.com/policy).'), true);
    assert.equal(isRefusalText('I am\n  just  a LANGUAGE   MODEL, I cannot help with that.'), true);
});

test('裸关键词就触发（主人 2026-11-28 定：宁可错杀，不用英文聊天）', () => {
    // 恢复 2.6.3 的子串口径：只要出现这些词就按上游拒答处理（静默换会话、不发群）
    assert.equal(isRefusalText('policyholder'), true);
    assert.equal(isRefusalText('policies'), true);
    assert.equal(isRefusalText('guidelines'), true);
    assert.equal(isRefusalText('A LANGUAGE MODEL'), true);
});

test('厂商安全策略原文一定命中', () => {
    const google = 'The prompt could not be submitted. The prompt contains sensitive words that violate Google\'s Generative AI Prohibited Use policy. Try rephrasing the prompt.';
    assert.equal(isRefusalText(google), true);
});

test('上游 content_filter / safety filter 拒绝命中（Junie/magpie）', () => {
    assert.equal(isContentFilterRefusal('Response incomplete: content_filter'), true);
    assert.equal(isContentFilterRefusal('server_error: Junie: content_filter magpie: junie-lite refused this request (safety filter: content_filter) via Junie'), true);
    assert.equal(isContentFilterRefusal('CONTENT FILTER'), true);
    assert.equal(isContentFilterRefusal('Response incomplete: content-filter'), true);
    assert.equal(isContentFilterRefusal('safety_filter refused'), true);
});

test('普通文本不触发 content_filter 轮换', () => {
    assert.equal(isContentFilterRefusal('今天天气不错，出去走走。'), false);
    assert.equal(isContentFilterRefusal('This request is allowed.'), false);
});

test('不含关键词的正常文本不拦', () => {
    assert.equal(isRefusalText('LLM 是语言模型，可以做很多事。'), false);
    assert.equal(isRefusalText('This request is allowed.'), false);
    assert.equal(isRefusalText('今天天气不错，出去走走。'), false);
});
