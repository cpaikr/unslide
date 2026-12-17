/**
 * Note targets: the text or element a note is about, captured in the reader's
 * browser and found again after a reload or rebuild.
 *
 * Each exported function is serialized into the viewer's browser script, so
 * each must stay self-contained: no imports, no references to module scope,
 * and no calls to one another. The viewer passes results between them.
 */

/** Page text with whitespace runs collapsed, and the source point of each character. */
export interface PageText {
  readonly text: string;
  readonly nodes: Text[];
  readonly offsets: number[];
}

/**
 * Collects a page's text in document order, skipping elements whose text is
 * never shown, and collapses whitespace so markup indentation does not matter.
 * A line break, or a boundary of any box that is not plain inline, reads as a
 * space, as it does on screen.
 */
export function pageText(page: Element): PageText {
  const hidden = /^(?:script|style|noscript|template|title)$/i;
  const view = page.ownerDocument.defaultView;
  const separates = (element: Element) =>
    element.localName === "br" ||
    !/^(?:inline|contents)$/.test(view?.getComputedStyle(element).display ?? "inline");
  const walker = page.ownerDocument.createTreeWalker(
    page,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      // Text the reader cannot see is not part of what they select.
      acceptNode: (node) =>
        node instanceof Element &&
        (hidden.test(node.localName) || view?.getComputedStyle(node).display === "none")
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT,
    },
  );
  let text = "";
  const nodes: Text[] = [];
  const offsets: number[] = [];
  // A space was just written, so whitespace and boundaries add nothing.
  let space = true;
  let boundary = false;
  let previous: Text | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text)) {
      // Entering an element; only matters when a word could run on.
      if (!space && !boundary && separates(node as Element)) boundary = true;
      continue;
    }
    if (previous && !space && !boundary) {
      // Leaving the elements around the previous text.
      for (
        let at: Element | null = previous.parentElement;
        at && at !== page && !at.contains(node);
        at = at.parentElement
      ) {
        if (separates(at)) {
          boundary = true;
          break;
        }
      }
    }
    if (previous && !space && boundary) {
      // The space maps to the last character before it, keeping points in order.
      space = true;
      text += " ";
      nodes.push(previous);
      offsets.push(previous.data.length - 1);
    }
    boundary = false;
    const data = node.data;
    for (let offset = 0; offset < data.length; offset += 1) {
      const character = data[offset]!;
      if (/\s/.test(character)) {
        if (space) continue;
        space = true;
        text += " ";
      } else {
        space = false;
        text += character;
      }
      nodes.push(node);
      offsets.push(offset);
    }
    if (data.length > 0) previous = node;
  }
  return { text, nodes, offsets };
}

/**
 * The text a range covers within `index`, with up to 32 characters of context
 * on each side, or null when it covers no visible character.
 */
export function quoteRange(
  index: PageText,
  range: Range,
): { quote: string; prefix: string; suffix: string } | null {
  const { text, nodes, offsets } = index;
  // Characters are in document order, so each boundary splits them once.
  const firstWhere = (test: (position: number) => boolean): number => {
    let low = 0;
    let high = text.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (test(middle)) high = middle;
      else low = middle + 1;
    }
    return low;
  };
  const start = firstWhere((i) => range.comparePoint(nodes[i]!, offsets[i]!) >= 0);
  const end = firstWhere((i) => range.comparePoint(nodes[i]!, offsets[i]! + 1) > 0);
  let from = start;
  let to = end;
  while (from < to && text[from] === " ") from += 1;
  while (to > from && text[to - 1] === " ") to -= 1;
  if (from >= to) return null;
  return {
    quote: text.slice(from, to),
    prefix: text.slice(Math.max(0, from - 32), from),
    suffix: text.slice(to, to + 32),
  };
}

/**
 * Finds a quote again: of its occurrences, the one whose surroundings best
 * match the saved context, as a range. Among equally good matches, `distance`
 * picks the closest, such as to the note's saved point. Null when the text is
 * gone.
 */
