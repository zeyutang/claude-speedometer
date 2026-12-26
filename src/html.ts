// Markup shared by the parts of the stats tab.

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Attributes giving an element the page's own tooltip. The same text is its
 *  accessible description, the part of a native title that assistive tech
 *  reads. */
export function tip(text: string): string {
  const t = escapeHtml(text);
  return ` data-tip="${t}" aria-description="${t}"`;
}
