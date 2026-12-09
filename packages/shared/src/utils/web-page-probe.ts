// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The page probe: a small script the Server adds to a stored HTML page when
 * the application frames it. The page runs in an opaque origin, so the
 * application can read neither its pixels nor its document; the probe answers
 * for it. Asked about a rectangle, it reports the text and the element the
 * rectangle covers and the document as it stands, from which the application
 * draws a picture of what the person saw.
 *
 * Everything the probe returns is the page's own word: the page can script
 * its window and answer in the probe's place. The application treats a result
 * as untrusted text and markup, never as an instruction.
 */

/** Application to page: report what a rectangle of the viewport covers. */
export const WEB_PAGE_PROBE_REQUEST = 'huabu:page-probe';
/** Page to application: the answer to one request. */
export const WEB_PAGE_PROBE_RESULT = 'huabu:page-probe-result';
/** Application to page: scroll the document by a distance. */
export const WEB_PAGE_SCROLL_BY = 'huabu:page-scroll-by';
/** Page to application: the document was scrolled, or the probe has started. */
export const WEB_PAGE_SCROLLED = 'huabu:page-scrolled';

/** Query parameter that asks the artifact route for a page with the probe. */
export const WEB_PAGE_PROBE_QUERY = 'probe';

/** Largest document, in characters, the probe sends back. */
export const WEB_PAGE_PROBE_MAX_MARKUP = 2 * 1024 * 1024;
/** Longest quotation the probe sends back. */
export const WEB_PAGE_PROBE_MAX_TEXT = 4000;

/** A rectangle in the page's viewport, in CSS pixels. */
export interface WebPageProbeBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface WebPageProbeRequest {
  type: typeof WEB_PAGE_PROBE_REQUEST;
  id: string;
  /** Absent to ask about the whole viewport. */
  box?: WebPageProbeBox;
}

export interface WebPageProbeResult {
  type: typeof WEB_PAGE_PROBE_RESULT;
  id: string;
  /** The blocks of text the rectangle touches, joined by blank lines. */
  text: string;
  /** Up to 80 characters of the block before the first one touched. */
  contextBefore: string;
  /** Up to 80 characters of the block after the last one touched. */
  contextAfter: string;
  /** Selector path of the element that holds what the rectangle covers. */
  element: string;
  /** The document as it stands, as HTML, or empty when it is too large. */
  html: string;
  scrollX: number;
  scrollY: number;
  /** The viewport's layout size. */
  width: number;
  height: number;
  /** Whether the page is shown in the dark colour scheme. */
  dark: boolean;
}

export interface WebPageScrolled {
  type: typeof WEB_PAGE_SCROLLED;
  scrollX: number;
  scrollY: number;
}

/**
 * The probe's source. Plain ES5 so it runs in whatever the page targets, and
 * self-contained: it shares nothing with the page but the window.
 */