export function findQuote(
  index: PageText,
  target: { quote: string; prefix: string; suffix: string },
  distance?: (range: Range) => number,
): Range | null {
  const { text, nodes, offsets } = index;
  const rangeAt = (at: number) => {
    const last = at + target.quote.length - 1;
    const range = nodes[at]!.ownerDocument.createRange();
    range.setStart(nodes[at]!, offsets[at]!);
    range.setEnd(nodes[last]!, offsets[last]! + 1);
    return range;
  };
  let best: number[] = [];
  let bestScore = -1;
  for (let at = text.indexOf(target.quote); at >= 0; at = text.indexOf(target.quote, at + 1)) {
    let score = 0;
    const before = text.slice(0, at);
    while (
      score < target.prefix.length &&
      before[before.length - 1 - score] === target.prefix[target.prefix.length - 1 - score]
    ) {
      score += 1;
    }
    const after = text.slice(at + target.quote.length);
    let matched = 0;
    while (matched < target.suffix.length && after[matched] === target.suffix[matched]) {
      matched += 1;
    }
    score += matched;
    if (score > bestScore) {
      best = [at];
      bestScore = score;
    } else if (score === bestScore) {
      best.push(at);
    }
  }
  const ranges = best.map(rangeAt);
  if (!distance || ranges.length < 2) return ranges[0] ?? null;
  const distances = ranges.map(distance);
  return ranges[distances.indexOf(Math.min(...distances))] ?? null;
}

/**
 * A `:scope`-relative path of tag names and child positions from the page to
 * the element, or null for the page itself or a name a selector cannot hold.
 */
export function elementPath(page: Element, element: Element): string | null {
  const steps: string[] = [];
  for (let current = element; current !== page;) {
    const parent = current.parentElement;
    if (!parent || !/^[a-z][\w-]*$/i.test(current.localName)) return null;
    steps.unshift(
      `${current.localName}:nth-child(${Array.from(parent.children).indexOf(current) + 1})`,
    );
    current = parent;
  }
  return steps.length > 0 ? `:scope > ${steps.join(" > ")}` : null;
}

/** The element at a saved path, or null when the page no longer has it. */
export function findElement(page: Element, selector: string): Element | null {
  try {
    return page.querySelector(selector);
  } catch {
    return null;
  }
}

/**
 * The line boxes of the text a range covers, without the boxes of elements it
 * contains whole, which would cover blocks rather than text.
 */
export function textRects(range: Range): DOMRect[] {
  const root = range.commonAncestorContainer;
  const rects: DOMRect[] = [];
  const add = (node: Text) => {
    const part = node.ownerDocument.createRange();
    part.selectNodeContents(node);
    if (node === range.startContainer) part.setStart(node, range.startOffset);
    if (node === range.endContainer) part.setEnd(node, range.endOffset);
    for (const rect of Array.from(part.getClientRects())) {
      if (rect.width > 0.5 && rect.height > 0.5) rects.push(rect);
    }
  };
  if (root.nodeType === Node.TEXT_NODE) {
    add(root as Text);
    return rects;
  }
  const walker = root.ownerDocument!.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (range.intersectsNode(node)) add(node as Text);
  }
  return rects;
}

/**
 * The element a reader most likely means at a pointer target: the deepest one
 * at least 20 px wide and tall, or an SVG shape at least 20 px long such as a
 * chart line, even a straight one, otherwise its nearest such ancestor; the page when none
 * qualifies. The rule follows the live mode of impeccable
 * (github.com/pbakaus/impeccable, Apache-2.0), with the SVG allowance added.
 */
export function detectElement(page: Element, hit: Element): Element {
  const skipped = /^(?:script|style|link|meta|noscript|template|br|wbr)$/i;
  for (
    let current: Element | null = hit;
    current && current !== page;
    current = current.parentElement
  ) {
    if (skipped.test(current.localName)) continue;
    const box = current.getBoundingClientRect();
    const long = Math.max(box.width, box.height);
    const short = Math.min(box.width, box.height);
    // A straight SVG line has no height or width of its own, only its stroke.
    if (long >= 20 && (short >= 20 || current instanceof SVGElement)) {
      return current;
    }
  }
  return page;
}
