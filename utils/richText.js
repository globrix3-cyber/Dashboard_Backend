// Product descriptions may contain simple formatting (bold, italic, underline, lists).
// Anything else (scripts, links, styles, attributes) is stripped before it is saved.
const sanitizeHtml = require('sanitize-html');

const OPTIONS = {
  allowedTags: ['b', 'strong', 'i', 'em', 'u', 'ul', 'ol', 'li', 'p', 'br'],
  allowedAttributes: {},
  disallowedTagsMode: 'discard',
  nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript', 'iframe', 'object', 'embed', 'svg', 'math', 'template'],
};

// Plain text (older descriptions, API users) is stored unchanged; only text containing tags is cleaned.
function cleanDescription(value) {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string') return undefined; // arrays/objects are never valid descriptions: ignore them
  if (!/<\s*\/?\s*[a-z!]/i.test(value)) return value;
  return sanitizeHtml(value, OPTIONS).trim();
}

module.exports = { cleanDescription };