export const WEB_PAGE_PROBE_SCRIPT = `(function () {
  if (window.parent === window || window.__huabuPageProbe) return;
  window.__huabuPageProbe = true;
  var MAX_MARKUP = ${WEB_PAGE_PROBE_MAX_MARKUP};
  var MAX_TEXT = ${WEB_PAGE_PROBE_MAX_TEXT};
  var CONTEXT = 80;
  function tidy(text) { return text.replace(/\\s+/g, ' ').replace(/^ | $/g, ''); }
  // A rectangle counts as touching a line of text when it covers more than
  // its edge: a third of the line's height and a few pixels of its width.
  function touches(rect, box) {
    var w = Math.min(rect.right, box.right) - Math.max(rect.left, box.left);
    var h = Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top);
    return w >= 3 && h >= Math.min(6, (rect.bottom - rect.top) / 3);
  }
  // The block a run of text belongs to: its nearest ancestor that is not
  // laid out inline, or in a drawing its text element.
  function blockOf(node) {
    var el = node.parentElement;
    while (el && el !== document.body && el !== document.documentElement) {
      if (el.namespaceURI === 'http://www.w3.org/2000/svg') {
        if (el.localName === 'text') return el;
      } else {
        var display = getComputedStyle(el).display;
        if (display.indexOf('inline') !== 0 && display !== 'contents') return el;
      }
      el = el.parentElement;
    }
    return el || document.body;
  }
  // An id or class is written as CSS would read it back: \`md:text-lg\` and
  // \`w-[200px]\` hold characters a selector gives another meaning.
  function token(value) {
    if (window.CSS && CSS.escape) return CSS.escape(value);
    return value.replace(/[^a-zA-Z0-9_\\u00a0-\\uffff-]/g, '\\\\$&');
  }
  function step(el) {
    var name = el.localName;
    if (el.id) return name + '#' + token(el.id);
    var classes = (el.getAttribute('class') || '').replace(/^\\s+|\\s+$/g, '');
    var names = classes ? classes.split(/\\s+/).slice(0, 3) : [];
    // Siblings the step would also match are told apart by their order, so
    // the second of two cards is not reported as the first.
    var index = 1, same = 0, alike = 0, sibling = el.parentElement ? el.parentElement.firstElementChild : null;
    for (; sibling; sibling = sibling.nextElementSibling) {
      if (sibling.localName !== name) continue;
      same++;
      if (sibling === el) index = same;
      var shares = true;
      for (var n = 0; n < names.length; n++) if (!sibling.classList.contains(names[n])) shares = false;
      if (shares) alike++;
    }
    var base = names.length ? name + '.' + names.map(token).join('.') : name;
    return alike > 1 ? base + ':nth-of-type(' + index + ')' : base;
  }
  function pathOf(el) {
    var steps = [];
    for (; el && el !== document.documentElement && steps.length < 5; el = el.parentElement) {
      steps.unshift(step(el));
      if (el.id || el === document.body) break;
    }
    return steps.join(' > ').slice(0, 300);
  }
  function commonAncestor(elements) {
    var common = elements[0];
    for (var i = 1; i < elements.length && common; i++) {
      while (common && !common.contains(elements[i])) common = common.parentElement;
    }
    return common || document.body;
  }
  function read(box) {
    var blocks = [], byElement = [];
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    var node;
    while ((node = walker.nextNode())) {
      var el, at;
      // White space between inline elements and a line break both keep the
      // words around them apart, in a block that already has text.
      if (node.nodeType === 1 ? node.localName === 'br' : !tidy(node.nodeValue)) {
        at = byElement.indexOf(blockOf(node));
        if (at >= 0) blocks[at].text += ' ';
        continue;
      }
      if (node.nodeType === 1) continue;
      // Text that is laid out but not shown is not on the page.
      if (node.parentElement && getComputedStyle(node.parentElement).visibility !== 'visible') continue;
      var range = document.createRange();
      range.selectNodeContents(node);
      var rects = range.getClientRects();
      if (!rects.length) continue;
      el = blockOf(node);
      at = byElement.indexOf(el);
      if (at < 0) { at = blocks.length; byElement.push(el); blocks.push({ el: el, text: '', touched: false }); }
      blocks[at].text += node.nodeValue;
      if (blocks[at].touched) continue;
      for (var i = 0; i < rects.length; i++) {
        if (touches(rects[i], box)) { blocks[at].touched = true; break; }
      }
    }
    var first = -1, last = -1, picked = [], elements = [];
    for (var b = 0; b < blocks.length; b++) {
      if (!blocks[b].touched) continue;
      if (first < 0) first = b;
      last = b;
      picked.push(tidy(blocks[b].text));
      elements.push(blocks[b].el);
    }
    var element;
    if (elements.length) element = commonAncestor(elements);
    else {
      element = document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2) || document.body;
    }
    return {
      text: picked.join('\\n\\n').slice(0, MAX_TEXT),
      contextBefore: first > 0 ? tidy(blocks[first - 1].text).slice(-CONTEXT) : '',
      contextAfter: last >= 0 && last + 1 < blocks.length ? tidy(blocks[last + 1].text).slice(0, CONTEXT) : '',
      element: pathOf(element)
    };
  }
  // The document as it stands: what scripts drew is kept, the scripts are
  // not, and what only the live page holds is written into the markup.
  function snapshot() {
    var live = document.documentElement, clone = live.cloneNode(true), i, r, css;
    // The picture is drawn from the document's top and moved by the scroll,
    // which would carry off what is fixed to the viewport: it is moved back.
    var sx = window.scrollX, sy = window.scrollY;
    // The translation that keeps a fixed element where it is shown, added to
    // any it already has, or nothing for an element that is not fixed.
    function stay(el) {
      if (!(sx || sy)) return '';
      var style = getComputedStyle(el);
      if (style.position !== 'fixed') return '';
      var own = style.translate && style.translate !== 'none' ? style.translate.split(' ') : [];
      return ';translate:calc(' + (own[0] || '0px') + ' + ' + sx + 'px) calc(' + (own[1] || '0px') + ' + ' + sy + 'px)' + (own[2] ? ' ' + own[2] : '');
    }
    if (sx || sy) {
      var every = live.querySelectorAll('*'), twins = clone.querySelectorAll('*');
      for (i = 0; i < every.length && i < twins.length; i++) {
        var kept = stay(every[i]);
        if (kept) twins[i].setAttribute('style', (twins[i].getAttribute('style') || '') + kept);
      }
    }
    // Rules a script added to a style sheet live in the sheet, not in its
    // text, so each sheet is written out as it now reads.
    var sheets = live.querySelectorAll('style'), written = clone.querySelectorAll('style');
    for (i = 0; i < sheets.length && i < written.length; i++) {
      try {
        var rules = sheets[i].sheet && sheets[i].sheet.cssRules;
        if (!rules) continue;
        for (css = '', r = 0; r < rules.length; r++) css += rules[r].cssText + '\\n';
        written[i].textContent = css;
      } catch (error) {}
    }
    var adopted = document.adoptedStyleSheets || [];
    for (i = 0; i < adopted.length; i++) {
      try {
        for (css = '', r = 0; r < adopted[i].cssRules.length; r++) css += adopted[i].cssRules[r].cssText + '\\n';
        var extra = document.createElement('style');
        extra.textContent = css;
        (clone.querySelector('head') || clone).appendChild(extra);
      } catch (error) {}
    }
    var canvases = live.querySelectorAll('canvas'), copies = clone.querySelectorAll('canvas');
    for (i = 0; i < canvases.length && i < copies.length; i++) {
      var image = document.createElement('img');
      try { image.setAttribute('src', canvases[i].toDataURL('image/png')); } catch (error) { continue; }
      // The picture stands exactly where the canvas does: every computed
      // property is carried over, since rules that select a canvas no longer
      // apply to it. The size is the layout size, before any transform, so
      // the canvas's own transform and its ancestors' apply once.
      var computed = getComputedStyle(canvases[i]);
      for (css = '', r = 0; r < computed.length; r++) css += computed[r] + ':' + computed.getPropertyValue(computed[r]) + ';';
      image.setAttribute('style', css + stay(canvases[i]));
      if (canvases[i].id) image.setAttribute('id', canvases[i].id);
      copies[i].parentNode.replaceChild(image, copies[i]);
    }
    var fields = live.querySelectorAll('input, textarea, select'), copied = clone.querySelectorAll('input, textarea, select');
    for (i = 0; i < fields.length && i < copied.length; i++) {
      var field = fields[i], copy = copied[i];
      if (field.localName === 'textarea') copy.textContent = field.value;
      else if (field.localName === 'select') {
        for (var o = 0; o < field.options.length && o < copy.options.length; o++) {
          if (field.options[o].selected) copy.options[o].setAttribute('selected', '');
          else copy.options[o].removeAttribute('selected');
        }
      } else if (field.type === 'checkbox' || field.type === 'radio') {
        if (field.checked) copy.setAttribute('checked', ''); else copy.removeAttribute('checked');
      } else if (field.type !== 'password' && field.type !== 'file') copy.setAttribute('value', field.value);
    }
    var scripts = clone.querySelectorAll('script, noscript');
    for (i = 0; i < scripts.length; i++) scripts[i].parentNode.removeChild(scripts[i]);
    var html = '<!doctype html>' + clone.outerHTML;
    return html.length > MAX_MARKUP ? '' : html;
  }
  function scrolled() {
    parent.postMessage({ type: '${WEB_PAGE_SCROLLED}', scrollX: window.scrollX, scrollY: window.scrollY }, '*');
  }
  window.addEventListener('message', function (event) {
    if (event.source !== parent) return;
    var message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.type === '${WEB_PAGE_SCROLL_BY}') {
      window.scrollBy(Number(message.x) || 0, Number(message.y) || 0);
      return;
    }
    if (message.type !== '${WEB_PAGE_PROBE_REQUEST}') return;
    var box = message.box || { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    var found = message.box ? read(box) : { text: '', contextBefore: '', contextAfter: '', element: 'body' };
    parent.postMessage({
      type: '${WEB_PAGE_PROBE_RESULT}', id: String(message.id),
      text: found.text, contextBefore: found.contextBefore, contextAfter: found.contextAfter,
      element: found.element, html: snapshot(),
      scrollX: window.scrollX, scrollY: window.scrollY,
      width: window.innerWidth, height: window.innerHeight,
      dark: !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
    }, '*');
  });
  var waiting = false;
  window.addEventListener('scroll', function () {
    if (waiting) return;
    waiting = true;
    requestAnimationFrame(function () { waiting = false; scrolled(); });
  }, { passive: true });
  scrolled();
})();`;

/**
 * A stored HTML page with the probe added, at the very end. A script after
 * the document's closing tags is still parsed into its body, after the page's
 * own scripts, and appending needs no search of the markup: text that only
 * looks like a closing tag, in a script's string or a comment, is never
 * mistaken for one.
 */
export function injectWebPageProbe(html: string): string {
  return `${html}<script data-huabu-page-probe>${WEB_PAGE_PROBE_SCRIPT}</script>`;
}
