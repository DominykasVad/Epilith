export const SLUG_MAX_LENGTH = 60;

/**
 * Generates a filename slug from a page title: removes diacritics, lower-cases,
 * converts non-alphanumeric runs to `-`, trims to 60 characters, and falls back
 * to the lower-case page ID if nothing remains.
 */
export function slugifyTitle(title: string, id: string): string {
  const withoutAccents = title
    .normalize("NFKD")
    .replace(/\p{Mark}+/gu, "")
    .toLowerCase();

  const dashed = withoutAccents
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  const truncated = dashed.slice(0, SLUG_MAX_LENGTH).replace(/-+$/g, "");
  return truncated.length > 0 ? truncated : id.toLowerCase();
}
