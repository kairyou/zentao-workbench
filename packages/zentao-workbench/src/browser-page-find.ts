import { type RefObject, useCallback, useEffect, useRef, useState } from "react";

interface FindResult {
  ranges: Range[];
  active: number;
  reveal: boolean;
}

// Keep matches as DOM ranges. Highlighting must never rewrite React-owned text or editor DOM.
function findText(root: HTMLElement, query: string): Range[] {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const ranges: Range[] = [];
  let nodes: Text[] = [];
  const flush = () => {
    const text = nodes.map((node) => node.data).join("");
    for (const match of text.matchAll(pattern)) {
      let offset = 0;
      let start: Text | undefined;
      let startOffset = 0;
      const end = match.index + match[0].length;
      for (const node of nodes) {
        if (!start && match.index < offset + node.length) {
          start = node;
          startOffset = match.index - offset;
        }
        if (start && end <= offset + node.length) {
          const range = document.createRange();
          range.setStart(start, startOffset);
          range.setEnd(node, end - offset);
          ranges.push(range);
          break;
        }
        offset += node.length;
      }
    }
    nodes = [];
  };
  const visit = (node: Node) => {
    if (node instanceof Text) {
      nodes.push(node);
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    if (
      node.hidden ||
      node.getAttribute("aria-hidden") === "true" ||
      node.matches(
        'script, style, noscript, input, textarea, select, [contenteditable]:not([contenteditable="false"])',
      )
    ) {
      flush();
      return;
    }
    const style = getComputedStyle(node);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.contentVisibility === "hidden"
    ) {
      flush();
      return;
    }
    const boundary = node.tagName === "BR" || !["inline", "contents", ""].includes(style.display);
    if (boundary) flush();
    for (const child of node.childNodes) {
      if (
        node instanceof HTMLDetailsElement &&
        !node.open &&
        child !== node.querySelector("summary")
      )
        continue;
      visit(child);
    }
    if (boundary) flush();
  };
  visit(root);
  flush();
  return ranges;
}

function sameRange(left: Range, right: Range): boolean {
  return (
    left.startContainer === right.startContainer &&
    left.startOffset === right.startOffset &&
    left.endContainer === right.endContainer &&
    left.endOffset === right.endOffset
  );
}

function revealMatch(range: Range, scope?: HTMLElement) {
  let parent = range.startContainer.parentElement;
  // Scroll the range itself, rather than its paragraph, which can be many screens tall.
  while (parent && parent !== document.body && parent !== document.documentElement) {
    const style = getComputedStyle(parent);
    if (/(auto|scroll)/.test(style.overflowY) && parent.scrollHeight > parent.clientHeight) {
      const rect = range.getBoundingClientRect();
      const bounds = parent.getBoundingClientRect();
      if (rect.top < bounds.top || rect.bottom > bounds.bottom)
        parent.scrollTop += rect.top - bounds.top - parent.clientHeight / 2;
    }
    if (parent === scope) return;
    parent = parent.parentElement;
  }
  const rect = range.getBoundingClientRect();
  if (rect.top < 60 || rect.bottom > window.innerHeight)
    window.scrollBy({ top: rect.top - Math.max(60, window.innerHeight / 2), behavior: "instant" });
}

interface PageFindOptions {
  content: RefObject<unknown>;
  toolbar: RefObject<unknown>;
  scope?: HTMLElement | RefObject<unknown>;
  enabled?: boolean;
}

const element = (value: unknown) => (value instanceof HTMLElement ? value : undefined);

function scopeElement(scope: PageFindOptions["scope"]) {
  return element(scope && "current" in scope ? scope.current : scope);
}

function highlightRanges(name: string, ranges: Range[], priority: number) {
  if (!ranges.length || !globalThis.CSS?.highlights || typeof Highlight !== "function") return;
  const registry = CSS.highlights;
  let highlight = registry.get(name);
  if (!highlight) {
    highlight = new Highlight();
    highlight.priority = priority;
    registry.set(name, highlight);
  }
  for (const range of ranges) highlight.add(range);
  return () => {
    for (const range of ranges) highlight.delete(range);
    if (!highlight.size) registry.delete(name);
  };
}

export function useBrowserPageFind({ content, toolbar, scope, enabled = true }: PageFindOptions) {
  const returnFocus = useRef<HTMLElement>(null);
  const [opened, setOpen] = useState(false);
  const open = enabled && opened;
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<FindResult>({ ranges: [], active: 0, reveal: false });

  const focusInput = useCallback(() => {
    const input = element(toolbar.current)?.querySelector("input");
    input?.focus({ preventScroll: true });
    input?.select();
  }, [toolbar]);
  const close = useCallback(() => {
    setOpen(false);
    const target = returnFocus.current?.isConnected
      ? returnFocus.current
      : element(content.current);
    target?.focus({ preventScroll: true });
  }, [content]);
  const move = useCallback((step: number) => {
    setResult((current) => ({
      ...current,
      active: current.ranges.length
        ? (current.active + step + current.ranges.length) % current.ranges.length
        : 0,
      reveal: true,
    }));
  }, []);

  useEffect(() => {
    if (open) focusInput();
  }, [focusInput, open]);

  useEffect(() => {
    if (!enabled) return;
    const keydown = (event: KeyboardEvent) => {
      const bounds = scopeElement(scope);
      const path = event.composedPath();
      if (event.isComposing || (scope && (!bounds || !path.includes(bounds)))) return;
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f"
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (!open) {
          const root = bounds?.getRootNode();
          const focused = root instanceof ShadowRoot ? root.activeElement : document.activeElement;
          returnFocus.current = focused instanceof HTMLElement ? focused : null;
          setOpen(true);
        } else focusInput();
      } else if (open && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      } else if (
        open &&
        event.key === "Enter" &&
        path.some(
          (target) =>
            target instanceof HTMLInputElement && element(toolbar.current)?.contains(target),
        )
      ) {
        event.preventDefault();
        event.stopPropagation();
        move(event.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener("keydown", keydown, true);
    return () => window.removeEventListener("keydown", keydown, true);
  }, [close, enabled, focusInput, move, open, scope, toolbar]);

  useEffect(() => {
    const root = element(content.current);
    if (!open || !root) return;
    const update = (preserve: boolean) => {
      const ranges = findText(root, query);
      setResult((current) => {
        const previous = current.ranges[current.active];
        const active =
          preserve && previous ? ranges.findIndex((range) => sameRange(previous, range)) : 0;
        // Focus classes and draft edits also mutate the page. Refresh highlights without
        // pulling the user away from an action form to an earlier search result.
        return { ranges, active: Math.max(0, active), reveal: !preserve };
      });
    };
    update(false);
    if (!query) return;
    let timer = 0;
    const observer = new MutationObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => update(true), 120);
    });
    observer.observe(root, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden", "aria-hidden", "class", "style", "open"],
    });
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, [content, open, query]);

  useEffect(() => {
    if (!open) return;
    const clearAll = highlightRanges("page-find", result.ranges, 0);
    const active = result.ranges[result.active];
    const clearActive = active && highlightRanges("page-find-active", [active], 1);
    if (active && result.reveal) revealMatch(active, scopeElement(scope));
    return () => {
      clearActive?.();
      clearAll?.();
    };
  }, [open, result, scope]);

  const count = result.ranges.length;
  return {
    open,
    query,
    setQuery,
    close,
    move,
    hasMatches: count > 0,
    status: query && !count ? "无结果" : `${count ? result.active + 1 : 0} / ${count}`,
  };
}
