/**
 * The records kept attached to a history: Galaxy pages named after the session that owns each, so
 * a session the browser no longer holds can be found again through its history.
 */
import { query, type Galaxy } from "./galaxy";

type Page = Record<string, any>;

const SLUG_PREFIX = "notebook-";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const slugForSession = (sessionId: string) => `${SLUG_PREFIX}${sessionId}`;

export const titleForSession = (sessionId: string) => `Notebook (${sessionId.slice(0, 8)})`;

/**
 * A record attached to a history: the session that owns it, found again through the
 * history it was started on once the browser holds nothing of that session.
 */
export interface RecordSummary {
  pageId: string;
  sessionId: string;
  title: string;
  created: string;
  updated: string;
}

/** The records Galaxy keeps attached to `historyId`, most recently updated first. */
export async function recordsOn(galaxy: Galaxy, historyId: string): Promise<RecordSummary[]> {
  const pages: unknown = await galaxy.get(`api/pages${query({ history_id: historyId })}`);
  return (Array.isArray(pages) ? (pages as Page[]) : [])
    .flatMap((page) => {
      const slug = typeof page.slug === "string" ? page.slug : "";
      const session = slug.startsWith(SLUG_PREFIX) ? slug.slice(SLUG_PREFIX.length) : "";
      return UUID.test(session) && !page.deleted
        ? [
            {
              pageId: String(page.id),
              sessionId: session,
              title: String(page.title ?? page.slug),
              created: String(page.create_time ?? ""),
              updated: String(page.update_time ?? ""),
            },
          ]
        : [];
    })
    .sort((a, b) => b.updated.localeCompare(a.updated));
}
