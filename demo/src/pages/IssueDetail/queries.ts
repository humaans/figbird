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
    // A list may already have the full issue. A cold get uses GET /issues/:id.
    .get(id)
    .related('creator')
    .related('assignee')
    .related('team')
    // Junction rows for removing individual labels; transparent two-hop
    // `.related('labels')` below still gives Label[] directly for rendering.
    .related('issueLabels')
    .related('labels'),
)

// Load the whole thread for this issue. Reactions have their own membership.
export const issueCommentsQuery = defineQuery(({ id }: { id: number }) =>
  q.comments
    .where({ issueId: id })
    .all()
    .related('author')
    .related('reactions', r => r.related('user')),
)

// The editor needs the full ordered task list to choose the next position.
export const issueTasksQuery = defineQuery(({ id }: { id: number }) =>
  q.tasks.where({ issueId: id }).orderBy('position', 'asc').all().related('assignee'),
)

export function issueDetailRouteQueries({ params }: RoutePrepareContext) {
  const id = Number(params.id)
  if (!Number.isFinite(id)) return []

  return [issueDetailQuery({ id }), issueTasksQuery({ id }), issueCommentsQuery({ id })]
}
