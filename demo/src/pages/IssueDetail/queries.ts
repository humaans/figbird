/**
 * Named queries for the issue detail screen.
 *
 * These live in the eagerly imported layer so the route's `queries` declaration
 * can warm them in parallel with the screen module's `import()`. The screen reads
 * them with the same definitions and hits the same cache entries.
 */

import { defineQuery, q } from '../../figbird'
import type { RoutePrepareContext } from 'react-space-router'

// Args here come from typed code (the route coerces the URL param first),
// so the plain typed-args form is enough. Pass a zod/valibot/arktype schema as the
// middle argument when args arrive from untrusted sources.

/** Required to render the issue header/meta. */
export const issueDetailQuery = defineQuery(({ id }: { id: number }) =>
  q.issues
    // `.get(id)` fetches via the resource endpoint (GET /issues/:id) — the
    // pk-lookup spelling; "first match of a filter" is `.where().limit(1)`.
    .get(id)
    .related('creator')
    .related('assignee')
    .related('team')
    // Junction rows for removing individual labels; transparent two-hop
    // `.related('labels')` below still gives Label[] directly for rendering.
    .related('issueLabels')
    .related('labels'),
)

/**
 * Declared alongside the detail query so the comment thread lands warm.
 * Deliberately unwindowed (no sort/limit): the query classifies local-exact, so a
 * teammate's new comment, reply, or reaction merges straight from the socket
 * event — no refetch. Reactions nest `.related('user')` to show real names from
 * the preloaded users cache with zero extra network calls.
 */
export const issueCommentsQuery = defineQuery(({ id }: { id: number }) =>
  q.comments
    .where({ issueId: id })
    .related('author')
    .related('reactions', r => r.related('user')),
)

/** A local-exact task set; assignees resolve from the preloaded users cache. */
export const issueTasksQuery = defineQuery(({ id }: { id: number }) =>
  q.tasks.where({ issueId: id }).orderBy('position', 'asc').related('assignee'),
)

export function issueDetailRouteQueries({ params }: RoutePrepareContext) {
  const id = Number(params.id)
  if (!Number.isFinite(id)) return []

  return [issueDetailQuery({ id }), issueTasksQuery({ id }), issueCommentsQuery({ id })]
}
