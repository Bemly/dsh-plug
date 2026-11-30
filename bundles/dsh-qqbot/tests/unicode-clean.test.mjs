import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { cleanInboundText, replaceBotMention, stripLeadingMentions, stripMentions } from '../dist/shared/mention-clean.js';

test('removes Unicode bidi controls without damaging normal text or emoji joiners', () => {
    assert.equal(cleanInboundText('⁧♡宝宝，⁦Nyaser'), '♡宝宝，Nyaser');
    assert.equal(cleanInboundText('\u202aLEFT\u202e\u2066ISOLATE\u2069'), 'LEFTISOLATE');
    assert.equal(cleanInboundText('家族👨‍👩‍👧‍👦保持ZWJ'), '家族👨‍👩‍👧‍👦保持ZWJ');
});

test('mention helpers always clean bidi controls', () => {
    assert.equal(stripLeadingMentions('⁧<@bot>⁦ /help'), '/help');
    assert.equal(stripMentions('⁧abc⁦ <@bot>'), 'abc');
    assert.equal(replaceBotMention('⁧<@bot>⁦ 在吗', [{ id: 'bot', is_you: true }], true), '@bot 在吗');
});

test('normal dispatch and interjection both apply the shared cleaner', () => {
    const inbound = readFileSync(new URL('../dist/transport/inbound.js', import.meta.url), 'utf8');
    const debounce = readFileSync(new URL('../dist/gateway/debounce.js', import.meta.url), 'utf8');
    assert.match(inbound, /msg\.senderName = cleanInboundText\(msg\.senderName\)/);
    assert.match(inbound, /msg\.content = cleanInboundText\(msg\.content\)/);
    assert.match(inbound, /text: cleanInboundText\(agentBody\)/);
    assert.match(debounce, /cleanInboundText\(buildInterjectText/);
    assert.match(debounce, /text = cleanInboundText\(text\)/);
});
