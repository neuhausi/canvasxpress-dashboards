/**
 * A small Markdown renderer for text panels: headings, bold, italic, inline
 * code, links, bullet and numbered lists, paragraphs and line breaks. The text
 * is escaped first, so the only tags in the result are the ones made here and
 * any HTML in the source shows as text.
 *
 * @module markdown
 */

var MD_HEADING = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
var MD_ITEM = /^\s{0,3}(?:([-*+])|\d{1,3}[.)])\s+(.+)$/;
var MD_CODE = /`([^`\n]+)`/g;
var MD_LINK = /\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:|\/|#)[^\s)]*)\)/g;
var MD_BOLD = /\*\*([^\s*](?:[^\n]*?[^\s*])?)\*\*/g;
// A single * is emphasis only around a word ("*this*"), never in "5 * 3 * 2".
var MD_ITALIC = /(^|[^\w*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?![\w*])/g;

/**
 * Escape text for HTML.
 * @param {string} text - Raw text.
 * @returns {string} Escaped text.
 * @private
 */
function escapeMarkdownText(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Render the inline marks of one line.
 * @param {string} line - Raw text.
 * @returns {string} HTML.
 * @private
 */
function markdownInline(line) {
  var kept = [];
  // Code and links are set aside so the emphasis marks inside them stay literal.
  function keep(html) { kept.push(html); return '\u0000' + (kept.length - 1) + '\u0000'; }
  var out = escapeMarkdownText(line.replace(/\u0000/g, ''))
    .replace(MD_CODE, function (match, code) { return keep('<code>' + code + '</code>'); })
    .replace(MD_LINK, function (match, label, url) {
      return keep('<a href="' + url + '" target="_blank" rel="noopener">') + label + keep('</a>');
    })
    .replace(MD_BOLD, '<strong>$1</strong>')
    .replace(MD_ITALIC, '$1<em>$2</em>');
  return out.replace(/\u0000(\d+)\u0000/g, function (match, i) { return kept[Number(i)]; });
}

/**
 * Render Markdown text as HTML.
 * @param {string} text - The panel's text.
 * @returns {(string|null)} The HTML, or null when the text holds no Markdown
 *   (it is then shown exactly as written).
 * @public
 */
export function renderMarkdown(text) {
  var lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
  var out = [];
  var paragraph = [];
  var list = null;
  var marked = false;

  function flush() {
    if (paragraph.length) out.push('<p>' + paragraph.join('<br>') + '</p>');
    if (list) out.push('<' + list.tag + '>' + list.items.join('') + '</' + list.tag + '>');
    paragraph = [];
    list = null;
  }

  lines.forEach(function (line) {
    var heading = MD_HEADING.exec(line);
    var item = heading ? null : MD_ITEM.exec(line);
    if (heading) {
      flush();
      marked = true;
      out.push('<h' + heading[1].length + '>' + markdownInline(heading[2]) + '</h' + heading[1].length + '>');
    } else if (item) {
      var tag = item[1] ? 'ul' : 'ol';
      if (paragraph.length || (list && list.tag !== tag)) flush();
      marked = true;
      list = list || { tag: tag, items: [] };
      list.items.push('<li>' + markdownInline(item[2]) + '</li>');
    } else if (!line.trim()) {
      flush();
    } else {
      if (list) flush();
      var html = markdownInline(line.trim());
      if (html !== escapeMarkdownText(line.trim())) marked = true;
      paragraph.push(html);
    }
  });
  flush();
  return marked ? out.join('') : null;
}
