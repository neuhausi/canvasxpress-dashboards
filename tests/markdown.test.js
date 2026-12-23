/**
 * The Markdown a text panel renders. Run with `node --test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../src/markdown.js';

test('headings, bold, italic, code, links, lists, paragraphs and line breaks', function () {
  assert.equal(renderMarkdown('## Life in *Europe*\nPick a **year**.\n\nSource: `ilc_pw01`'),
    '<h2>Life in <em>Europe</em></h2><p>Pick a <strong>year</strong>.</p><p>Source: <code>ilc_pw01</code></p>');
  assert.equal(renderMarkdown('**a**\nb'), '<p><strong>a</strong><br>b</p>');
  assert.equal(renderMarkdown('- one\n- **two**\n1. three'), '<ul><li>one</li><li><strong>two</strong></li></ul><ol><li>three</li></ol>');
  assert.equal(renderMarkdown('[site **x**](https://a.b/c?d=1&e=*2*)'),
    '<p><a href="https://a.b/c?d=1&amp;e=*2*" target="_blank" rel="noopener">site <strong>x</strong></a></p>');
});

test('plain text is left alone, and stray marks are not emphasis', function () {
  ['', null, 'Just text\non two lines', '5 * 3 * 2 = 30', 'a*b*c', 'snake_case_name', '#hashtag', '** not bold **'].forEach(function (text) {
    assert.equal(renderMarkdown(text), null, String(text));
  });
});

test('HTML in the text shows as text, and a script link is not a link', function () {
  assert.equal(renderMarkdown('**x** <img src=q onerror="p()">'),
    '<p><strong>x</strong> &lt;img src=q onerror=&quot;p()&quot;&gt;</p>');
  assert.equal(renderMarkdown('[x](javascript:alert(1))'), null);
  assert.ok(renderMarkdown('[x](https://a"onclick="p)').indexOf('href="https://a&quot;onclick=&quot;p"') > -1);
});
