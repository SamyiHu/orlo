export interface RelativeBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Measures `el`'s unscaled layout box relative to `ancestor`'s padding box by walking
 * `offsetParent` chains (`offsetLeft`, `offsetTop`, `offsetWidth`, `offsetHeight`).
 *
 * Unlike `getBoundingClientRect()`, this is 100% immune to CSS `transform: scale(...)`
 * pop-in animations (e.g. `adePopInUp`, `adePopInDown`, `<ModalDialog>` transitions),
 * preventing floating hover pills and sliding indicators from drifting by 2–5px once
 * the entrance animation settles at `scale(1)`.
 */
export function measureRelativeBox(
  el: HTMLElement | null,
  ancestor: HTMLElement | null
): RelativeBox | null {
  if (!el || !ancestor) return null;

  let x = 0;
  let y = 0;
  let cur: HTMLElement | null = el;
  let reached = false;
  let guard = 0;

  while (cur && guard < 24) {
    if (cur === ancestor) {
      reached = true;
      break;
    }
    x += cur.offsetLeft;
    y += cur.offsetTop;
    const parent = cur.offsetParent as HTMLElement | null;
    // Account for scroll offset only on intermediate scrollable offsetParents strictly inside `ancestor`
    if (parent && parent !== ancestor && ancestor.contains(parent)) {
      x -= parent.scrollLeft;
      y -= parent.scrollTop;
    }
    cur = parent;
    guard += 1;
  }

  if (reached) {
    return {
      x,
      y,
      width: el.offsetWidth,
      height: el.offsetHeight,
    };
  }

  // Fallback when `ancestor` is not positioned (`offsetParent` skipped past it)
  const elRect = el.getBoundingClientRect();
  const ancRect = ancestor.getBoundingClientRect();
  const scaleX =
    ancestor.offsetWidth > 0 && ancRect.width > 0 ? ancRect.width / ancestor.offsetWidth : 1;
  const scaleY =
    ancestor.offsetHeight > 0 && ancRect.height > 0 ? ancRect.height / ancestor.offsetHeight : 1;
  return {
    x: (elRect.left - ancRect.left) / scaleX + ancestor.scrollLeft,
    y: (elRect.top - ancRect.top) / scaleY + ancestor.scrollTop,
    width: el.offsetWidth || elRect.width / scaleX,
    height: el.offsetHeight || elRect.height / scaleY,
  };
}
