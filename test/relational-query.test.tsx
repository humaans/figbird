import { TestClock, flushTasks } from './clock.js'
import { useLayoutEffect } from 'react'
import EventEmitter from 'events'
import test from 'ava'
import React from 'react'
import { renderToString } from 'react-dom/server'
import {
  createSchema,
  createHooks,
  cursorPagination,
  defineQuery,
  FeathersAdapter,
  Figbird,
  matcher,
  service,
  useFind,
  useQuery,
  useQueryResult,
  type FigbirdEvent,
  type QueryBuilder,
  type StandardSchemaV1,
} from '../lib'
import { compileRelations } from '../lib/core/relationPlan.js'
import { REACT_19, dom, it } from './dom.js'
import { createTestApp, mockFeathers, waitFor } from './helpers'

// Tagged-union variant of useQuery — the shape the deleted useRelationalQuery had.
function useStatusQuery<
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  B extends QueryBuilder<any, any, any, any, any, any>,
>(query: B, options: { skip?: boolean } = {}) {
  return useQueryResult(query, { ...options, suspense: false })
}

// Passthrough Standard Schema validator — used by `defineQuery` tests below to satisfy
// the `argsSchema` parameter without exercising actual validation logic.
function passthrough<T>(): StandardSchemaV1<T, T> {
  return {
    '~standard': {
      version: 1,
      vendor: 'test-passthrough',
      validate: (input: unknown) => ({ value: input as T }),
    },
  }
}

// ============================================================================
// Test Types
// ============================================================================

interface Issue {
  id: number
  title: string
  status: string
  creatorId: number
}

interface IssueService {
  item: Issue
}

interface Comment {
  id: number
  issueId: number
  authorId: number
  body: string
}

interface CommentService {
  item: Comment
}

interface User {
  id: number
  name: string
  email: string
}

interface UserService {
  item: User
}

interface Reaction {
  id: number
  commentId: number
  userId: number
  emoji: string
}

interface ReactionService {
  item: Reaction
}

interface Company {
  id: number
  name: string
}

interface CompanyService {
  item: Company
}

interface Department {
  id: number
  companyId: number
  name: string
  archived: boolean
}

interface DepartmentService {
  item: Department
}

interface Employee {
  id: number
  companyId: number
  name: string
  status: 'active' | 'inactive'
  startDate?: string
}

interface EmployeeService {
  item: Employee
}

interface Employment {
  id: number
  personId: number
  effectiveAt: string
  title: string
}

interface EmploymentService {
  item: Employment
}

interface ProfilePerson {
  id: number
  name: string
  status: 'active' | 'inactive'
  managerId?: number
  startDate?: string
}

interface ProfilePersonService {
  item: ProfilePerson
}

interface ProfileEmployment {
  id: number
  personId: number
  effectiveAt: string
  title: string
}

interface ProfileEmploymentService {
  item: ProfileEmployment
}

interface TimeAwayPeriod {
  id: number
  personId: number
  balance: number
}

interface TimeAwayPeriodService {
  item: TimeAwayPeriod
}

interface Membership {
  id: number
  personId: number
  teamId: number
}

interface MembershipService {
  item: Membership
}

interface Team {
  id: number
  name: string
}

interface TeamService {
  item: Team
}

// ============================================================================
// Test Schema with Relationships
// ============================================================================

const schema = createSchema({
  services: {
    issues: service<IssueService>(),
    comments: service<CommentService>(),
    users: service<UserService>(),
    reactions: service<ReactionService>(),
  },
  relationships: {
    issues: ({ one: oneRel, many: manyRel }) => ({
      comments: manyRel({
        sourceField: 'id',
        destService: 'comments',
        destField: 'issueId',
      }),
      creator: oneRel({
        sourceField: 'creatorId',
        destService: 'users',
        destField: 'id',
      }),
    }),
    comments: ({ one: oneRel, many: manyRel }) => ({
      author: oneRel({
        sourceField: 'authorId',
        destService: 'users',
        destField: 'id',
      }),
      reactions: manyRel({
        sourceField: 'id',
        destService: 'reactions',
        destField: 'commentId',
      }),
    }),
  },
})

// ============================================================================
// Mock Feathers with Multiple Services
// ============================================================================

function createApp(clock?: TestClock) {
  return createTestApp(
    schema,
    {
      issues: {
        data: {
          1: { id: 1, title: 'First issue', status: 'open', creatorId: 1 },
          2: { id: 2, title: 'Second issue', status: 'closed', creatorId: 2 },
          3: { id: 3, title: 'Third issue', status: 'open', creatorId: 1 },
        },
      },
      comments: {
        data: {
          1: { id: 1, issueId: 1, authorId: 2, body: 'First comment on issue 1' },
          2: {
            id: 2,
            issueId: 1,
            authorId: 1,
            body: 'Second comment on issue 1',
          },
          3: { id: 3, issueId: 2, authorId: 1, body: 'Comment on issue 2' },
        },
      },
      users: {
        data: {
          1: { id: 1, name: 'Alice', email: 'alice@example.com' },
          2: { id: 2, name: 'Bob', email: 'bob@example.com' },
        },
      },
      reactions: {
        data: {
          1: { id: 1, commentId: 1, userId: 1, emoji: '👍' },
          2: { id: 2, commentId: 1, userId: 2, emoji: '❤️' },
          3: { id: 3, commentId: 2, userId: 2, emoji: '🎉' },
        },
      },
    },
    clock ? { clock } : {},
  )
}

const exactQuerySchema = createSchema({
  services: {
    companies: service<CompanyService>(),
    departments: service<DepartmentService>(),
    people: service<EmployeeService>(),
    employments: service<EmploymentService>(),
  },
  relationships: {
    companies: ({ many: manyRel }) => ({
      departments: manyRel({
        sourceField: 'id',
        destService: 'departments',
        destField: 'companyId',
      }),
      people: manyRel({
        sourceField: 'id',
        destService: 'people',
        destField: 'companyId',
      }),
    }),
    people: ({ one: oneRel }) => ({
      currentEmployment: oneRel({
        sourceField: 'id',
        destService: 'employments',
        destField: 'personId',
      }),
    }),
  },
})

const profileQuerySchema = createSchema({
  services: {
    people: service<ProfilePersonService>(),
    employments: service<ProfileEmploymentService>(),
  },
  relationships: {
    people: ({ one: oneRel, many: manyRel }) => ({
      manager: oneRel({
        sourceField: 'managerId',
        destService: 'people',
        destField: 'id',
      }),
      directReports: manyRel({
        sourceField: 'id',
        destService: 'people',
        destField: 'managerId',
      }),
      currentEmployment: oneRel({
        sourceField: 'id',
        destService: 'employments',
        destField: 'personId',
      }),
    }),
  },
})

const serverProjectionQuerySchema = createSchema({
  services: {
    timeAwayPeriods: service<TimeAwayPeriodService>(),
  },
})

const membershipQuerySchema = createSchema({
  services: {
    people: service<ProfilePersonService>(),
    memberships: service<MembershipService>(),
    teams: service<TeamService>(),
  },
  relationships: {
    people: ({ many: manyRel }) => ({
      memberships: manyRel({
        sourceField: 'id',
        destService: 'memberships',
        destField: 'personId',
      }),
    }),
    memberships: ({ one: oneRel }) => ({
      team: oneRel({
        sourceField: 'teamId',
        destService: 'teams',
        destField: 'id',
      }),
    }),
  },
})

function createExactQueryApp() {
  const services = {
    companies: {
      data: {
        1: { id: 1, name: 'Acme' },
      },
    },
    departments: {
      data: {
        1: { id: 1, companyId: 1, name: 'Engineering', archived: false },
        2: { id: 2, companyId: 1, name: 'Legacy', archived: true },
      },
    },
    people: {
      data: {
        1: { id: 1, companyId: 1, name: 'Alice', status: 'active' },
        2: { id: 2, companyId: 1, name: 'Bob', status: 'inactive' },
      },
    },
    employments: {
      data: {
        1: { id: 1, personId: 1, effectiveAt: '2024-01-01', title: 'Old role' },
        2: {
          id: 2,
          personId: 1,
          effectiveAt: '2025-04-23',
          title: 'Current role',
        },
        3: {
          id: 3,
          personId: 2,
          effectiveAt: '2025-04-23',
          title: 'Inactive role',
        },
      },
    },
  }
  return createTestApp(exactQuerySchema, services, { queryAwareFind: true })
}

function createWindowQueryApp() {
  const services = {
    companies: {
      data: {
        1: { id: 1, name: 'Acme' },
        2: { id: 2, name: 'Globex' },
      },
    },
    departments: {
      data: {},
    },
    people: {
      data: {
        1: {
          id: 1,
          companyId: 1,
          name: 'Alice',
          status: 'active',
          startDate: '2025-04-01',
        },
        2: {
          id: 2,
          companyId: 1,
          name: 'Bob',
          status: 'active',
          startDate: '2025-03-01',
        },
        3: {
          id: 3,
          companyId: 1,
          name: 'Cara',
          status: 'active',
          startDate: '2025-02-01',
        },
        4: {
          id: 4,
          companyId: 2,
          name: 'Eve',
          status: 'active',
          startDate: '2025-05-01',
        },
        5: {
          id: 5,
          companyId: 2,
          name: 'Finn',
          status: 'active',
          startDate: '2025-04-15',
        },
        6: {
          id: 6,
          companyId: 2,
          name: 'Gia',
          status: 'active',
          startDate: '2025-01-01',
        },
      },
    },
    employments: {
      data: {
        1: {
          id: 1,
          personId: 1,
          effectiveAt: '2025-04-23',
          title: 'Alice role',
        },
        2: { id: 2, personId: 2, effectiveAt: '2025-04-23', title: 'Bob role' },
        3: {
          id: 3,
          personId: 3,
          effectiveAt: '2025-04-23',
          title: 'Cara role',
        },
        4: { id: 4, personId: 4, effectiveAt: '2025-04-23', title: 'Eve role' },
        5: {
          id: 5,
          personId: 5,
          effectiveAt: '2025-04-23',
          title: 'Finn role',
        },
        6: { id: 6, personId: 6, effectiveAt: '2025-04-23', title: 'Gia role' },
      },
    },
  }
  return createTestApp(exactQuerySchema, services, { queryAwareFind: true })
}

function createProfileQueryApp() {
  const services = {
    people: {
      data: {
        1: {
          id: 1,
          name: 'Alice',
          status: 'active',
          managerId: 10,
          startDate: '2024-01-01',
        },
        2: {
          id: 2,
          name: 'Bob',
          status: 'active',
          managerId: 1,
          startDate: '2025-02-01',
        },
        3: {
          id: 3,
          name: 'Cara',
          status: 'active',
          managerId: 1,
          startDate: '2025-01-01',
        },
        4: {
          id: 4,
          name: 'Dan',
          status: 'inactive',
          managerId: 1,
          startDate: '2025-03-01',
        },
        10: {
          id: 10,
          name: 'Mira',
          status: 'active',
          managerId: 11,
          startDate: '2020-01-01',
        },
        11: {
          id: 11,
          name: 'Nia',
          status: 'active',
          startDate: '2021-01-01',
        },
      },
    },
    employments: {
      data: {
        1: {
          id: 1,
          personId: 1,
          effectiveAt: '2025-04-24',
          title: 'Head of Product',
        },
        2: { id: 2, personId: 2, effectiveAt: '2025-04-24', title: 'Engineer' },
        3: { id: 3, personId: 3, effectiveAt: '2025-04-24', title: 'Designer' },
        4: {
          id: 4,
          personId: 4,
          effectiveAt: '2025-04-24',
          title: 'Former Engineer',
        },
        10: { id: 10, personId: 10, effectiveAt: '2025-04-24', title: 'CEO' },
        11: { id: 11, personId: 11, effectiveAt: '2025-04-24', title: 'COO' },
      },
    },
  }
  return createTestApp(profileQuerySchema, services, { queryAwareFind: true })
}

function createServerProjectionQueryApp() {
  const services = {
    timeAwayPeriods: {
      data: {
        1: { id: 1, personId: 1, balance: 10 },
      },
    },
  }
  return createTestApp(serverProjectionQuerySchema, services, { queryAwareFind: true })
}

function createMembershipQueryApp() {
  const services = {
    people: {
      data: {
        1: { id: 1, name: 'Alice', status: 'active' },
      },
    },
    memberships: {
      data: {
        1: { id: 1, personId: 1, teamId: 1 },
      },
    },
    teams: {
      data: {
        1: { id: 1, name: 'Engineering' },
        2: { id: 2, name: 'Operations' },
      },
    },
  }
  return createTestApp(membershipQuerySchema, services, { queryAwareFind: true })
}

// ============================================================================
// Query Builder Tests
// ============================================================================

test('QueryBuilder: creates basic AST', t => {
  const { figbird } = createApp()
  const { q } = figbird

  const query = q.issues.where({ status: 'open' }).limit(10)
  const ast = query.toAST()

  t.deepEqual(ast, {
    service: 'issues',
    kind: 'find',
    query: { status: 'open', $limit: 10 },
    cardinality: 'many',
    related: {},
  })
})

test('QueryBuilder: hash is stable for same query', t => {
  const { figbird } = createApp()
  const { q } = figbird

  const query1 = q.issues.where({ status: 'open' }).limit(10)
  const query2 = q.issues.where({ status: 'open' }).limit(10)

  t.is(query1.hash(), query2.hash())
})

test('QueryBuilder: hash differs for different queries', t => {
  const { figbird } = createApp()
  const { q } = figbird

  const query1 = q.issues.where({ status: 'open' })
  const query2 = q.issues.where({ status: 'closed' })

  t.not(query1.hash(), query2.hash())
})

test('QueryBuilder: one() sets cardinality', t => {
  const { figbird } = createApp()
  const { q } = figbird

  const query = q.issues.get(1)
  const ast = query.toAST()

  t.is(ast.cardinality, 'one')
})

test('QueryBuilder: orderBy adds $sort', t => {
  const { figbird } = createApp()
  const { q } = figbird

  const query = q.issues.orderBy('createdAt', 'desc').orderBy('title', 'asc')
  const ast = query.toAST()

  t.deepEqual(ast.query.$sort, { createdAt: -1, title: 1 })
})

test('QueryBuilder: skip adds $skip', t => {
  const { figbird } = createApp()
  const { q } = figbird

  const query = q.issues.skip(20).limit(10)
  const ast = query.toAST()

  t.is(ast.query.$skip, 20)
  t.is(ast.query.$limit, 10)
})

test('QueryBuilder: where() merges queries', t => {
  const { figbird } = createApp()
  const { q } = figbird

  const query = q.issues.where({ status: 'open' }).where({ creatorId: 1 })
  const ast = query.toAST()

  t.deepEqual(ast.query, { status: 'open', creatorId: 1 })
  t.deepEqual(
    q.issues
      .where({ createdAt: { $gte: '2025-01-01' } })
      .where({ createdAt: { $lt: '2026-01-01' } })
      .toAST().query,
    { createdAt: { $gte: '2025-01-01', $lt: '2026-01-01' } },
    'different operators on one field merge',
  )
  t.deepEqual(q.issues.where({ status: 'open' }).where({ status: 'open' }).toAST().query, {
    status: 'open',
  })
})

test('QueryBuilder: where() keeps both conditions on a field constrained twice', t => {
  const { q } = createApp().figbird

  t.deepEqual(
    q.issues
      .where({ status: { $in: ['open', 'triage'] } })
      .where({ status: { $in: ['triage', 'closed'] } })
      .toAST().query,
    { $and: [{ status: { $in: ['open', 'triage'] } }, { status: { $in: ['triage', 'closed'] } }] },
    'a second $in narrows instead of replacing the first',
  )
  t.deepEqual(q.issues.where({ creatorId: 1 }).where({ creatorId: 2 }).toAST().query, {
    $and: [{ creatorId: 1 }, { creatorId: 2 }],
  })
})

test('QueryBuilder: where() keeps both sets of $or alternatives', async t => {
  const { figbird, feathers } = createApp()
  const query = figbird.q.issues
    .where({ $or: [{ status: 'open' }, { status: 'triage' }] })
    .where({ $or: [{ creatorId: 1 }, { creatorId: 2 }] })

  t.deepEqual(query.toAST().query, {
    $and: [
      { $or: [{ status: 'open' }, { status: 'triage' }] },
      { $or: [{ creatorId: 1 }, { creatorId: 2 }] },
    ],
  })

  // Still maintained locally: a realtime create matching only one group stays out.
  const ref = figbird.query(query)
  const unsubscribe = ref.subscribe(() => {})
  await ref.suspensePromise()
  const before = (ref.getSnapshot().data as Array<{ id: number }>).length
  await feathers.service('issues').create({ id: 99, title: 'x', status: 'open', creatorId: 3 })
  await flushTasks()
  t.is((ref.getSnapshot().data as Array<{ id: number }>).length, before)
  t.is(figbird.explain(query).nodes[0]!.class, 'local-exact')
  unsubscribe()
})

test('QueryBuilder: Date values merge as ISO strings', t => {
  const { figbird } = createApp()
  const since = new Date('2025-01-01T00:00:00.000Z')

  t.deepEqual(
    figbird.q.issues
      .where({ createdAt: { $gte: since } })
      .where({ createdAt: since, $or: [{ dueAt: { $in: [since] } }] })
      .toAST().query,
    {
      $and: [
        { createdAt: { $gte: '2025-01-01T00:00:00.000Z' } },
        { createdAt: '2025-01-01T00:00:00.000Z' },
      ],
      $or: [{ dueAt: { $in: ['2025-01-01T00:00:00.000Z'] } }],
    },
    'a later Date value is kept as an ISO string instead of merging as an empty object',
  )
})

test('matcher: Date operands match ISO string rows through realtime patches', async t => {
  // The mock server ignores filters here, standing in for a server that matched
  // these rows; the point is what the local matcher does with realtime patches.
  // A descriptor query reaches the matcher with raw Dates, bypassing .where().
  const { figbird, feathers } = createTestApp(exactQuerySchema, {
    employments: {
      data: {
        2: { id: 2, personId: 1, effectiveAt: '2025-04-23T09:00:00.000Z', title: 'Current' },
        3: { id: 3, personId: 2, effectiveAt: '2025-04-24T09:00:00.000Z', title: 'Next' },
      },
    },
  })
  const since = new Date('2025-01-01T00:00:00.000Z')
  const ref = figbird.queryDesc({
    serviceName: 'employments',
    method: 'find',
    params: { query: { $or: [{ effectiveAt: { $gte: since } }] } },
  })
  const unsubscribe = ref.subscribe(() => {})
  const rows = () => ref.getSnapshot()?.data as Array<{ id: number; title: string }> | null
  const ids = () => rows()?.map(row => row.id)
  await waitFor(() => ref.getSnapshot()?.status === 'success', 'the initial find')
  t.deepEqual(ids(), [2, 3])

  await feathers.service('employments').patch(2, { title: 'Renamed' })
  await waitFor(() => rows()?.[0]?.title === 'Renamed', 'the realtime patch')
  t.deepEqual(ids(), [2, 3], 'a realtime patch keeps the matching row')
  unsubscribe()
})

test('matcher: an optimistic row with a Date field joins a live Date filter immediately', async t => {
  const { figbird, feathers } = createTestApp(exactQuerySchema, {
    employments: {
      data: {
        2: { id: 2, personId: 1, effectiveAt: '2025-04-23T09:00:00.000Z', title: 'Current' },
      },
    },
  })
  const since = new Date('2025-01-01T00:00:00.000Z')
  const ref = figbird.query(figbird.q.employments.where({ effectiveAt: { $gte: since } }))
  const unsubscribe = ref.subscribe(() => {})
  await ref.suspensePromise()
  const ids = () => ref.getSnapshot().data!.map(row => row.id)
  t.deepEqual(ids(), [2])

  feathers.service('employments').create = (() => new Promise(() => {})) as never
  void figbird.m.employments.create({
    id: 4,
    personId: 1,
    effectiveAt: new Date('2025-05-01T09:00:00.000Z') as unknown as string,
    title: 'Next',
  })
  await new Promise(resolve => setTimeout(resolve, 0))
  t.deepEqual(ids(), [2, 4], 'the pending row matches before the server echoes it')

  // A form library may reuse and mutate one values object across writes.
  feathers.service('employments').patch = (() => new Promise(() => {})) as never
  const form = { title: 'First', effectiveAt: new Date('2025-06-01T00:00:00.000Z') }
  void figbird.m.employments.patch(2, form as never)
  form.title = 'Second'
  form.effectiveAt = new Date('2025-07-01T00:00:00.000Z')
  void figbird.m.employments.patch(2, form as never)
  await new Promise(resolve => setTimeout(resolve, 0))
  t.like(
    ref.getSnapshot().data!.find(row => row.id === 2),
    { title: 'Second', effectiveAt: '2025-07-01T00:00:00.000Z' },
    'the second write projects its own values',
  )
  unsubscribe()
})

test('QueryBuilder: related() adds relation to AST', t => {
  const { figbird } = createApp()
  const { q } = figbird

  const query = q.issues.related('comments')
  const ast = query.toAST()

  t.truthy(ast.related.comments)
  t.is(ast.related.comments!.service, 'comments')
  t.is(ast.related.comments!.cardinality, 'many')
})

test('QueryBuilder: related() with refinement callback', t => {
  const { figbird } = createApp()
  const { q } = figbird

  const query = q.issues.related('comments', c => c.orderBy('id', 'desc').limit(5))
  const ast = query.toAST()

  t.truthy(ast.related.comments)
  t.deepEqual(ast.related.comments!.query, { $sort: { id: -1 }, $limit: 5 })
})

test('QueryBuilder: nested relations', t => {
  const { figbird } = createApp()
  const { q } = figbird

  const query = q.issues
    .related('comments', c => c.related('reactions').related('author'))
    .related('creator')

  const ast = query.toAST()

  // Top level relations
  t.truthy(ast.related.comments)
  t.truthy(ast.related.creator)
  t.is(ast.related.creator!.cardinality, 'one')

  // Nested relations on comments
  t.truthy(ast.related.comments!.related.reactions)
  t.truthy(ast.related.comments!.related.author)
  t.is(ast.related.comments!.related.author!.cardinality, 'one')
})

test('QueryBuilder: server marks query as server-maintained in AST', t => {
  const { figbird } = createServerProjectionQueryApp()

  const ast = figbird.q.timeAwayPeriods.where({ personId: 1 }).server().toAST()

  t.true(ast.server)
})

// ============================================================================
// RelationalQueryRef (Imperative) Tests
// ============================================================================

test('figbird.query: creates RelationalQueryRef', t => {
  const { figbird } = createApp()

  const qRef = figbird.query(figbird.q.issues.where({ status: 'open' }))

  t.truthy(qRef)
  t.truthy(qRef.hash())
  t.truthy(qRef.details().queryId)
})

test('figbird.query: hash is stable for same query', t => {
  const { figbird } = createApp()

  const qRef1 = figbird.query(figbird.q.issues.where({ status: 'open' }))
  const qRef2 = figbird.query(figbird.q.issues.where({ status: 'open' }))

  t.is(qRef1.hash(), qRef2.hash())
})

test('figbird.query: subscribe triggers fetch', async t => {
  const { figbird } = createApp()

  const qRef = figbird.query(figbird.q.issues)

  // Track state changes
  const states: string[] = []

  await new Promise<void>(resolve => {
    const unsub = qRef.subscribe(state => {
      states.push(state.status)
      if (state.status === 'success') {
        unsub()
        resolve()
      }
    })
  })

  // Note: The listener doesn't see 'loading' because QueryStore adds the listener
  // AFTER calling #queue (which triggers the loading notification synchronously).
  // This is consistent with how QueryRef.subscribe works.
  // For React hooks, useSyncExternalStore calls getSnapshot() to get initial state.
  t.true(states.includes('success'))
  t.is(states.filter(s => s === 'success').length, 1) // Only notified once
})

test('figbird.query: getSnapshot returns current state', async t => {
  const { figbird } = createApp()

  const qRef = figbird.query(figbird.q.issues)

  // Before subscribe, should return loading
  const beforeSnapshot = qRef.getSnapshot()
  t.is(beforeSnapshot.status, 'loading')

  // Subscribe and wait for success
  let unsub: () => void
  await new Promise<void>(resolve => {
    unsub = qRef.subscribe(state => {
      if (state.status === 'success') {
        resolve()
      }
    })
  })

  // After success, snapshot should have data (while still subscribed)
  const afterSnapshot = qRef.getSnapshot()
  t.is(afterSnapshot.status, 'success')
  t.truthy(afterSnapshot.data)

  // Clean up
  unsub!()
})

test('figbird.query: inactive server-maintained cache-first query refetches on next subscription', async t => {
  const { figbird, feathers } = createServerProjectionQueryApp()
  const periodsService = feathers.service('timeAwayPeriods')

  const queryRef = figbird.queryDesc(
    {
      serviceName: 'timeAwayPeriods',
      method: 'find',
      params: { query: { personId: 1 } },
    },
    {
      fetchPolicy: 'cache-first',
      realtime: 'merge',
      server: true,
    },
  )

  let unsubscribe: () => void = () => {}
  const initialData = await new Promise<TimeAwayPeriod[]>(resolve => {
    unsubscribe = queryRef.subscribe(state => {
      if (state.status === 'success' && !state.isFetching) {
        resolve(state.data)
      }
    })
  })
  unsubscribe()

  t.is(initialData[0]?.balance, 10)
  const initialFindCount = periodsService.counts.find

  await periodsService.patch(1, { balance: 12 })
  await flushTasks()

  t.is(periodsService.counts.find, initialFindCount)

  let refetchUnsubscribe: () => void = () => {}
  const refetchedData = await new Promise<TimeAwayPeriod[]>(resolve => {
    refetchUnsubscribe = queryRef.subscribe(state => {
      if (state.status === 'success' && !state.isFetching) {
        refetchUnsubscribe()
        resolve(state.data)
      }
    })
  })

  t.is(refetchedData[0]?.balance, 12)
  t.is(periodsService.counts.find, initialFindCount + 1)
})

test('figbird.query: unsupported query operators are auto server-maintained', async t => {
  const { figbird, feathers } = createWindowQueryApp()
  const peopleService = feathers.service('people')

  const queryRef = figbird.queryDesc(
    {
      serviceName: 'people',
      method: 'find',
      params: {
        query: {
          companyId: 1,
          $search: 'alice',
        },
      },
    },
    {
      fetchPolicy: 'swr',
      realtime: 'merge',
    },
  )

  let unsubscribe: () => void = () => {}
  const initialData = await new Promise<Employee[]>(resolve => {
    unsubscribe = queryRef.subscribe(state => {
      if (state.status === 'success' && !state.isFetching) {
        resolve(state.data)
      }
    })
  })

  t.deepEqual(
    initialData.map(person => person.name),
    ['Alice', 'Bob', 'Cara'],
  )
  const initialFindCount = peopleService.counts.find

  await peopleService.patch(1, { name: 'Alicia' })
  await waitFor(() => peopleService.counts.find > initialFindCount, 'the reconcile refetch')

  t.is(peopleService.counts.find, initialFindCount + 1)
  unsubscribe()
})

test('figbird.query: inactive server-windowed query merges provable events; next subscription reads warm', async t => {
  const { figbird, feathers } = createWindowQueryApp()
  const peopleService = feathers.service('people')

  const queryRef = figbird.queryDesc(
    {
      serviceName: 'people',
      method: 'find',
      params: {
        query: {
          companyId: 1,
          status: 'active',
          $sort: { startDate: -1, id: 1 },
          $limit: 2,
        },
      },
    },
    {
      fetchPolicy: 'cache-first',
      realtime: 'merge',
    },
  )

  let unsubscribe: () => void = () => {}
  const initialData = await new Promise<Employee[]>(resolve => {
    unsubscribe = queryRef.subscribe(state => {
      if (state.status === 'success' && !state.isFetching) {
        resolve(state.data)
      }
    })
  })
  unsubscribe()

  t.deepEqual(
    initialData.map(person => person.name),
    ['Alice', 'Bob'],
  )
  const initialFindCount = peopleService.counts.find

  await peopleService.create({
    id: 4,
    companyId: 1,
    name: 'Dana',
    status: 'active',
    startDate: '2025-05-01',
  })
  // Dana sorts strictly to the front of the full window, so window maintenance
  // merges the event into the inactive cached query — the next subscription reads
  // the already-correct data without any refetch.
  const names = () =>
    ((queryRef.getSnapshot()?.data ?? []) as Employee[]).map(person => person.name)
  await waitFor(() => names()[0] === 'Dana', 'the realtime merge')

  t.is(peopleService.counts.find, initialFindCount)
  const snapshot = queryRef.getSnapshot()
  t.is(snapshot?.status, 'success')
  t.deepEqual(
    ((snapshot?.data ?? []) as Employee[]).map(person => person.name),
    ['Dana', 'Alice'],
  )

  const resubscribeUnsubscribe = queryRef.subscribe(() => {})
  await flushTasks()
  resubscribeUnsubscribe()

  t.is(peopleService.counts.find, initialFindCount)
})

test('figbird.query: reconnect refetches active queries after missed events', async t => {
  const feathers = mockFeathers(
    {
      companies: {
        data: {
          1: { id: 1, name: 'Acme' },
        },
      },
      departments: {
        data: {},
      },
      people: {
        data: {
          1: { id: 1, companyId: 1, name: 'Alice', status: 'active' },
        },
      },
      employments: {
        data: {},
      },
    },
    { queryAwareFind: true },
  )
  const reconnectEvents = new EventEmitter()
  ;(feathers as ReturnType<typeof mockFeathers> & { io: EventEmitter }).io = reconnectEvents

  const figbird = new Figbird({
    schema: exactQuerySchema,
    adapter: new FeathersAdapter(feathers),
    eventBatchInterval: 0,
    reconnectJitter: 0,
  })
  const peopleService = feathers.service('people')
  const connectionKinds: string[] = []
  const unsubscribeEvents = figbird.events.subscribe(event => connectionKinds.push(event.kind))
  const queryRef = figbird.queryDesc({
    serviceName: 'people',
    method: 'find',
    params: { query: { companyId: 1 } },
  })

  let latestNames: string[] = []
  const unsubscribe = queryRef.subscribe(state => {
    if (state.status === 'success' && !state.isFetching) {
      latestNames = state.data.map(person => person.name)
    }
  })

  await waitFor(() => latestNames.length > 0, 'the initial find')

  t.deepEqual(latestNames, ['Alice'])
  const initialFindCount = peopleService.counts.find

  peopleService.data = {
    ...peopleService.data,
    1: { id: 1, companyId: 1, name: 'Alicia', status: 'active' },
  }
  reconnectEvents.emit('reconnect')
  await waitFor(() => latestNames[0] === 'Alicia', 'the reconnect refetch')

  t.is(peopleService.counts.find, initialFindCount + 1)
  t.deepEqual(latestNames, ['Alicia'])
  t.true(connectionKinds.includes('connection:reconnected'))

  unsubscribe()
  unsubscribeEvents()
})

// ============================================================================
// useRelationalQuery Hook Tests
// ============================================================================

it('useRelationalQuery: basic fetch', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird } = createApp()

  function IssueList() {
    const issues = useStatusQuery(figbird.q.issues)

    if (issues.status === 'loading') {
      return <div className='loading'>Loading...</div>
    }

    if (issues.status === 'error') {
      return <div className='error'>{issues.error.message}</div>
    }

    return (
      <div className='issues'>
        {(issues.data as unknown as Issue[]).map((issue: Issue) => (
          <div key={issue.id} className='issue'>
            {issue.title}
          </div>
        ))}
      </div>
    )
  }

  render(
    <App>
      <IssueList />
    </App>,
  )

  t.is($('.loading')!.innerHTML, 'Loading...')

  await flush()

  t.is($('.issues')!.querySelectorAll('.issue').length, 3)

  unmount()
})

it('useRelationalQuery: with relations', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird } = createApp()

  function IssueWithCreator() {
    const issue = useStatusQuery(figbird.q.issues.get(1).related('creator'))

    if (issue.status === 'loading') {
      return <div className='loading'>Loading...</div>
    }

    if (issue.status === 'error') {
      return <div className='error'>{issue.error.message}</div>
    }

    const data = issue.data as Issue & { creator: User | null }

    return (
      <div className='issue-detail'>
        <div className='title'>{data.title}</div>
        <div className='creator'>{data.creator?.name ?? 'Unknown'}</div>
      </div>
    )
  }

  render(
    <App>
      <IssueWithCreator />
    </App>,
  )

  t.is($('.loading')!.innerHTML, 'Loading...')

  await flush()

  t.truthy($('.issue-detail'))
  t.is($('.title')!.innerHTML, 'First issue')
  t.is($('.creator')!.innerHTML, 'Alice')

  unmount()
})

it('useQuery: sorted many relations batch all pages and retain nested live data', async t => {
  const { render, unmount, flush, $ } = dom()
  const comments = Array.from({ length: 210 }, (_, index) => ({
    id: index + 1,
    issueId: (index % 2) + 1,
    authorId: 1,
    body: `Comment ${index + 1}`,
  }))
  const { App, figbird, feathers } = createTestApp(
    schema,
    {
      issues: {
        data: {
          1: { id: 1, title: 'First issue', status: 'open', creatorId: 1 },
          2: { id: 2, title: 'Second issue', status: 'open', creatorId: 1 },
        },
      },
      comments: { data: Object.fromEntries(comments.map(comment => [comment.id, comment])) },
      users: { data: { 1: { id: 1, name: 'Alice', email: 'alice@example.com' } } },
    },
    { queryAwareFind: true },
  )

  function IssuesWithComments() {
    const issues = useQuery(
      figbird.q.issues
        .orderBy('id', 'asc')
        .related('comments', c => c.orderBy('id', 'desc').related('author')),
    )
    return (
      <div>
        {issues.map(issue => (
          <div
            key={issue.id}
            className={`issue-${issue.id}`}
            data-comments={issue.comments.map(comment => comment.id).join(',')}
            data-authors={issue.comments.map(comment => comment.author?.name).join(',')}
          />
        ))}
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div>Loading...</div>}>
        <IssuesWithComments />
      </React.Suspense>
    </App>,
  )
  await flush()

  for (const issueId of [1, 2]) {
    t.is(
      $(`.issue-${issueId}`)!.getAttribute('data-comments'),
      comments
        .filter(comment => comment.issueId === issueId)
        .reverse()
        .map(comment => comment.id)
        .join(','),
    )
    t.is($(`.issue-${issueId}`)!.getAttribute('data-authors'), Array(105).fill('Alice').join(','))
  }
  t.is(
    feathers.service('comments').counts.find,
    3,
    'one batched relation drains three server pages',
  )
  t.is(feathers.service('users').counts.find, 1, 'nested relations share the batched authors')

  await feathers.service('comments').create({ id: 211, issueId: 1, authorId: 1, body: 'Newest' })
  await feathers.service('users').patch(1, { name: 'Alicia' })
  await flush()
  t.is(
    $('.issue-1')!.getAttribute('data-comments'),
    [
      211,
      ...comments
        .filter(comment => comment.issueId === 1)
        .reverse()
        .map(comment => comment.id),
    ].join(','),
  )
  t.is($('.issue-1')!.getAttribute('data-authors'), Array(106).fill('Alicia').join(','))
  t.is(
    feathers.service('comments').counts.find,
    3,
    'sort-only relations merge realtime events locally',
  )
  unmount()
})

it('useQuery: large relation id sets are fetched in bounded $in chunks', async t => {
  const { render, unmount, flush, $ } = dom()
  const ids = Array.from({ length: 250 }, (_, index) => index + 1)
  const { App, figbird, feathers } = createTestApp(
    schema,
    {
      issues: {
        data: Object.fromEntries(
          ids.map(id => [id, { id, title: `Issue ${id}`, status: 'open', creatorId: id }]),
        ),
      },
      users: {
        data: Object.fromEntries(
          ids.map(id => [id, { id, name: `User ${id}`, email: `${id}@example.com` }]),
        ),
      },
    },
    { queryAwareFind: true },
  )
  const users = feathers.service('users')
  const find = users.find.bind(users)
  const inSizes: number[] = []
  users.find = (params => {
    const id = params?.query?.id as { $in: unknown[] }
    inSizes.push(id.$in.length)
    return find(params)
  }) as typeof find

  function Issues() {
    const issues = useQuery(figbird.q.issues.limit(250).related('creator'))
    return (
      <div
        className='issues'
        data-resolved={issues.filter(issue => issue.creator?.id === issue.creatorId).length}
      />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div>Loading...</div>}>
        <Issues />
      </React.Suspense>
    </App>,
  )
  await flush()

  t.is($('.issues')!.getAttribute('data-resolved'), '250')
  t.deepEqual(inSizes, [100, 100, 50])
  unmount()
})

it('useQuery: relation ids arriving one at a time merge into a bounded set of chunks', async t => {
  const { render, unmount, flush, $ } = dom()
  const ids = Array.from({ length: 20 }, (_, index) => index + 1)
  const { App, figbird, feathers } = createTestApp(
    schema,
    {
      issues: { data: { 1: { id: 1, title: 'Issue 1', status: 'open', creatorId: 1 } } },
      users: {
        data: Object.fromEntries(
          ids.map(id => [id, { id, name: `User ${id}`, email: `${id}@example.com` }]),
        ),
      },
    },
    { queryAwareFind: true },
  )

  const unresolved: number[] = []
  function Issues() {
    const issues = useQuery(figbird.q.issues.related('creator'))
    // Only the newest issue may wait for its creator: merging never blanks loaded ones.
    unresolved.push(issues.slice(0, -1).filter(issue => !issue.creator).length)
    return (
      <div
        className='issues'
        data-resolved={issues.filter(issue => issue.creator?.id === issue.creatorId).length}
      />
    )
  }

  const userChunks = () =>
    figbird.inspect().filter(row => row.serviceName === 'users' && row.subscriberCount > 0)

  render(
    <App>
      <React.Suspense fallback={<div>Loading...</div>}>
        <Issues />
      </React.Suspense>
    </App>,
  )
  await flush()

  for (const id of ids.slice(1)) {
    await flush(async () => {
      await feathers
        .service('issues')
        .create({ id, title: `Issue ${id}`, status: 'open', creatorId: id })
    })
  }

  t.is($('.issues')!.getAttribute('data-resolved'), '20')
  t.true(userChunks().length <= 5, `${userChunks().length} creator chunks`)
  t.true(unresolved.every(count => count === 0))
  unmount()
})

it('useQuery: a failed chunk merge is not retried on every sync', async t => {
  const ids = [1, 2, 3, 4, 5]
  const { figbird, feathers } = createTestApp(
    schema,
    {
      issues: { data: { 1: { id: 1, title: 'Issue 1', status: 'open', creatorId: 1 } } },
      users: {
        data: Object.fromEntries(
          ids.map(id => [id, { id, name: `User ${id}`, email: `${id}@example.com` }]),
        ),
      },
    },
    { queryAwareFind: true },
  )
  const users = feathers.service('users')
  const find = users.find.bind(users)
  // Single-id chunks load; the merged request for several ids fails.
  users.find = ((params?: { query?: { id?: { $in?: unknown[] } } }) =>
    (params?.query?.id?.$in?.length ?? 0) > 1
      ? Promise.reject(new Error('merge failed'))
      : find(params as never)) as never

  const ref = figbird.query(figbird.q.issues.related('creator'))
  const unsub = ref.subscribe(() => {})
  await flushTasks()
  for (const id of ids.slice(1)) {
    await feathers
      .service('issues')
      .create({ id, title: `Issue ${id}`, status: 'open', creatorId: id })
    await flushTasks()
  }
  const chunkSubscriptions = () =>
    figbird
      .inspect()
      .filter(row => row.serviceName === 'users')
      .reduce((sum, row) => sum + row.subscriberCount, 0)
  const afterMerge = chunkSubscriptions()

  // Root changes with no new creator ids re-sync the relation.
  for (let i = 0; i < 3; i++) {
    await feathers.service('issues').patch(1, { title: `Renamed ${i}` })
    await flushTasks()
  }

  t.is(chunkSubscriptions(), afterMerge, 'no new chunk per sync')
  const snapshot = ref.getSnapshot()
  t.deepEqual(
    (snapshot.data as Array<Issue & { creator: { id: number } | null }>)
      .filter(issue => issue.creator?.id === issue.creatorId)
      .map(issue => issue.id),
    [1, 2, 3, 4],
    'the sparse chunks keep serving the ids they hold',
  )
  unsub()
})

it('useQuery: ids that leave a still-live chunk stop driving nested relations', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createTestApp(
    schema,
    {
      issues: {
        data: {
          1: { id: 1, title: 'First', status: 'open', creatorId: 1 },
          2: { id: 2, title: 'Second', status: 'open', creatorId: 1 },
        },
      },
      comments: { data: { 1: { id: 1, issueId: 1, authorId: 1, body: 'Hi' } } },
      users: { data: {} },
      reactions: { data: {} },
    },
    { queryAwareFind: true },
  )

  function Issues() {
    const issues = useQuery(
      figbird.q.issues.where({ status: 'open' }).related('comments', c => c.related('reactions')),
    )
    return <div className='issues' data-ids={issues.map(issue => issue.id).join(',')} />
  }

  const reactionChunks = () =>
    figbird
      .inspect()
      .filter(row => row.serviceName === 'reactions' && row.subscriberCount > 0)
      .map(row => (row.query as { commentId: { $in: number[] } }).commentId.$in)

  render(
    <App>
      <React.Suspense fallback={<div>Loading...</div>}>
        <Issues />
      </React.Suspense>
    </App>,
  )
  await flush()
  t.deepEqual(reactionChunks(), [[1]])

  // Comment 2 lands in the comments chunk for issues [1, 2], and its reactions are
  // fetched in a chunk of their own.
  await flush(async () => {
    await feathers.service('comments').create({ id: 2, issueId: 2, authorId: 1, body: 'New' })
  })
  t.deepEqual(reactionChunks(), [[1], [2]])

  // Issue 2 leaves the root; the comments chunk stays live for issue 1.
  await flush(async () => {
    await feathers.service('issues').patch(2, { status: 'closed' })
  })
  t.is($('.issues')!.getAttribute('data-ids'), '1')
  t.deepEqual(reactionChunks(), [[1]])
  unmount()
})

it('useQuery: an errored chunk does not stop nested relations of healthy chunks', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createTestApp(
    schema,
    {
      issues: { data: { 1: { id: 1, title: 'First', status: 'open', creatorId: 1 } } },
      comments: { data: { 1: { id: 1, issueId: 1, authorId: 1, body: 'Hi' } } },
      users: { data: {} },
      reactions: { data: {} },
    },
    { queryAwareFind: true },
  )
  const comments = feathers.service('comments')
  const find = comments.find.bind(comments)
  comments.find = (params => {
    const issueId = params?.query?.issueId as { $in: number[] }
    return issueId.$in.includes(2) ? Promise.reject(new Error('chunk failed')) : find(params)
  }) as typeof find

  function Issues() {
    const { data, error } = useQueryResult(
      figbird.q.issues.related('comments', c => c.related('reactions')),
    )
    return <div className='issues' data-error={error?.message ?? ''} data-count={data.length} />
  }

  const reactionChunks = () =>
    figbird
      .inspect()
      .filter(row => row.serviceName === 'reactions' && row.subscriberCount > 0)
      .map(row => (row.query as { commentId: { $in: number[] } }).commentId.$in)

  render(
    <App>
      <React.Suspense fallback={<div>Loading...</div>}>
        <Issues />
      </React.Suspense>
    </App>,
  )
  await flush()
  t.deepEqual(reactionChunks(), [[1]])

  // Issue 2's comments chunk fails; issue 1's chunk keeps syncing its nested relations.
  await flush(async () => {
    await feathers
      .service('issues')
      .create({ id: 2, title: 'Second', status: 'open', creatorId: 1 })
  })
  await flush(async () => {
    await comments.create({ id: 3, issueId: 1, authorId: 1, body: 'New' })
  })
  t.is($('.issues')!.getAttribute('data-count'), '2')
  t.is($('.issues')!.getAttribute('data-error'), 'chunk failed')
  t.deepEqual(reactionChunks(), [[1], [3]])
  unmount()
})

it('useRelationalQuery: query changes trigger refetch', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createApp()

  // Track fetch calls to verify refetch happens
  let fetchCount = 0
  const originalFind = feathers.service('issues').find.bind(feathers.service('issues'))
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  feathers.service('issues').find = async (params: any) => {
    fetchCount++
    return originalFind(params)
  }

  let status = 'open'
  let setStatus: (s: string) => void

  function IssueList() {
    const [currentStatus, setCurrentStatus] = React.useState(status)
    useLayoutEffect(() => {
      setStatus = setCurrentStatus
    }, [setCurrentStatus])

    const issues = useStatusQuery(figbird.q.issues.where({ status: currentStatus }))

    if (issues.status === 'loading') {
      return <div className='loading'>Loading...</div>
    }

    if (issues.status === 'error') {
      return <div className='error'>{issues.error.message}</div>
    }

    return (
      <div className='issues'>
        <span className='status'>{currentStatus}</span>
        <span className='count'>{(issues.data as unknown as Issue[]).length}</span>
      </div>
    )
  }

  render(
    <App>
      <IssueList />
    </App>,
  )

  await flush()

  t.is(fetchCount, 1, 'Initial fetch')
  t.is($('.status')!.innerHTML, 'open')

  // Change the query param
  await flush(() => {
    setStatus('closed')
  })

  // Wait for refetch
  await flush()

  t.is(fetchCount, 2, 'Refetch after query change')
  t.is($('.status')!.innerHTML, 'closed')

  unmount()
})

it('useRelationalQuery: skip option prevents fetch', async t => {
  const { render, unmount, flush } = dom()
  const { App, figbird, feathers } = createApp()

  let fetchCount = 0
  const originalFind = feathers.service('issues').find.bind(feathers.service('issues'))
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  feathers.service('issues').find = async (params: any) => {
    fetchCount++
    return originalFind(params)
  }

  function SkippedQuery() {
    const issues = useStatusQuery(figbird.q.issues, { skip: true })

    return <div className='status'>{issues.status}</div>
  }

  render(
    <App>
      <SkippedQuery />
    </App>,
  )

  await flush()

  // Status should be 'idle' and no fetch should have happened
  t.is(fetchCount, 0)

  unmount()
})

it('useRelationalQuery: refetch function works', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createApp()

  let fetchCount = 0
  const originalFind = feathers.service('issues').find.bind(feathers.service('issues'))
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  feathers.service('issues').find = async (params: any) => {
    fetchCount++
    return originalFind(params)
  }

  let triggerRefetch: () => void

  function RefetchTest() {
    const issues = useStatusQuery(figbird.q.issues)
    useLayoutEffect(() => {
      triggerRefetch = issues.refetch
    })

    if (issues.status === 'loading') {
      return <div className='loading'>Loading...</div>
    }

    return <div className='loaded'>Loaded</div>
  }

  render(
    <App>
      <RefetchTest />
    </App>,
  )

  await flush()

  t.is(fetchCount, 1)
  t.is($('.loaded')!.innerHTML, 'Loaded')

  // Trigger refetch
  await flush(() => {
    triggerRefetch()
  })

  await flush()

  t.is(fetchCount, 2)

  unmount()
})

// ============================================================================
// Schema Relationship Tests
// ============================================================================

test('schema: one() helper creates correct relationship', t => {
  const s = createSchema({
    services: {
      issues: service<{ item: Record<string, unknown> }>(),
      users: service<{ item: Record<string, unknown> }>(),
    },
    relationships: {
      issues: ({ one }) => ({
        creator: one({ sourceField: 'creatorId', destService: 'users', destField: 'id' }),
      }),
    },
  })
  const rel = s.relationships.issues.creator

  t.is(rel.cardinality, 'one')
  t.is(rel.sourceField, 'creatorId')
  t.is(rel.destService, 'users')
  t.is(rel.destField, 'id')
})

test('schema: many() helper creates correct relationship', t => {
  const s = createSchema({
    services: {
      issues: service<{ item: Record<string, unknown> }>(),
      comments: service<{ item: Record<string, unknown> }>(),
    },
    relationships: {
      issues: ({ many }) => ({
        comments: many({ sourceField: 'id', destService: 'comments', destField: 'issueId' }),
      }),
    },
  })
  const rel = s.relationships.issues.comments

  t.is(rel.cardinality, 'many')
  t.is(rel.sourceField, 'id')
  t.is(rel.destService, 'comments')
  t.is(rel.destField, 'issueId')
})

test('schema: relationships are accessible on schema', t => {
  t.truthy(schema.relationships)
  t.truthy(schema.relationships!.issues)
  t.truthy(schema.relationships!.issues!.comments)
  t.truthy(schema.relationships!.issues!.creator)
  t.truthy(schema.relationships!.comments)
  t.truthy(schema.relationships!.comments!.author)
  t.truthy(schema.relationships!.comments!.reactions)
})

test('schema: relationship properties are correct', t => {
  const issueComments = schema.relationships!.issues!.comments!
  t.is(issueComments.cardinality, 'many')
  t.is(issueComments.sourceField, 'id')
  t.is(issueComments.destService, 'comments')
  t.is(issueComments.destField, 'issueId')

  const issueCreator = schema.relationships!.issues!.creator!
  t.is(issueCreator.cardinality, 'one')
  t.is(issueCreator.sourceField, 'creatorId')
  t.is(issueCreator.destService, 'users')
  t.is(issueCreator.destField, 'id')
})

// ============================================================================
// Cache Sharing Tests (new in v2)
// ============================================================================

it('useRelationalQuery: two components share cached data', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createApp()

  // Track fetch calls - should only fetch once for shared queries
  let fetchCount = 0
  const originalFind = feathers.service('issues').find.bind(feathers.service('issues'))
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  feathers.service('issues').find = async (params: any) => {
    fetchCount++
    return originalFind(params)
  }

  function IssueListA() {
    const issues = useStatusQuery(figbird.q.issues)

    if (issues.status === 'loading') {
      return <div className='loading-a'>Loading A...</div>
    }

    return <div className='list-a'>List A: {(issues.data as unknown as Issue[]).length}</div>
  }

  function IssueListB() {
    const issues = useStatusQuery(figbird.q.issues)

    if (issues.status === 'loading') {
      return <div className='loading-b'>Loading B...</div>
    }

    return <div className='list-b'>List B: {(issues.data as unknown as Issue[]).length}</div>
  }

  render(
    <App>
      <IssueListA />
      <IssueListB />
    </App>,
  )

  await flush()

  // Both components should show data
  t.truthy($('.list-a'))
  t.truthy($('.list-b'))

  // Both should show same count
  t.is($('.list-a')!.innerHTML, 'List A: 3')
  t.is($('.list-b')!.innerHTML, 'List B: 3')

  // Should only have fetched once (cache sharing)
  t.is(fetchCount, 1)

  unmount()
})

// ============================================================================
// createHooks Tests
// ============================================================================

it('createHooks: schema bindings use the provider runtime', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird } = createApp()

  const {
    useQuery: useTypedQuery,
    useQueryResult: useTypedQueryResult,
    useFigbird: useTypedFigbird,
    useMutations,
    q,
  } = createHooks(schema)
  t.is(useTypedQuery, useQuery)
  t.is(useTypedQueryResult, useQueryResult)
  const otherSchema = { ...schema }
  const { q: otherQ, useMutations: useOtherMutations } = createHooks(otherSchema)
  t.throws(() => figbird.query(otherQ.issues), {
    message: 'The query builder uses a different schema from this Figbird instance',
  })

  function WrongSchema() {
    useOtherMutations()
    return null
  }
  t.throws(
    () =>
      renderToString(
        <App>
          <WrongSchema />
        </App>,
      ),
    {
      message: 'The FigbirdProvider instance uses a different schema from createHooks(schema)',
    },
  )

  function IssueWithCreator() {
    const resolvedFigbird = useTypedFigbird()
    const mutations = useMutations()
    // Use the typed hook - the query builder should be properly typed
    const issue = useTypedQueryResult(q.issues.get(1).related('creator'), {
      suspense: false,
    })

    if (issue.status === 'loading') {
      return <div className='loading'>Loading...</div>
    }

    if (issue.status === 'error') {
      return <div className='error'>{issue.error.message}</div>
    }

    const data = issue.data as Issue & { creator: User | null }

    return (
      <div
        className='issue-detail'
        data-provider={resolvedFigbird === figbird && mutations === figbird.m}
      >
        <div className='title'>{data.title}</div>
        <div className='creator'>{data.creator?.name ?? 'Unknown'}</div>
      </div>
    )
  }

  render(
    <App>
      <IssueWithCreator />
    </App>,
  )

  t.is($('.loading')!.innerHTML, 'Loading...')

  await flush()

  t.truthy($('.issue-detail'))
  t.is($('.issue-detail')!.getAttribute('data-provider'), 'true')
  t.is($('.title')!.innerHTML, 'First issue')
  t.is($('.creator')!.innerHTML, 'Alice')

  unmount()
})

// ============================================================================
// Realtime Tests — events flow into assembled relational views
// ============================================================================

it('realtime: creating a child entity appears in the active relation view', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createApp()

  function IssueWithComments() {
    const issue = useStatusQuery(figbird.q.issues.get(1).related('comments'))
    if (issue.status !== 'success') return <div className='loading'>Loading...</div>
    const data = issue.data as Issue & { comments: Comment[] }
    return (
      <div className='issue-detail'>
        <div className='title'>{data.title}</div>
        <div className='comment-count'>{data.comments.length}</div>
        <ul className='comment-list'>
          {data.comments.map(c => (
            <li key={c.id} className='comment' data-id={c.id}>
              {c.body}
            </li>
          ))}
        </ul>
      </div>
    )
  }

  render(
    <App>
      <IssueWithComments />
    </App>,
  )
  await flush()

  t.is($('.comment-count')!.innerHTML, '2')

  // Simulate a new comment created on the server for the active issue. The mock emits
  // a 'created' event after the create promise resolves, which is exactly what a
  // socket.io-driven Feathers push would look like.
  await feathers.service('comments').create({
    id: 99,
    issueId: 1,
    authorId: 1,
    body: 'A fresh comment arriving via realtime',
  })
  await flush()

  t.is($('.comment-count')!.innerHTML, '3')
  t.truthy($('.comment[data-id="99"]'))
  t.is($('.comment[data-id="99"]')!.innerHTML, 'A fresh comment arriving via realtime')

  unmount()
})

it('realtime: patching a related entity updates the assembled view', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createApp()

  function IssueWithCreator() {
    const issue = useStatusQuery(figbird.q.issues.get(1).related('creator'))
    if (issue.status !== 'success') return <div className='loading'>Loading...</div>
    const data = issue.data as Issue & { creator: User | null }
    return <div className='creator'>{data.creator?.name ?? 'Unknown'}</div>
  }

  render(
    <App>
      <IssueWithCreator />
    </App>,
  )
  await flush()

  t.is($('.creator')!.innerHTML, 'Alice')

  await feathers.service('users').patch(1, { name: 'Alicia' })
  await flush()

  t.is($('.creator')!.innerHTML, 'Alicia')

  unmount()
})

it('realtime: removing a related entity removes it from the assembled view', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createApp()

  function IssueWithComments() {
    const issue = useStatusQuery(figbird.q.issues.get(1).related('comments'))
    if (issue.status !== 'success') return <div className='loading'>Loading...</div>
    const data = issue.data as Issue & { comments: Comment[] }
    return <div className='comment-count'>{data.comments.length}</div>
  }

  render(
    <App>
      <IssueWithComments />
    </App>,
  )
  await flush()

  t.is($('.comment-count')!.innerHTML, '2')

  await feathers.service('comments').remove(1)
  await flush()

  t.is($('.comment-count')!.innerHTML, '1')

  unmount()
})

it('realtime: a new root entity gets its relations fetched (Gap B)', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createApp()

  // Pre-seed a comment for an issue that doesn't exist yet — so when the issue gets
  // created via realtime, the comment should naturally appear on it after relation sync.
  await feathers.service('comments').create({
    id: 100,
    issueId: 42,
    authorId: 1,
    body: 'Comment belonging to issue 42',
  })

  function IssueList() {
    const issues = useStatusQuery(figbird.q.issues.related('comments'))
    if (issues.status !== 'success') return <div className='loading'>Loading...</div>
    const data = issues.data as unknown as Array<Issue & { comments: Comment[] }>
    return (
      <div className='list'>
        {data.map(i => (
          <div key={i.id} className='issue' data-id={i.id}>
            {i.title} — {i.comments.length} comments
          </div>
        ))}
      </div>
    )
  }

  render(
    <App>
      <IssueList />
    </App>,
  )
  await flush()

  // Initial: 3 issues, none of which is issue 42
  t.is($('.list')!.children.length, 3)
  t.falsy($('.issue[data-id="42"]'))

  // A brand new issue appears via realtime.
  await feathers.service('issues').create({
    id: 42,
    title: 'Late-arriving issue',
    status: 'open',
    creatorId: 1,
  })
  await flush()

  // The new issue must show up AND have its comments re-fetched. Before the Gap B fix,
  // the $in filter for comments was frozen at the initial issue ids [1,2,3] and the new
  // root entity would never get its related data.
  t.truthy($('.issue[data-id="42"]'))
  t.is($('.issue[data-id="42"]')!.innerHTML, 'Late-arriving issue — 1 comments')

  unmount()
})

it('realtime: relation-path filters match root events through cached relations', async t => {
  interface FilterDocument {
    id: number
    title: string
    personId: number
  }

  interface FilterPerson {
    id: number
    name: string
    orgUnitId: number
  }

  interface FilterOrgUnit {
    id: number
    label: string
  }

  const filterSchema = createSchema({
    services: {
      documents: service<{ item: FilterDocument }>(),
      people: service<{ item: FilterPerson }>(),
      orgUnits: service<{ item: FilterOrgUnit }>(),
    },
    relationships: {
      documents: ({ one: oneRel }) => ({
        person: oneRel({ sourceField: 'personId', destService: 'people', destField: 'id' }),
      }),
      people: ({ one: oneRel }) => ({
        orgUnit: oneRel({ sourceField: 'orgUnitId', destService: 'orgUnits', destField: 'id' }),
      }),
    },
  })

  const { App, figbird, feathers } = createTestApp(filterSchema, {
    documents: { data: {} },
    people: {
      data: {
        1: { id: 1, name: 'Ari', orgUnitId: 1 },
        2: { id: 2, name: 'Bea', orgUnitId: 2 },
      },
    },
    orgUnits: {
      data: {
        1: { id: 1, label: 'Engineering' },
        2: { id: 2, label: 'People' },
      },
    },
  })
  const { render, unmount, flush, $all } = dom()

  function Documents() {
    const people = useStatusQuery(figbird.q.people.related('orgUnit'))
    const documents = useStatusQuery(
      figbird.q.documents
        .where({ 'person.orgUnit.label': 'Engineering' })
        .related('person', person => person.related('orgUnit')),
    )

    if (people.status !== 'success' || documents.status !== 'success') {
      return <div className='loading'>Loading...</div>
    }

    return (
      <ul>
        {documents.data.map(document => (
          <li key={document.id} className='document'>
            {document.title} - {document.person?.orgUnit?.label ?? 'unknown'}
          </li>
        ))}
      </ul>
    )
  }

  render(
    <App>
      <Documents />
    </App>,
  )
  await flush()

  t.deepEqual(
    $all('.document').map(node => node.innerHTML),
    [],
  )

  await feathers.service('documents').create({ id: 1, title: 'Matching doc', personId: 1 })
  await feathers.service('documents').create({ id: 2, title: 'Filtered out doc', personId: 2 })
  await flush()

  t.deepEqual(
    $all('.document').map(node => node.innerHTML),
    ['Matching doc - Engineering'],
  )

  const findCountAfterRootEvents = feathers.service('documents').counts.find

  await feathers.service('people').patch(1, { name: 'Ari Renamed' })
  await flush()

  t.is(
    feathers.service('documents').counts.find,
    findCountAfterRootEvents,
    'unrelated middle-row field changes should not refetch relation-filtered roots',
  )

  await feathers.service('people').patch(1, { orgUnitId: 2 })
  await flush()

  t.is(
    feathers.service('documents').counts.find,
    findCountAfterRootEvents + 1,
    'join-field changes on a middle relation should refetch relation-filtered roots',
  )

  await feathers.service('orgUnits').patch(2, { label: 'Engineering' })
  await flush()

  t.is(
    feathers.service('documents').counts.find,
    findCountAfterRootEvents + 2,
    'filter-field changes on a leaf relation should refetch relation-filtered roots',
  )

  const findCountBeforeInvalidation = feathers.service('documents').counts.find
  feathers.service('orgUnits').data[2] = { id: 2, label: 'People' }
  feathers.service('orgUnits').emit('patched', { id: 2 })
  await flush()

  t.is(
    feathers.service('documents').counts.find,
    findCountBeforeInvalidation + 2,
    'invalidation should refetch the graph once, then once more after its cache refresh',
  )
  t.deepEqual(
    figbird.getState().get('orgUnits')!.entities.get('2'),
    { id: 2, label: 'People' },
    'the invalidation should refresh the relation cache before the root graph reacts',
  )

  unmount()
})

it('realtime: a filter through a many relation keeps server rows and reconciles root events', async t => {
  const { App, figbird, feathers } = createApp()
  const { render, unmount, flush, $all } = dom()

  function Issues() {
    const issues = useStatusQuery(figbird.q.issues.where({ 'comments.authorId': 1 }))
    if (issues.status !== 'success') return <div>Loading</div>
    return (
      <ul>
        {issues.data.map(issue => (
          <li key={issue.id} className='issue'>
            {issue.title}
          </li>
        ))}
      </ul>
    )
  }

  render(
    <App>
      <Issues />
    </App>,
  )
  await flush()
  const findCount = feathers.service('issues').counts.find

  await feathers.service('issues').patch(1, { title: 'First issue, renamed' })
  await flush()

  t.deepEqual(
    $all('.issue').map(node => node.innerHTML),
    ['First issue, renamed', 'Second issue', 'Third issue'],
  )
  t.is(feathers.service('issues').counts.find, findCount + 1, 'the root reconciles with the server')

  unmount()
})

it('realtime: related-service bursts reconcile a relation-filtered root through the cooldown', async t => {
  const clock = new TestClock()
  const feathers = mockFeathers({
    issues: { data: { 1: { id: 1, title: 'First issue', status: 'open', creatorId: 1 } } },
    comments: { data: {} },
  })
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    clock,
    eventBatchInterval: 0,
    reconcileCooldown: 60_000,
  })
  const ref = figbird.query(figbird.q.issues.where({ 'comments.authorId': 1 }))
  const unsub = ref.subscribe(() => {})
  await clock.advance(0)
  const findCount = feathers.service('issues').counts.find

  for (let id = 10; id < 15; id++) {
    await feathers.service('comments').create({ id, issueId: 1, authorId: 2, body: 'Unrelated' })
    await clock.advance(0)
  }
  t.is(feathers.service('issues').counts.find, findCount + 1, 'the leading edge reconciles once')

  await clock.advance(60_000)
  t.is(feathers.service('issues').counts.find, findCount + 2, 'one trailing reconcile')

  unsub()
})

it('realtime: root-only predicates decide rows whose related row is not cached', async t => {
  const { figbird, feathers } = createTestApp(
    schema,
    {
      issues: { data: { 1: { id: 1, title: 'Open', status: 'open', creatorId: 1 } } },
      users: { data: { 1: { id: 1, name: 'Alice', email: 'alice@example.com' } } },
    },
    { queryAwareFind: true },
  )
  // No query fetches users, so creator rows are never cached.
  const closedByBob = figbird.query(
    figbird.q.issues.where({ status: 'closed', 'creator.name': 'Bob' }),
  )
  const openOrBob = figbird.query(
    figbird.q.issues.where({ $or: [{ status: 'open' }, { 'creator.name': 'Bob' }] }),
  )
  const unsubs = [closedByBob.subscribe(() => {}), openOrBob.subscribe(() => {})]
  await flushTasks()
  const findCount = feathers.service('issues').counts.find

  await feathers.service('issues').create({ id: 2, title: 'New', status: 'open', creatorId: 1 })
  await flushTasks()

  t.deepEqual(
    (openOrBob.getSnapshot().data as Issue[]).map(issue => issue.id),
    [1, 2],
    'the open branch admits the create locally',
  )
  t.is(feathers.service('issues').counts.find, findCount, 'neither query needs the server')

  for (const unsub of unsubs) unsub()
})

it('realtime: a null FK is a known absence, so the other $or branch keeps the row', async t => {
  const { App, figbird, feathers } = createTestApp(schema, {
    issues: { data: { 1: { id: 1, title: 'Unassigned', status: 'open', creatorId: null } } },
    users: { data: {} },
  })
  const { render, unmount, flush, $all } = dom()

  function Issues() {
    const issues = useStatusQuery(
      figbird.q.issues.where({ $or: [{ status: 'open' }, { 'creator.name': 'Alice' }] }),
    )
    if (issues.status !== 'success') return <div>Loading</div>
    return (
      <ul>
        {issues.data.map(issue => (
          <li key={issue.id} className='issue'>
            {issue.title}
          </li>
        ))}
      </ul>
    )
  }

  render(
    <App>
      <Issues />
    </App>,
  )
  await flush()
  const findCount = feathers.service('issues').counts.find

  await feathers.service('issues').patch(1, { title: 'Still unassigned' })
  await flush()

  t.deepEqual(
    $all('.issue').map(node => node.innerHTML),
    ['Still unassigned'],
  )
  t.is(feathers.service('issues').counts.find, findCount, 'decided locally, no refetch')

  unmount()
})

it('realtime: a string foreign key resolves the cached row with that numeric id', async t => {
  const { figbird, feathers } = createTestApp(schema, {
    issues: { data: { 1: { id: 1, title: 'First issue', status: 'open', creatorId: '1' } } },
    users: { data: { 1: { id: 1, name: 'Alice', email: 'alice@example.com' } } },
  })
  const users = figbird.query(figbird.q.users)
  const byAlice = figbird.query(figbird.q.issues.where({ 'creator.name': 'Alice' }))
  const unsubs = [users.subscribe(() => {}), byAlice.subscribe(() => {})]
  await flushTasks()
  const findCount = feathers.service('issues').counts.find

  await feathers.service('issues').patch(1, { title: 'Renamed' })
  await flushTasks()

  t.deepEqual(
    (byAlice.getSnapshot().data as Issue[]).map(issue => issue.title),
    ['Renamed'],
  )
  t.is(feathers.service('issues').counts.find, findCount, 'decided locally, no refetch')

  for (const unsub of unsubs) unsub()
})

it('realtime: a visible row the matcher cannot decide still takes new values', async t => {
  const feathers = mockFeathers({
    issues: { data: { 1: { id: 1, title: 'First issue', status: 'open', creatorId: 1 } } },
    users: { data: {} },
  })
  // A hidden tab defers the reconcile, so only the local merge can show the patch.
  let hidden = true
  let onVisibilityChange = () => {}
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    eventBatchInterval: 0,
    visibility: {
      isHidden: () => hidden,
      onChange: listener => {
        onVisibilityChange = listener
        return () => {}
      },
    },
  })
  const ref = figbird.query(figbird.q.issues.where({ 'creator.name': 'Alice' }))
  const unsub = ref.subscribe(() => {})
  await flushTasks()
  const findCount = feathers.service('issues').counts.find

  await feathers.service('issues').patch(1, { title: 'Renamed' })
  await flushTasks()
  t.deepEqual(
    (ref.getSnapshot().data as Issue[]).map(issue => issue.title),
    ['Renamed'],
  )

  hidden = false
  onVisibilityChange()
  await flushTasks()
  t.is(feathers.service('issues').counts.find, findCount + 1, 'membership still reconciles')

  unsub()
})

it('realtime: a null FK leaves predicates that match a missing relation to the server', async t => {
  const { figbird, feathers } = createTestApp(
    schema,
    { issues: { data: {} }, users: { data: {} } },
    { queryAwareFind: true },
  )
  // The server's join decides whether an unassigned issue satisfies $ne.
  const notAlice = figbird.query(figbird.q.issues.where({ 'creator.name': { $ne: 'Alice' } }))
  const unsub = notAlice.subscribe(() => {})
  await flushTasks()
  const findCount = feathers.service('issues').counts.find

  await feathers.service('issues').create({ id: 1, title: 'New', status: 'open', creatorId: null })
  await flushTasks()

  t.deepEqual(notAlice.getSnapshot().data, [], 'the server excludes the unassigned issue')
  t.is(feathers.service('issues').counts.find, findCount + 1, 'the root reconciles')

  unsub()
})

it('realtime: the server decides membership through a many relation', async t => {
  const { figbird, feathers } = createTestApp(
    schema,
    {
      issues: {
        data: {
          1: { id: 1, title: 'First issue', status: 'open', creatorId: 1 },
          2: { id: 2, title: 'Second issue', status: 'open', creatorId: 1 },
        },
      },
      comments: { data: { 1: { id: 1, issueId: 1, authorId: 1, body: 'By Alice' } } },
    },
    { queryAwareFind: true },
  )
  // The join a real server resolves for `comments.authorId`.
  const issues = feathers.service('issues')
  const find = issues.find.bind(issues)
  issues.find = (async ({ query: { 'comments.authorId': authorId, ...query } = {} } = {}) => {
    const result = await find({ query })
    const comments = Object.values(feathers.service('comments').data)
    const data = result.data.filter(issue =>
      comments.some(comment => comment.issueId === issue.id && comment.authorId === authorId),
    )
    return { ...result, total: data.length, data }
  }) as typeof issues.find
  const byBob = figbird.query(figbird.q.issues.where({ 'comments.authorId': 2 }))
  const unsub = byBob.subscribe(() => {})
  await flushTasks()
  const ids = () => (byBob.getSnapshot().data as Issue[]).map(issue => issue.id)
  t.deepEqual(ids(), [])

  await issues.create({ id: 3, title: 'Third issue', status: 'open', creatorId: 1 })
  await flushTasks()
  t.deepEqual(ids(), [], 'a new issue without a matching comment stays out')

  await feathers.service('comments').create({ id: 2, issueId: 2, authorId: 2, body: 'By Bob' })
  await flushTasks()
  t.deepEqual(ids(), [2], 'a matching comment brings its issue in')

  unsub()
})

it('realtime: junction and embed dependencies reconcile a relation-filtered root', async t => {
  const junction = createJunctionApp()
  const embed = createEmbedApp()
  const roles2 = junction.figbird.query(junction.figbird.q.roles2.where({ 'members.name': 'Dan' }))
  const roles = embed.figbird.query(embed.figbird.q.roles.where({ 'membersPreview.name': 'Erin' }))
  const unsubs = [roles2.subscribe(() => {}), roles.subscribe(() => {})]
  await flushTasks()
  const roles2Finds = junction.feathers.service('roles2').counts.find
  const rolesFinds = embed.feathers.service('roles').counts.find

  await junction.feathers.service('roleMembers').create({ id: 5, roleId: 3, userId: 4 })
  await embed.feathers.service('people').patch(5, { name: 'Erin E.' })
  await flushTasks()

  t.is(junction.feathers.service('roles2').counts.find, roles2Finds + 1, 'a junction row')
  t.is(embed.feathers.service('roles').counts.find, rolesFinds + 1, 'an embedded row')

  for (const unsub of unsubs) unsub()
})

it('realtime: a relation-filtered window reconciles a visible row it cannot decide', async t => {
  const { figbird, feathers } = createApp()
  // No query fetches users, so creators are never cached.
  const ref = figbird.query(
    figbird.q.issues.where({ 'creator.name': 'Alice' }).orderBy('id').limit(2),
  )
  const unsub = ref.subscribe(() => {})
  await flushTasks()
  const findCount = feathers.service('issues').counts.find

  await feathers.service('issues').patch(1, { title: 'Renamed' })
  await flushTasks()

  t.is(feathers.service('issues').counts.find, findCount + 1, 'the window reconciles')

  unsub()
})

it('realtime: a visible window row the matcher cannot decide still takes new values', async t => {
  const feathers = mockFeathers({
    issues: { data: { 1: { id: 1, title: 'First issue', status: 'open', creatorId: 1 } } },
    users: { data: {} },
  })
  // A hidden tab defers the reconcile, so only the local merge can show the patch.
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    eventBatchInterval: 0,
    visibility: { isHidden: () => true, onChange: () => () => {} },
  })
  const ref = figbird.query(
    figbird.q.issues.where({ 'creator.name': 'Alice' }).orderBy('id').limit(2),
  )
  const unsub = ref.subscribe(() => {})
  await flushTasks()

  await feathers.service('issues').patch(1, { title: 'Renamed' })
  await flushTasks()
  t.deepEqual(
    (ref.getSnapshot().data as Issue[]).map(issue => issue.title),
    ['Renamed'],
  )

  unsub()
})

it('realtime: a relation-filtered paginated root keeps its loaded pages on related changes', async t => {
  const { figbird, feathers } = createApp()
  const ref = figbird.query(
    figbird.q.issues.where({ 'comments.authorId': 1 }).orderBy('id').paginate({ pageSize: 1 }),
  )
  const unsub = ref.subscribe(() => {})
  await flushTasks()
  ref.loadMore()
  await flushTasks()
  t.is(ref.getSnapshot().data?.length, 2)
  const findCount = feathers.service('issues').counts.find

  await feathers.service('comments').create({ id: 9, issueId: 3, authorId: 1, body: 'New' })
  await flushTasks()

  t.is(ref.getSnapshot().data?.length, 2, 'loaded pages survive')
  t.is(feathers.service('issues').counts.find, findCount + 2, 'each loaded page reconciles')

  unsub()
})

it('local reads: a materialized service answers a relation filter only when related rows decide it', async t => {
  const { figbird, feathers } = createTestApp(
    schema,
    {
      issues: {
        data: {
          1: { id: 1, title: 'First issue', status: 'open', creatorId: 1 },
          2: { id: 2, title: 'Second issue', status: 'open', creatorId: 2 },
        },
      },
      users: {
        data: {
          1: { id: 1, name: 'Alice', email: 'alice@example.com' },
          2: { id: 2, name: 'Bob', email: 'bob@example.com' },
        },
      },
    },
    { queryAwareFind: true },
  )
  const subscribe = (ref: { subscribe: (listener: () => void) => () => void }) =>
    unsubs.push(ref.subscribe(() => {}))
  const unsubs: Array<() => void> = []
  subscribe(figbird.query(figbird.q.issues.all()))
  subscribe(figbird.query(figbird.q.users.where({ id: 1 })))
  await flushTasks()
  const findCount = feathers.service('issues').counts.find

  subscribe(figbird.query(figbird.q.issues.where({ 'creator.name': 'Alice' }).orderBy('id')))
  await flushTasks()
  t.is(
    feathers.service('issues').counts.find,
    findCount + 1,
    "Bob isn't cached: the server answers",
  )

  subscribe(figbird.query(figbird.q.users.all()))
  await flushTasks()
  const byBob = figbird.query(figbird.q.issues.where({ 'creator.name': 'Bob' }).orderBy('id'))
  subscribe(byBob)
  await flushTasks()
  t.deepEqual(
    (byBob.getSnapshot().data as Issue[]).map(issue => issue.id),
    [2],
  )
  t.is(feathers.service('issues').counts.find, findCount + 1, 'every creator is cached')

  for (const unsub of unsubs) unsub()
})

// A schema with a second hop (assignee → team), a self-reference (user → manager),
// and a relation whose destination has its own relation (comments → author).
function createNestedFilterApp(
  data: {
    issues?: Record<number, Record<string, unknown>>
    comments?: Record<number, Record<string, unknown>>
  } = {},
) {
  type AnyService = { item: Record<string, unknown> }
  const nestedSchema = createSchema({
    services: {
      issues: service<AnyService>(),
      users: service<AnyService>(),
      teams: service<AnyService>(),
      comments: service<AnyService>(),
    },
    relationships: {
      issues: ({ one, many }) => ({
        assignee: one({ sourceField: 'assigneeId', destService: 'users' }),
        comments: many({ sourceField: 'id', destService: 'comments', destField: 'issueId' }),
      }),
      users: ({ one }) => ({
        team: one({ sourceField: 'teamId', destService: 'teams' }),
        manager: one({ sourceField: 'managerId', destService: 'users' }),
      }),
      comments: ({ one }) => ({
        author: one({ sourceField: 'authorId', destService: 'users' }),
      }),
    },
  })
  return createTestApp(nestedSchema, {
    issues: { data: data.issues ?? { 1: { id: 1, title: 'A', assigneeId: 1 } } },
    users: {
      data: {
        1: { id: 1, name: 'Alice', status: 'active', teamId: 1, managerId: 2 },
        2: { id: 2, name: 'Boss', status: 'active', teamId: 1, managerId: null },
      },
    },
    teams: { data: { 1: { id: 1, name: 'Core' } } },
    comments: { data: data.comments ?? {} },
  })
}

function snapshotIds(ref: { getSnapshot: () => { data: unknown } }): number[] {
  return ((ref.getSnapshot().data ?? []) as Array<{ id: number }>).map(row => row.id)
}

for (const [name, where] of [
  ['deeper path first', { 'assignee.team.name': 'Core', 'assignee.status': 'active' }],
  ['shallower path first', { 'assignee.status': 'active', 'assignee.team.name': 'Core' }],
  ['sibling deep paths', { 'assignee.team.name': 'Core', 'assignee.manager.name': 'Boss' }],
  [
    'sibling deep paths, reversed',
    { 'assignee.manager.name': 'Boss', 'assignee.team.name': 'Core' },
  ],
] as const) {
  it(`realtime: filter paths sharing a first hop keep a matching row (${name})`, async t => {
    const { figbird, feathers } = createNestedFilterApp()
    const ref = figbird.query(figbird.q.issues.where(where))
    // Every related row is cached, so the matcher can decide the issue locally.
    const unsubs = [
      figbird.query(figbird.q.users).subscribe(() => {}),
      figbird.query(figbird.q.teams).subscribe(() => {}),
      ref.subscribe(() => {}),
    ]
    await flushTasks()
    t.deepEqual(snapshotIds(ref), [1])
    const findCount = feathers.service('issues').counts.find

    await feathers.service('issues').patch(1, { title: 'Renamed' })
    await flushTasks()

    t.deepEqual(snapshotIds(ref), [1], 'the issue still matches both paths')
    t.is(feathers.service('issues').counts.find, findCount, 'decided locally, no refetch')

    for (const unsub of unsubs) unsub()
  })
}

it('realtime: a relation refined by a related field is maintained by the server', async t => {
  const { figbird, feathers } = createNestedFilterApp({
    comments: { 10: { id: 10, issueId: 1, authorId: 1, body: 'x' } },
  })
  const query = figbird.q.issues.related('comments', c => c.where({ 'author.name': 'Alice' }))
  const comments = () =>
    (ref.getSnapshot().data as Array<{ comments: Array<{ id: number; body: string }> }>)[0]!
      .comments
  const ref = figbird.query(query)
  const unsub = ref.subscribe(() => {})
  await flushTasks()
  t.deepEqual(
    comments().map(comment => comment.id),
    [10],
  )
  const findCount = feathers.service('comments').counts.find

  await feathers.service('comments').patch(10, { body: 'edited' })
  await flushTasks()
  t.deepEqual(
    comments().map(comment => comment.body),
    ['edited'],
    'the patched comment stays',
  )
  t.is(feathers.service('comments').counts.find, findCount + 1, 'the server decides membership')

  await feathers.service('comments').create({ id: 11, issueId: 1, authorId: 1, body: 'new' })
  await flushTasks()
  t.deepEqual(
    comments().map(comment => comment.id),
    [10, 11],
    'a new matching comment arrives with the refetch',
  )

  const node = figbird.explain(query).nodes.find(n => n.path === 'comments')!
  t.is(node.class, 'server-authoritative')
  t.is(node.realtime, 'refetch')
  t.deepEqual(node.reasons, [{ code: 'relational-filter', detail: 'author.name' }])

  unsub()
})

it('realtime: author changes reconcile only the refined comments, even from an empty list', async t => {
  const { figbird, feathers } = createNestedFilterApp({
    comments: { 10: { id: 10, issueId: 1, authorId: 2 } },
  })
  const users = feathers.service('users')
  const comments = feathers.service('comments')
  // Translate the server-side join before the mock applies its filters and pagination.
  comments.options.queryAware = true
  const find = comments.find.bind(comments)
  comments.find = params => {
    const { 'author.name': name, ...query } = params?.query ?? {}
    const authors = Object.values(users.data).filter(user => user.name === name)
    return find({ ...params, query: { ...query, authorId: { $in: authors.map(user => user.id) } } })
  }
  const ref = figbird.query(
    figbird.q.issues.related('comments', c => c.where({ 'author.name': 'Alice' })),
  )
  const unsub = ref.subscribe(() => {})
  t.teardown(unsub)
  await flushTasks()
  const ids = () =>
    (ref.getSnapshot().data as Array<{ comments: { id: number }[] }>)[0]!.comments.map(
      row => row.id,
    )
  const rootFinds = feathers.service('issues').counts.find
  const leafFinds = comments.counts.find
  t.deepEqual(ids(), [])

  await users.patch(2, { name: 'Alice' })
  await flushTasks()
  t.deepEqual(ids(), [10])
  t.is(comments.counts.find, leafFinds + 1)

  await users.patch(2, { status: 'inactive' })
  await flushTasks()
  t.is(comments.counts.find, leafFinds + 1)

  await users.patch(2, { name: 'Bob' })
  await flushTasks()
  t.deepEqual(ids(), [])
  t.is(comments.counts.find, leafFinds + 2)
  t.is(feathers.service('issues').counts.find, rootFinds)
})

it('realtime: a self-referential relation filter reconciles when the related row changes', async t => {
  const { figbird, feathers } = createNestedFilterApp()
  const ref = figbird.query(figbird.q.users.where({ 'manager.status': 'active' }))
  const unsub = ref.subscribe(() => {})
  await flushTasks()
  t.is(feathers.service('users').counts.find, 1, 'initial mount fetches once')

  // The store re-evaluates only the patched row; user 1 points at it.
  await feathers.service('users').patch(2, { status: 'inactive' })
  await flushTasks()

  t.is(feathers.service('users').counts.find, 2, 'the root reconciles')

  unsub()
})

it('realtime: a self-referential relation filter ignores fields it does not read', async t => {
  const { figbird, feathers } = createNestedFilterApp()
  const ref = figbird.query(figbird.q.users.where({ 'manager.status': 'active' }))
  const unsub = ref.subscribe(() => {})
  await flushTasks()
  t.is(feathers.service('users').counts.find, 1, 'initial mount fetches once')

  await feathers.service('users').patch(2, { name: 'Renamed' })
  // A row's own FK is its own membership, which the store's matcher decides.
  await feathers.service('users').patch(1, { name: 'Also renamed' })
  await flushTasks()

  t.is(feathers.service('users').counts.find, 1, 'no reconcile')

  unsub()
})

it('optimistic queue: projected dependency changes update relational filters without refetching', async t => {
  interface FilterDocument {
    id: number
    title: string
    personId: number
  }
  interface FilterPerson {
    id: number
    name: string
    orgUnitId: number
  }
  interface FilterOrgUnit {
    id: number
    label: string
  }

  const filterSchema = createSchema({
    services: {
      documents: service<{ item: FilterDocument }>(),
      people: service<{ item: FilterPerson }>(),
      orgUnits: service<{ item: FilterOrgUnit }>(),
    },
    relationships: {
      documents: ({ one }) => ({
        person: one({ sourceField: 'personId', destService: 'people', destField: 'id' }),
      }),
      people: ({ one }) => ({
        orgUnit: one({ sourceField: 'orgUnitId', destService: 'orgUnits', destField: 'id' }),
      }),
    },
  })

  const { App, figbird, feathers } = createTestApp(filterSchema, {
    documents: { data: {} },
    people: { data: { 1: { id: 1, name: 'Ari', orgUnitId: 1 } } },
    orgUnits: {
      data: {
        1: { id: 1, label: 'Engineering' },
        2: { id: 2, label: 'People' },
      },
    },
  })
  const { render, unmount, flush, act, $all } = dom()

  function Documents() {
    useStatusQuery(figbird.q.people.related('orgUnit'))
    const documents = useStatusQuery(
      figbird.q.documents
        .where({ 'person.orgUnit.label': 'Engineering' })
        .related('person', person => person.related('orgUnit')),
    )
    if (documents.status !== 'success') return <div>Loading</div>
    return (
      <ul>
        {documents.data.map(document => (
          <li className='document' key={document.id}>
            {document.title}
          </li>
        ))}
      </ul>
    )
  }

  render(
    <App>
      <Documents />
    </App>,
  )
  await flush()
  await feathers.service('documents').create({ id: 1, title: 'Plan', personId: 1 })
  await flush()
  t.deepEqual(
    $all('.document').map(node => node.innerHTML),
    ['Plan'],
  )

  const findCount = feathers.service('documents').counts.find
  let resolvePatch!: (item: FilterPerson) => void
  feathers.service('people').patch = (() =>
    new Promise(resolve => {
      resolvePatch = resolve
    })) as never
  const queue = figbird.createMutationQueue({ schedule: () => ({ wait: 10_000 }) })
  let pending!: Promise<FilterPerson>
  act(() => {
    pending = queue.m.people.patch(1, { orgUnitId: 2 })
  })

  t.deepEqual(
    $all('.document').map(node => node.innerHTML),
    [],
  )
  t.is(
    feathers.service('documents').counts.find,
    findCount,
    'projected dependency changes are resolved from local entities',
  )

  await act(async () => {
    queue.flush()
    resolvePatch({ id: 1, name: 'Ari', orgUnitId: 2 })
    await pending
  })
  t.is(
    feathers.service('documents').counts.find,
    findCount + 1,
    'the relation-filtered root reconciles once after the mutation lane drains',
  )
  unmount()
})

it('optimistic queue: child patches update an assembled relation before transport', async t => {
  const { App, figbird, feathers } = createApp()
  const { render, unmount, flush, act, $ } = dom()

  function IssueComments() {
    const issue = useStatusQuery(figbird.q.issues.get(1).related('comments'))
    if (issue.status !== 'success') return <div>Loading</div>
    return <div className='body'>{issue.data!.comments[0]?.body}</div>
  }

  render(
    <App>
      <IssueComments />
    </App>,
  )
  await flush()

  let resolvePatch!: (item: Comment) => void
  feathers.service('comments').patch = (() =>
    new Promise(resolve => {
      resolvePatch = resolve
    })) as never
  const queue = figbird.createMutationQueue({ schedule: () => ({ wait: 10_000 }) })
  let pending!: Promise<Comment>
  act(() => {
    pending = queue.m.comments.patch(1, { body: 'Optimistic body' })
  })

  t.is($('.body')?.innerHTML, 'Optimistic body')
  t.is(feathers.service('comments').counts.patch, 0)

  await act(async () => {
    queue.flush()
    resolvePatch({ id: 1, issueId: 1, authorId: 2, body: 'Optimistic body' })
    await pending
  })
  unmount()
})

it('realtime: child entity arrival on nested relation updates the assembled view', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createApp()

  function IssueWithCommentReactions() {
    const issue = useStatusQuery(
      figbird.q.issues.get(1).related('comments', c => c.related('reactions')),
    )
    if (issue.status !== 'success') return <div className='loading'>Loading...</div>
    const data = issue.data as Issue & {
      comments: Array<Comment & { reactions: Reaction[] }>
    }
    return (
      <div className='issue-detail'>
        {data.comments.map(c => (
          <div key={c.id} className='comment' data-id={c.id}>
            r={c.reactions.length}
          </div>
        ))}
      </div>
    )
  }

  render(
    <App>
      <IssueWithCommentReactions />
    </App>,
  )
  await flush()

  // Issue 1 has comments 1 (2 reactions), 2 (1 reaction)
  t.is($('.comment[data-id="1"]')!.innerHTML, 'r=2')
  t.is($('.comment[data-id="2"]')!.innerHTML, 'r=1')

  const ref = figbird.query(
    figbird.q.issues.get(1).related('comments', c => c.related('reactions')),
  )
  const before = ref.getSnapshot().data

  // New reaction on comment 2 should propagate into the nested view.
  await feathers.service('reactions').create({
    id: 99,
    commentId: 2,
    userId: 1,
    emoji: '🚀',
  })
  await flush()

  t.is($('.comment[data-id="2"]')!.innerHTML, 'r=2')

  const after = ref.getSnapshot().data
  t.not(after, before, 'the changed parent receives a new identity')
  t.is(after?.comments[0], before?.comments[0], 'the untouched sibling retains its identity')
  t.is(after?.comments[0]?.reactions, before?.comments[0]?.reactions)
  t.not(after?.comments[1], before?.comments[1], 'the changed nested child receives a new identity')
  unmount()
})

// ============================================================================
// Suspense Tests — useQuery suspends on cold first mount, never re-suspends
// ============================================================================

class ErrorBoundary extends React.Component<
  { fallback: (err: Error) => React.ReactNode; children?: React.ReactNode },
  { error: Error | null }
> {
  override state = { error: null as Error | null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  override render() {
    if (this.state.error) return this.props.fallback(this.state.error)
    return this.props.children
  }
}

it('suspense: first-mount cold shows fallback, then data', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createApp()

  function IssueDetail() {
    const data = useQuery(figbird.q.issues.get(1).related('creator'))
    // With Suspense mode, data is guaranteed to be defined here.
    const issue = data as Issue & { creator: User | null }
    return (
      <div className='issue-detail'>
        <div className='title'>{issue.title}</div>
        <div className='creator'>{issue.creator?.name ?? 'Unknown'}</div>
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <IssueDetail />
      </React.Suspense>
    </App>,
  )

  // Before flushing: the promise thrown by useQuery triggers Suspense to render fallback.
  t.truthy($('.fallback'))
  t.falsy($('.issue-detail'))

  await flush()

  // After flush: promise resolved, data rendered.
  t.falsy($('.fallback'))
  t.truthy($('.issue-detail'))
  t.is($('.title')!.innerHTML, 'First issue')
  t.is($('.creator')!.innerHTML, 'Alice')
  t.is(feathers.service('issues').counts.get, 1, 'commit must reuse the cold Suspense fetch')
  t.is(feathers.service('users').counts.find, 1, 'relations must not revalidate on commit')

  unmount()
})

test('get(): consecutive getSnapshot reads return ref-equal results (regression)', async t => {
  // Without caching the wrapped [data] array in #rootDataAsArray, the inputsChanged
  // check in getSnapshot trips on every read for `.get()` queries because the wrapper
  // array is a fresh allocation each call. lastSnapshot would be rebuilt each time and
  // useSyncExternalStore enters an infinite render loop ("getSnapshot should be cached").
  const { figbird } = createApp()

  const ref = figbird.query(figbird.q.issues.get(1).related('creator'))

  // Subscribe so the underlying query actually fires.
  const unsubscribe = ref.subscribe(() => {})
  // Wait for the underlying queries to resolve.
  await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve, 0))

  const a = ref.getSnapshot()
  const b = ref.getSnapshot()
  const c = ref.getSnapshot()

  t.is(a.status, 'success')
  t.is(a, b, 'getSnapshot must return ref-equal results when nothing has changed')
  t.is(b, c, 'getSnapshot must stay stable across consecutive reads')

  unsubscribe()
})

it('suspense: refetch does not re-suspend', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird } = createApp()

  let refetchFn: (() => void) | null = null

  function IssueDetail() {
    const { data, isFetching, refetch } = useQueryResult(figbird.q.issues.get(1).related('creator'))
    useLayoutEffect(() => {
      refetchFn = refetch
    })
    const issue = data as Issue & { creator: User | null }
    return (
      <div className='issue-detail' data-fetching={isFetching}>
        <div className='title'>{issue.title}</div>
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <IssueDetail />
      </React.Suspense>
    </App>,
  )
  await flush()

  t.truthy($('.issue-detail'))
  t.is($('.title')!.innerHTML, 'First issue')

  // Trigger a refetch — the component must not unmount / show fallback again.
  await flush(() => {
    refetchFn!()
  })

  t.truthy($('.issue-detail'))
  t.falsy($('.fallback'))
  t.is($('.title')!.innerHTML, 'First issue')

  unmount()
})

it('suspense: param change inside startTransition keeps previous render committed', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createApp()

  let setIssueId: ((id: number) => void) | null = null

  function IssueDetail() {
    const [issueId, _setIssueId] = React.useState(1)
    useLayoutEffect(() => {
      setIssueId = _setIssueId
    }, [_setIssueId])
    const { data, isFetching } = useQueryResult(figbird.q.issues.get(issueId).related('creator'))
    const issue = data as Issue & { creator: User | null }
    return (
      <div className='issue-detail' data-fetching={isFetching}>
        <div className='title'>{issue.title}</div>
        <div className='id' data-current-id={issueId} />
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <IssueDetail />
      </React.Suspense>
    </App>,
  )
  await flush()

  t.is($('.title')!.innerHTML, 'First issue')
  t.is($('.id')!.getAttribute('data-current-id'), '1')

  // Slow down the next fetch so we can catch the transition window.
  feathers.service('issues').setDelay(30)

  // Update the param INSIDE startTransition — React keeps the previous render
  // committed while the new query resolves; the fallback must NOT flash.
  await flush(() => {
    React.startTransition(() => {
      setIssueId!(2)
    })
  })

  t.falsy($('.fallback'), 'fallback must not flash on transition-driven param change')
  t.truthy($('.issue-detail'))

  unmount()
})

it('suspense: first-mount error throws to ErrorBoundary', async t => {
  const caughtErrors: unknown[] = []
  const { render, unmount, flush, $, act } = dom({
    onCaughtError: error => caughtErrors.push(error),
  })
  const { App, figbird, feathers } = createApp()

  // Make the root fetch reject — this should trigger throw to the ErrorBoundary on
  // first mount, not render the fallback nor the component. `.get()` fetches via
  // the resource verb, so break `get`.
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  feathers.service('issues').get = async () => {
    throw new Error('boom')
  }

  function IssueDetail() {
    const data = useQuery(figbird.q.issues.get(1))
    const issue = data as Issue
    return <div className='issue-detail'>{issue.title}</div>
  }

  render(
    <App>
      <ErrorBoundary fallback={err => <div className='boundary'>{err.message}</div>}>
        <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
          <IssueDetail />
        </React.Suspense>
      </ErrorBoundary>
    </App>,
  )
  // Let promise rejection propagate.
  await act(async () => {
    await flush()
  })

  // onCaughtError is a React 19 root option; the boundary assertions cover React 18.
  if (REACT_19) t.deepEqual(caughtErrors, [new Error('boom')])
  t.truthy($('.boundary'))
  t.is($('.boundary')!.innerHTML, 'boom')
  t.falsy($('.issue-detail'))

  unmount()
})

it('suspense: refetch failure keeps previous data, exposes error, clears on recovery', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createApp()

  let refetchFn: (() => void) | null = null

  function IssueDetail() {
    const { data, error, refetch } = useQueryResult(figbird.q.issues.get(1).related('creator'))
    const rawData = useQuery(figbird.q.issues.get(1).related('creator'))
    useLayoutEffect(() => {
      refetchFn = refetch
    })
    const issue = data as Issue & { creator: User | null }
    return (
      <div className='issue-detail' data-error={error ? error.message : ''}>
        <div className='title'>{issue.title}</div>
        <div className='raw-title'>{rawData?.title}</div>
        <div className='creator'>{issue.creator?.name}</div>
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <IssueDetail />
      </React.Suspense>
    </App>,
  )
  await flush()

  t.is($('.title')!.innerHTML, 'First issue')
  t.is($('.issue-detail')!.getAttribute('data-error'), '')

  // Break the service, then refetch. The screen must stay mounted with the last good
  // data (no fallback, no ErrorBoundary) and surface the failure via `error`.
  // `.get()` fetches via the resource verb, so break `get`.
  const originalGet = feathers.service('issues').get
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  feathers.service('issues').get = async () => {
    throw new Error('network down')
  }

  await flush(() => {
    refetchFn!()
  })

  t.falsy($('.fallback'))
  t.is($('.title')!.innerHTML, 'First issue')
  t.is($('.raw-title')!.innerHTML, 'First issue')
  t.is($('.issue-detail')!.getAttribute('data-error'), 'network down')

  const stored = figbird.queryDesc({ serviceName: 'issues', method: 'get', resourceId: 1 })
  const state = stored.getSnapshot()
  t.is(state?.status, 'success', 'background failures retain the store result')
  t.is(state?.error?.message, 'network down')
  t.is(stored.getRows()[0], state?.data, 'get snapshots and normalized rows share the entity')

  await flush(async () => {
    await feathers.service('issues').patch(1, { title: 'Edited while offline' })
    await feathers.service('users').patch(1, { name: 'Updated creator' })
  })
  t.is($('.title')!.innerHTML, 'Edited while offline')
  t.is($('.creator')!.innerHTML, 'Updated creator')
  t.is($('.issue-detail')!.getAttribute('data-error'), 'network down')

  // Heal the service and refetch again — the error clears on the next successful fetch.
  feathers.service('issues').get = originalGet
  await flush(() => {
    refetchFn!()
  })

  t.is($('.title')!.innerHTML, 'Edited while offline')
  t.is($('.issue-detail')!.getAttribute('data-error'), '')

  unmount()
})

it('suspense: root item removed while on screen keeps data and surfaces ItemRemovedError', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createApp()

  function IssueDetail() {
    const { data, error } = useQueryResult(figbird.q.issues.get(1).related('creator'))
    const issue = data as Issue & { creator: User | null }
    return (
      <div className='issue-detail' data-error={error ? error.name : ''}>
        <div className='title'>{issue.title}</div>
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <IssueDetail />
      </React.Suspense>
    </App>,
  )
  await flush()

  t.is($('.title')!.innerHTML, 'First issue')
  t.is($('.issue-detail')!.getAttribute('data-error'), '')

  // Remove the entity behind the get root. The screen keeps the stale item — the
  // consumer decides what "deleted while viewing" looks like via error.name.
  await feathers.service('issues').remove(1)
  await flush()

  t.falsy($('.fallback'))
  t.is($('.title')!.innerHTML, 'First issue')
  t.is($('.issue-detail')!.getAttribute('data-error'), 'ItemRemovedError')

  unmount()
})

it('suspense: revisiting a query with warm nested relations does not re-suspend', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird } = createApp()

  function IssueWithCommentReactions({ issueId }: { issueId: number }) {
    const data = useQuery(
      figbird.q.issues.get(issueId).related('comments', c => c.related('reactions')),
    )
    if (!data) return <div className='empty'>none</div>
    return <div className='view' data-id={data.id} data-comments={data.comments.length} />
  }

  // Mount with issue 1 — fetches root + comments + reactions, all get cached in QueryStore
  function Shell({ id }: { id: number }) {
    return (
      <React.Suspense fallback={<div className='fallback'>Loading…</div>}>
        <IssueWithCommentReactions issueId={id} />
      </React.Suspense>
    )
  }

  render(
    <App>
      <Shell id={1} />
    </App>,
  )
  await flush()
  t.truthy($('.view'))

  // Unmount — RelationalQueryRef is evicted from figbird's cache (listeners → 0), but
  // the underlying per-query data stays in QueryStore.
  unmount()

  // Mount again with the SAME issue. The fresh RelationalQueryRef has no private state,
  // so it must seed itself from the warm QueryStore cache — including nested relations —
  // synchronously. If it doesn't, areExpectedRelationsSynced reports false for
  // comments.reactions and we'd flash the Suspense fallback.
  const remount = dom()
  remount.render(
    <App>
      <Shell id={1} />
    </App>,
  )

  // Crucially: no fallback should be visible at this point, even before flush. The warm
  // cache should let the Suspense boundary render synchronously.
  t.falsy(remount.$('.fallback'), 'fallback must not appear on warm-cache remount')
  t.truthy(remount.$('.view'))

  remount.unmount()
})

it('empty top-level relation does not hang loading', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createApp()

  // Force the issues service to return no rows — this exercises the empty-source-values
  // path on the comments relation. Before the fix, the relation query would never be
  // created (because there's nothing to fetch), yet the snapshot's loading check
  // compared relationQueryRefs.size to ast.related size and hung loading forever.
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  feathers.service('issues').find = async () => ({ total: 0, limit: 100, skip: 0, data: [] }) as any

  function IssueList() {
    const issues = useStatusQuery(figbird.q.issues.related('comments'))
    if (issues.status === 'loading') return <div className='loading'>Loading...</div>
    if (issues.status === 'error') return <div className='error'>{issues.error.message}</div>
    const data = issues.data as unknown as Issue[]
    return <div className='list' data-count={data.length} />
  }

  render(
    <App>
      <IssueList />
    </App>,
  )
  await flush()

  t.truthy($('.list'))
  t.is($('.list')!.getAttribute('data-count'), '0')

  unmount()
})

it('useQuery: refined relations assemble from the relation query result, not the service cache', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird } = createExactQueryApp()

  function CachePolluter() {
    useFind('departments')
    useFind('people')
    useFind('employments')
    return null
  }

  function CompanyView() {
    const data = useQuery(
      figbird.q.companies
        .get(1)
        .related('departments', d => d.where({ archived: false }))
        .related('people', p =>
          p
            .where({ status: 'active' })
            .related('currentEmployment', e => e.where({ effectiveAt: '2025-04-23' })),
        ),
    )

    if (!data) return <div className='empty'>none</div>

    return (
      <div
        className='company'
        data-departments={data.departments.map(d => d.name).join(',')}
        data-people={data.people.map(p => p.name).join(',')}
        data-employment={data.people[0]?.currentEmployment?.title ?? 'none'}
      />
    )
  }

  render(
    <App>
      <CachePolluter />
      <React.Suspense fallback={<div className='loading'>Loading...</div>}>
        <CompanyView />
      </React.Suspense>
    </App>,
  )

  await flush()

  t.truthy($('.company'))
  t.is($('.company')!.getAttribute('data-departments'), 'Engineering')
  t.is($('.company')!.getAttribute('data-people'), 'Alice')
  t.is($('.company')!.getAttribute('data-employment'), 'Current role')

  unmount()
})

it('useQuery: profile graph fetches manager and windowed direct reports on demand', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird } = createProfileQueryApp()

  function ProfileView() {
    const data = useQuery(
      figbird.q.people
        .get(1)
        .related('manager')
        .related('currentEmployment', e => e.where({ effectiveAt: '2025-04-24' }))
        .related('directReports', r =>
          r
            .where({ status: 'active' })
            .orderBy('startDate', 'desc')
            .orderBy('id', 'asc')
            .limit(2)
            .related('currentEmployment', e => e.where({ effectiveAt: '2025-04-24' })),
        ),
    )

    if (!data) return <div className='empty'>none</div>

    return (
      <div
        className='profile'
        data-name={data.name}
        data-role={data.currentEmployment?.title ?? 'none'}
        data-manager={data.manager?.name ?? 'none'}
        data-reports={data.directReports.map(p => p.name).join(',')}
        data-report-roles={data.directReports
          .map(p => p.currentEmployment?.title ?? 'none')
          .join(',')}
      />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='loading'>Loading...</div>}>
        <ProfileView />
      </React.Suspense>
    </App>,
  )

  await flush()

  t.truthy($('.profile'))
  t.is($('.profile')!.getAttribute('data-name'), 'Alice')
  t.is($('.profile')!.getAttribute('data-role'), 'Head of Product')
  t.is($('.profile')!.getAttribute('data-manager'), 'Mira')
  t.is($('.profile')!.getAttribute('data-reports'), 'Bob,Cara')
  t.is($('.profile')!.getAttribute('data-report-roles'), 'Engineer,Designer')

  unmount()
})

it('useQuery: server refetches a server-authoritative query from its service event', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createServerProjectionQueryApp()
  const periodsService = feathers.service('timeAwayPeriods')

  function PeriodView() {
    // Find-one is spelled `.limit(1)` — `.get()` is the pk/resource fetch.
    const { data, isFetching } = useQueryResult(
      figbird.q.timeAwayPeriods.where({ personId: 1 }).limit(1).server(),
    )
    const period = data[0]

    if (!period) return <div className='empty'>none</div>

    return (
      <div
        className='period'
        data-balance={String(period.balance)}
        data-fetching={String(isFetching)}
      />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='loading'>Loading...</div>}>
        <PeriodView />
      </React.Suspense>
    </App>,
  )

  await flush()

  t.truthy($('.period'))
  t.is($('.period')!.getAttribute('data-balance'), '10')
  const initialFindCount = periodsService.counts.find

  await periodsService.patch(1, { balance: 12 })
  await flush()

  t.is($('.period')!.getAttribute('data-fetching'), 'false')
  t.is($('.period')!.getAttribute('data-balance'), '12')
  t.is(periodsService.counts.find, initialFindCount + 1)

  unmount()
})

it('useQuery: foreign-key changes fetch the new relation leaf', async t => {
  const { render, unmount, flush, act, $ } = dom()
  const { App, figbird, feathers } = createProfileQueryApp()

  function ProfileView() {
    const data = useQuery(figbird.q.people.get(1).related('manager'))

    if (!data) return <div className='empty'>none</div>

    return (
      <div
        className='profile'
        data-manager-fk={String(data.managerId ?? 'none')}
        data-manager={data.manager?.name ?? 'none'}
        data-manager-id={String(data.manager?.id ?? 'none')}
      />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='loading'>Loading...</div>}>
        <ProfileView />
      </React.Suspense>
    </App>,
  )

  await flush()

  t.is($('.profile')!.getAttribute('data-manager'), 'Mira')
  t.is($('.profile')!.getAttribute('data-manager-id'), '10')
  t.is($('.profile')!.getAttribute('data-manager-fk'), '10')

  let resolvePatch!: (item: ProfilePerson) => void
  feathers.service('people').patch = (() =>
    new Promise(resolve => {
      resolvePatch = resolve
    })) as never
  const queue = figbird.createMutationQueue({ schedule: () => ({ wait: 10_000 }) })
  let pending!: Promise<ProfilePerson>
  act(() => {
    pending = queue.m.people.patch(1, { managerId: 11 })
  })

  t.is(
    $('.profile')!.getAttribute('data-manager-fk'),
    '11',
    'the optimistic foreign key stays visible while its new relation leaf loads',
  )

  await flush()

  t.is($('.profile')!.getAttribute('data-manager'), 'Nia')
  t.is($('.profile')!.getAttribute('data-manager-id'), '11')

  await act(async () => {
    queue.flush()
    resolvePatch({
      id: 1,
      name: 'Alice',
      status: 'active',
      managerId: 11,
      startDate: '2024-01-01',
    })
    await pending
  })

  unmount()
})

it('useQuery: fixed-depth manager chains resolve through nested relations', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird } = createProfileQueryApp()

  function ManagerChainView() {
    const data = useQuery(
      figbird.q.people.get(1).related('manager', manager => manager.related('manager')),
    )

    if (!data) return <div className='empty'>none</div>

    return (
      <div
        className='chain'
        data-manager={data.manager?.name ?? 'none'}
        data-skip-manager={data.manager?.manager?.name ?? 'none'}
      />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='loading'>Loading...</div>}>
        <ManagerChainView />
      </React.Suspense>
    </App>,
  )

  await flush()

  t.is($('.chain')!.getAttribute('data-manager'), 'Mira')
  t.is($('.chain')!.getAttribute('data-skip-manager'), 'Nia')

  unmount()
})

it('useQuery: many-to-many through a join service expands nested relation leaves', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createMembershipQueryApp()

  function PersonTeamsView() {
    const data = useQuery(
      figbird.q.people.get(1).related('memberships', membership => membership.related('team')),
    )

    if (!data) return <div className='empty'>none</div>

    return (
      <div
        className='teams'
        data-teams={data.memberships.map(membership => membership.team?.name ?? 'none').join(',')}
      />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='loading'>Loading...</div>}>
        <PersonTeamsView />
      </React.Suspense>
    </App>,
  )

  await flush()

  t.is($('.teams')!.getAttribute('data-teams'), 'Engineering')

  await feathers.service('memberships').create({ id: 2, personId: 1, teamId: 2 })
  await flush()

  t.is($('.teams')!.getAttribute('data-teams'), 'Engineering,Operations')

  unmount()
})

it('useQuery: limited sorted relation refetches its server window after a visible item leaves', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createWindowQueryApp()
  const people = feathers.service('people')

  function CompanyView() {
    const { data, isFetching } = useQueryResult(
      figbird.q.companies.get(1).related('people', p =>
        p
          .where({ status: 'active' })
          .orderBy('startDate', 'desc')
          .orderBy('id', 'asc')
          .limit(2)
          .related('currentEmployment', e => e.where({ effectiveAt: '2025-04-23' })),
      ),
    )

    if (!data) return <div className='empty'>none</div>

    return (
      <div
        className='company'
        data-fetching={String(isFetching)}
        data-people={data.people.map(p => p.name).join(',')}
        data-employment={data.people.map(p => p.currentEmployment?.title ?? 'none').join(',')}
      />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='loading'>Loading...</div>}>
        <CompanyView />
      </React.Suspense>
    </App>,
  )

  await flush()

  t.truthy($('.company'))
  t.is($('.company')!.getAttribute('data-people'), 'Alice,Bob')
  t.is($('.company')!.getAttribute('data-employment'), 'Alice role,Bob role')

  people.setDelay(40)
  await flush(async () => {
    await people.patch(2, { status: 'inactive' })
  })

  t.is(
    $('.company')!.getAttribute('data-fetching'),
    'true',
    'a relation-only revalidation contributes to graph isFetching',
  )
  t.is($('.company')!.getAttribute('data-people'), 'Alice,Bob')

  await flush(() => new Promise(resolve => setTimeout(resolve, 50)))

  t.is($('.company')!.getAttribute('data-fetching'), 'false')
  t.is($('.company')!.getAttribute('data-people'), 'Alice,Cara')
  t.is($('.company')!.getAttribute('data-employment'), 'Alice role,Cara role')

  unmount()
})

it('useQuery: limited sorted many relation applies the window per parent', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createWindowQueryApp()

  function CompaniesView() {
    const data = useQuery(
      figbird.q.companies.orderBy('id', 'asc').related('people', p =>
        p
          .where({ status: 'active' })
          .orderBy('startDate', 'desc')
          .orderBy('id', 'asc')
          .limit(2)
          .related('currentEmployment', e => e.where({ effectiveAt: '2025-04-23' })),
      ),
      { staleTime: 0 },
    )

    return (
      <div
        className='companies'
        data-people={data
          .map(company => `${company.name}:${company.people.map(p => p.name).join(',')}`)
          .join('|')}
        data-employment={data
          .map(
            company =>
              `${company.name}:${company.people.map(p => p.currentEmployment?.title ?? 'none').join(',')}`,
          )
          .join('|')}
      />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='loading'>Loading...</div>}>
        <CompaniesView />
      </React.Suspense>
    </App>,
  )

  await flush()

  t.truthy($('.companies'))
  t.is($('.companies')!.getAttribute('data-people'), 'Acme:Alice,Bob|Globex:Eve,Finn')
  t.is(
    $('.companies')!.getAttribute('data-employment'),
    'Acme:Alice role,Bob role|Globex:Eve role,Finn role',
  )

  const initialPeopleFinds = feathers.service('people').counts.find
  await flush(async () => {
    await feathers.service('companies').create({ id: 3, name: 'Newco' })
  })
  t.is(feathers.service('people').counts.find, initialPeopleFinds + 1)
  t.is($('.companies')!.getAttribute('data-people'), 'Acme:Alice,Bob|Globex:Eve,Finn|Newco:')
  await flush(async () => {
    await feathers.service('companies').remove(3)
  })
  t.is(feathers.service('people').counts.find, initialPeopleFinds + 1)
  t.is($('.companies')!.getAttribute('data-people'), 'Acme:Alice,Bob|Globex:Eve,Finn')
  t.is(
    $('.companies')!.getAttribute('data-employment'),
    'Acme:Alice role,Bob role|Globex:Eve role,Finn role',
  )

  unmount()
})

it('useQuery: limited sorted relation refetches when an out-of-window item enters', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createProfileQueryApp()

  function ProfileView() {
    const { data, isFetching } = useQueryResult(
      figbird.q.people
        .get(1)
        .related('directReports', r =>
          r.where({ status: 'active' }).orderBy('startDate', 'desc').orderBy('id', 'asc').limit(2),
        ),
    )

    if (!data) return <div className='empty'>none</div>

    return (
      <div
        className='profile'
        data-fetching={String(isFetching)}
        data-reports={data.directReports.map(p => p.name).join(',')}
      />
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='loading'>Loading...</div>}>
        <ProfileView />
      </React.Suspense>
    </App>,
  )

  await flush()

  t.truthy($('.profile'))
  t.is($('.profile')!.getAttribute('data-reports'), 'Bob,Cara')

  await feathers.service('people').create({
    id: 5,
    name: 'Dana',
    status: 'active',
    managerId: 1,
    startDate: '2025-03-01',
  })
  await flush()

  t.is($('.profile')!.getAttribute('data-fetching'), 'false')
  t.is($('.profile')!.getAttribute('data-reports'), 'Dana,Bob')

  unmount()
})

// ============================================================================
// defineQuery + prepare
// ============================================================================

it('defineQuery + prepare: prepare and useQuery share the same cache entry', async t => {
  const { App, figbird, feathers } = createApp()
  const { render, unmount, flush, $ } = dom()

  const issueDetail = defineQuery('issueDetail', passthrough<{ id: number }>(), ({ id }) =>
    figbird.q.issues.get(id).related('comments'),
  )

  // Bind route params before handing the inert request to a router data adapter.
  const request = issueDetail({ id: 1 })
  const prepared = figbird.prepare(request)
  t.truthy(prepared.key)

  await prepared.promise

  // The find call already fired during preparation. Trace it.
  const beforeRender = feathers.service('issues').counts.find

  function IssueView() {
    const data = useQuery(request)
    return (
      <div className='issue'>
        <span className='title'>{data?.title}</span>
        <span className='comments'>{data?.comments.length}</span>
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <IssueView />
      </React.Suspense>
    </App>,
  )
  await flush()

  // Hook should mount synchronously without re-fetching the issue — the cache is warm.
  t.falsy($('.fallback'), 'warm cache must not suspend')
  t.is($('.title')!.innerHTML, 'First issue')
  t.is($('.comments')!.innerHTML, '2')

  // No additional `find` should have been triggered for the issue itself.
  t.is(feathers.service('issues').counts.find, beforeRender)

  prepared.release()
  unmount()
})

test('defineQuery + prepare: prepare key is stable for identical args', t => {
  const { figbird } = createApp()

  const issueDetail = defineQuery('issueDetail', passthrough<{ id: number }>(), ({ id }) =>
    figbird.q.issues.get(id),
  )

  const a = figbird.prepare(issueDetail({ id: 1 }))
  const b = figbird.prepare(issueDetail({ id: 1 }))
  const c = figbird.prepare(issueDetail({ id: 2 }))

  t.is(a.key, b.key, 'identical args must share a cache key')
  t.not(a.key, c.key, 'different args must produce different cache keys')

  a.release()
  b.release()
  c.release()
})

test('explain: classifies nodes with structured reasons', t => {
  const { figbird } = createApp()
  const issuesByTitle = defineQuery(({ title }: { title: string }) =>
    figbird.q.issues
      .where({ title: { $regex: title } })
      .orderBy('id', 'desc')
      .limit(30)
      .related('comments')
      .related('creator'),
  )

  const report = figbird.explain(issuesByTitle({ title: 'foo' }))

  const root = report.nodes.find(n => n.path === '(root)')!
  t.is(root.class, 'server-authoritative')
  t.is(root.realtime, 'refetch')
  t.true(root.reasons.some(r => r.code === 'server-only-operator' && r.detail === '$regex'))
  t.true(root.reasons.some(r => r.code === 'window-filter' && r.detail === '$limit'))

  // Unwindowed relations stay local-exact — realtime events merge locally.
  const comments = report.nodes.find(n => n.path === 'comments')!
  t.is(comments.service, 'comments')
  t.is(comments.class, 'local-exact')
  t.is(comments.realtime, 'merge')

  const sorted = figbird.explain(figbird.q.issues.related('comments', c => c.orderBy('id', 'desc')))
  t.is(sorted.nodes[1]!.class, 'local-exact')
  t.is(sorted.nodes[1]!.realtime, 'merge')
  const limited = figbird.explain(
    figbird.q.issues.related('comments', c => c.orderBy('id', 'desc').limit(2)),
  )
  t.is(limited.nodes[1]!.class, 'server-window')
  t.true(limited.nodes[1]!.reasons.some(reason => reason.detail?.includes('per-parent')))

  // A paginated root is a window even without explicit $limit in the builder query.
  const paginated = figbird.explain(figbird.q.issues.paginate({ pageSize: 10 }))
  t.is(paginated.nodes[0]!.class, 'server-window')

  // Filters through a many relation leave membership to the server; one-hop paths stay local.
  const relational = figbird.explain(figbird.q.issues.where({ 'comments.authorId': 1 })).nodes[0]!
  t.is(relational.class, 'server-authoritative')
  t.deepEqual(
    relational.reasons.filter(reason => reason.code === 'relational-filter'),
    [{ code: 'relational-filter', detail: 'comments.authorId' }],
  )
  const oneHop = figbird.explain(figbird.q.issues.where({ 'creator.name': 'Alice' })).nodes[0]!
  t.is(oneHop.class, 'local-exact')
})

test('inspect: stable read-only projection of live queries', async t => {
  const { figbird } = createApp()
  const fetches: Array<Extract<FigbirdEvent, { kind: 'fetch:end' }>> = []
  const unsubEvents = figbird.events.subscribe(event => {
    if (event.kind === 'fetch:end') fetches.push(event)
  })

  const ref = figbird.query(figbird.q.issues.related('comments'))
  const sharedRootRef = figbird.query(figbird.q.issues.related('creator'))
  const unsub = ref.subscribe(() => {})
  const unsubSecondSubscriber = ref.subscribe(() => {})
  const unsubSharedRoot = sharedRootRef.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))

  const rows = figbird.inspect()
  const issuesRow = rows.find(r => r.serviceName === 'issues')!
  t.is(issuesRow.method, 'find')
  t.is(issuesRow.classification, 'local-exact')
  t.is(issuesRow.status, 'success')
  t.is(issuesRow.itemCount, 3)
  t.true(typeof issuesRow.fetchedAt === 'number')
  t.true(issuesRow.subscriberCount > 0)

  const rootFetch = fetches.find(event =>
    event.graph?.some(graph => graph.operationId === ref.hash() && graph.path === '(root)'),
  )
  const commentsFetch = fetches.find(event =>
    event.graph?.some(graph => graph.operationId === ref.hash() && graph.path === 'comments'),
  )
  t.truthy(rootFetch)
  t.truthy(commentsFetch)
  t.is(rootFetch!.graph![0]!.runId, commentsFetch!.graph![0]!.runId)
  t.is(
    new Set(
      fetches.flatMap(event =>
        (event.graph ?? [])
          .filter(graph => graph.operationId === ref.hash())
          .map(graph => graph.runId),
      ),
    ).size,
    1,
    'a second subscriber joining an in-flight graph reuses the same run',
  )
  t.true(
    rootFetch!.graph!.some(
      graph => graph.operationId === sharedRootRef.hash() && graph.path === '(root)',
    ),
    'one backing root fetch records every relational operation it served',
  )

  unsubEvents()
  unsubSharedRoot()
  unsubSecondSubscriber()
  unsub()
})

test('.all(): materialized reads stay local only when their ordering is knowable', async t => {
  const { feathers } = createApp()
  const reconnectEvents = new EventEmitter()
  ;(feathers as ReturnType<typeof mockFeathers> & { io: EventEmitter }).io = reconnectEvents
  let hidden = false
  const figbird = new Figbird({
    schema,
    adapter: new FeathersAdapter(feathers),
    eventBatchInterval: 0,
    retry: false,
    reconnectJitter: 0,
    visibility: { isHidden: () => hidden, onChange: () => () => {} },
  })

  // Preload the complete set ($sort doesn't affect completeness, so it still materializes).
  const allRef = figbird.query(figbird.q.issues.orderBy('title').all())
  const unsubAll = allRef.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  const findsAfterAll = feathers.service('issues').counts.find
  t.true(findsAfterAll >= 1)

  // Without an explicit/default sort, the materialized cache cannot know the
  // server's implicit ordering and must fall through to the network.
  const unsortedRef = figbird.query(figbird.q.issues.where({ status: 'open' }))
  const unsubUnsorted = unsortedRef.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(feathers.service('issues').counts.find, findsAfterAll + 1)

  // A sorted subset has a knowable order and is answered from the cache.
  const findsAfterUnsorted = feathers.service('issues').counts.find
  const openRef = figbird.query(figbird.q.issues.where({ status: 'open' }).orderBy('id'))
  const unsubOpen = openRef.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(openRef.getSnapshot().status, 'success')
  t.is((openRef.getSnapshot().data as Issue[]).length, 2)
  t.is(feathers.service('issues').counts.find, findsAfterUnsorted, 'sorted subset stays local')

  // Windowed subset — sorted and sliced locally.
  const winRef = figbird.query(figbird.q.issues.orderBy('id', 'desc').limit(2))
  const unsubWin = winRef.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  t.deepEqual(
    (winRef.getSnapshot().data as Issue[]).map(issue => issue.id),
    [3, 2],
  )
  t.is(feathers.service('issues').counts.find, findsAfterUnsorted, 'window computed locally')

  const exhaustive = figbird.queryDesc(
    {
      serviceName: 'issues',
      method: 'find',
      params: { query: { status: 'open', $sort: { id: 1 }, $limit: 1 } },
    },
    { allPages: true },
  )
  let exhaustiveNotifications = 0
  const unsubExhaustive = exhaustive.subscribe(() => {
    exhaustiveNotifications++
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  t.deepEqual(
    exhaustive.getSnapshot()?.data?.map(issue => issue.id),
    [1, 3],
  )

  const beforeUnrelatedPatch = exhaustive.getSnapshot()
  exhaustiveNotifications = 0
  await figbird.m.issues.patch(2, { title: 'Closed issue updated' })
  await flushTasks()
  t.is(exhaustive.getSnapshot(), beforeUnrelatedPatch)
  t.is(exhaustiveNotifications, 0)

  // Realtime maintains the set; the windowed subset recomputes locally — still no fetch.
  await feathers.service('issues').create({ id: 9, title: 'Newest', status: 'open', creatorId: 1 })
  await waitFor(() => winRef.getSnapshot().data?.[0]?.id === 9, 'the realtime create')
  t.deepEqual(
    (winRef.getSnapshot().data as Issue[]).map(issue => issue.id),
    [9, 3],
  )
  t.is(
    feathers.service('issues').counts.find,
    findsAfterUnsorted,
    'realtime maintenance stays local',
  )

  await figbird.m.issues.patch(1, { title: 'ZZZ' })
  await flushTasks()
  t.is(allRef.getSnapshot().data?.at(-1)?.id, 1, 'patches restore exhaustive query order')

  feathers.service('issues').data[1] = { id: 1, title: 'AAA', status: 'open', creatorId: 1 }
  const detail = figbird.query(figbird.q.issues.get(1).server())
  const unsubDetail = detail.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(allRef.getSnapshot().data?.[0]?.title, 'AAA', 'a get updates existing live lists')

  const serverAll = figbird.query(figbird.q.issues.all().server())
  const unsubServerAll = serverAll.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  delete feathers.service('issues').data[9]
  serverAll.refetch()
  await new Promise(resolve => setTimeout(resolve, 10))
  t.deepEqual(
    winRef.getSnapshot().data?.map(issue => issue.id),
    [3, 2],
  )
  const findsAfterRemoval = feathers.service('issues').counts.find
  feathers.service('issues').data[10] = { id: 10, title: 'Ten', status: 'open', creatorId: 1 }
  serverAll.refetch()
  await new Promise(resolve => setTimeout(resolve, 10))
  t.deepEqual(
    winRef.getSnapshot().data?.map(issue => issue.id),
    [10, 3],
  )
  t.is(feathers.service('issues').counts.find, findsAfterRemoval + 1, 'window refill stays local')
  const local = figbird.query(figbird.q.issues.orderBy('id'))
  const unsubLocal = local.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  t.deepEqual(
    local.getSnapshot().data?.map(issue => issue.id),
    [1, 2, 3, 10],
  )
  const findsBeforeHiddenChanges = feathers.service('issues').counts.find
  hidden = true
  await figbird.m.issues.remove(10)
  t.deepEqual(
    winRef.getSnapshot().data?.map(issue => issue.id),
    [3, 2],
  )
  await figbird.m.issues.remove(3)
  t.deepEqual(
    winRef.getSnapshot().data?.map(issue => issue.id),
    [2, 1],
  )
  t.is(winRef.rootMetadata().total, 2)
  t.deepEqual(
    exhaustive.getSnapshot()?.data?.map(issue => issue.id),
    [1],
  )
  t.is(feathers.service('issues').counts.find, findsBeforeHiddenChanges)

  hidden = false
  reconnectEvents.emit('reconnect')
  await flushTasks()
  const settled = figbird.getState().get('issues')?.queries.get(exhaustive.details().queryId)
  t.is(settled?.pending, false, 'local reconciliation settles pending work')
  const beforeEnsureFresh = exhaustive.getSnapshot()
  exhaustiveNotifications = 0
  exhaustive.ensureFresh({ staleTime: Infinity })
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(exhaustive.getSnapshot(), beforeEnsureFresh)
  t.is(exhaustiveNotifications, 0)

  let selectedStatus = 'open'
  const reentrant = figbird.queryDesc(
    { serviceName: 'issues', method: 'find', params: { query: { $sort: { id: 1 } } } },
    { matcherKey: 'reentrant-local', matcher: () => issue => issue.status === selectedStatus },
  )
  let invalidateOnChange = false
  const unsubReentrant = reentrant.subscribe(() => {
    if (!invalidateOnChange) return
    invalidateOnChange = false
    unsubReentrant()
    figbird.refetch('issues')
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  selectedStatus = 'closed'
  invalidateOnChange = true
  figbird.queryStore.reconcile(reentrant.details().queryId)
  t.is(
    figbird.getState().get('issues')?.queries.get(reentrant.details().queryId)?.pending,
    true,
    'a subscriber can invalidate the query after local reconciliation settles',
  )
  await new Promise(resolve => setTimeout(resolve, 20))

  unsubExhaustive()
  unsubLocal()
  unsubServerAll()
  unsubDetail()

  unsubUnsorted()
  unsubOpen()
  unsubWin()
  unsubAll()
  figbird.dispose()
})

test('.all(): accepts filters — complete slice, no materialization; rejects windowing', async t => {
  const { figbird } = createApp()

  // Windowing contradicts "all".
  t.throws(() => figbird.q.issues.limit(2).all(), { message: /all\(\)/ })
  t.throws(() => figbird.q.issues.skip(1).all(), { message: /all\(\)/ })

  // Filters and ordering ride along on the all-kind AST.
  const ast = figbird.q.issues.where({ status: 'open' }).orderBy('id', 'desc').all().toAST()
  t.is(ast.kind, 'all')
  t.is(ast.cardinality, 'many')
  t.deepEqual(ast.query, { status: 'open', $sort: { id: -1 } })

  // Behavior: a small page size forces findAll to actually drain pages.
  const feathers = mockFeathers(
    {
      issues: {
        data: {
          1: { id: 1, title: 'A', status: 'open', creatorId: 1 },
          2: { id: 2, title: 'B', status: 'closed', creatorId: 1 },
          3: { id: 3, title: 'C', status: 'open', creatorId: 1 },
          4: { id: 4, title: 'D', status: 'open', creatorId: 1 },
        },
      },
    },
    { queryAwareFind: true },
  )
  const adapter = new FeathersAdapter(feathers, { defaultPageSizeWhenFetchingAll: 2 })
  const fb = new Figbird({
    schema,
    adapter,
    eventBatchInterval: 0,
    reconcileCooldown: 0,
  })

  // The filtered .all() fetches every page of the slice.
  const openRef = fb.query(fb.q.issues.where({ status: 'open' }).all())
  const unsubOpen = openRef.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  t.deepEqual(
    (openRef.getSnapshot().data as Issue[]).map(issue => issue.id).sort(),
    [1, 3, 4],
    'complete slice across pages',
  )
  const findsAfterAll = feathers.service('issues').counts.find
  t.true(findsAfterAll >= 2, 'drained more than one page')

  // The complete slice is maintained by local realtime merges, not refetches.
  await feathers.service('issues').create({ id: 9, title: 'E', status: 'open', creatorId: 1 })
  await waitFor(() => openRef.getSnapshot().data?.length === 4, 'the realtime create')
  t.deepEqual((openRef.getSnapshot().data as Issue[]).map(issue => issue.id).sort(), [1, 3, 4, 9])
  t.is(feathers.service('issues').counts.find, findsAfterAll, 'realtime maintenance stays local')

  // But it must not materialize the service: a different filter still fetches.
  const closedRef = fb.query(fb.q.issues.where({ status: 'closed' }))
  const unsubClosed = closedRef.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  t.true(
    feathers.service('issues').counts.find > findsAfterAll,
    'filtered .all() does not materialize the service',
  )
  t.deepEqual(
    (closedRef.getSnapshot().data as Issue[]).map(issue => issue.id),
    [2],
  )

  unsubOpen()
  unsubClosed()
})

it('snapshot: frozen queries ignore realtime; refetch still works; explain says manual', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird, feathers } = createApp()

  let refetchFn: (() => void) | null = null

  function FrozenIssues() {
    const { data, refetch } = useQueryResult(figbird.q.issues.related('comments').snapshot())
    useLayoutEffect(() => {
      refetchFn = refetch
    })
    return (
      <div
        className='frozen'
        data-count={data.length}
        data-comments={data.reduce((total, issue) => total + issue.comments.length, 0)}
      >
        {data.map(issue => (
          <span key={issue.id} className='row' data-comments={issue.comments.length} />
        ))}
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading…</div>}>
        <FrozenIssues />
      </React.Suspense>
    </App>,
  )
  await flush()
  t.is($('.frozen')!.getAttribute('data-count'), '3')
  t.is($('.frozen')!.getAttribute('data-comments'), '3')

  // Realtime events on both services — a frozen tree must not move.
  await feathers.service('issues').create({ id: 99, title: 'New', status: 'open', creatorId: 1 })
  await feathers.service('comments').create({ id: 99, issueId: 1, authorId: 1, body: 'hi' })
  await flush()
  t.is($('.frozen')!.getAttribute('data-count'), '3', 'snapshot must ignore realtime creates')

  // refetch() is the only way it moves.
  await flush(() => refetchFn!())
  t.is($('.frozen')!.getAttribute('data-count'), '4')
  t.is($('.frozen')!.getAttribute('data-comments'), '4')

  // The root set is now unchanged: only a relation query can discover this row.
  await feathers.service('comments').create({ id: 100, issueId: 1, authorId: 2, body: 'later' })
  await flush()
  t.is($('.frozen')!.getAttribute('data-comments'), '4')
  await flush(() => refetchFn!())
  t.is(
    $('.frozen')!.getAttribute('data-comments'),
    '5',
    'graph refetch refreshes relation leaves even when the root rows are unchanged',
  )

  // Identity: frozen and live reads of the same filters do not share a cache entry.
  t.not(figbird.query(figbird.q.issues.snapshot()).hash(), figbird.query(figbird.q.issues).hash())

  // explain() reports the frozen realtime mode.
  const report = figbird.explain(figbird.q.issues.related('comments').snapshot())
  t.true(report.nodes.every(n => n.realtime === 'manual'))
  t.true(report.nodes[0]!.reasons.some(r => r.code === 'snapshot'))

  unmount()
})

test('staleTime: the five-minute default skips SWR revalidation and explicit zero opts out', async t => {
  const clock = new TestClock()
  const { figbird, feathers } = createApp(clock)
  const builder = figbird.q.issues.related('creator')

  // Cold read — fetches.
  const unsub1 = figbird.query(builder).subscribe(() => {})
  await flushTasks()
  t.is(feathers.service('issues').counts.find, 1)
  unsub1()
  await flushTasks() // let deferred teardown run

  // Resubscribe within the tolerance — warm store data, no revalidation.
  const ref2 = figbird.query(builder)
  const unsub2 = ref2.subscribe(() => {})
  await flushTasks()
  t.is(feathers.service('issues').counts.find, 1, 'fresh data must not refetch')
  t.is(ref2.getSnapshot().status, 'success')
  unsub2()
  await flushTasks()

  await clock.advance(5 * 60_000)
  const stale = figbird.query(builder).subscribe(() => {})
  await flushTasks()
  t.is(feathers.service('issues').counts.find, 2, 'the default expires at five minutes')
  stale()
  await flushTasks()

  // A read site can still demand mount-time revalidation.
  const unsub3 = figbird.query(builder).subscribe(() => {}, { staleTime: 0 })
  await flushTasks()
  t.is(feathers.service('issues').counts.find, 3, 'explicit zero revalidates on resubscribe')
  unsub3()
})

test('staleTime: public entry points reject invalid durations', t => {
  const { adapter } = createApp()
  t.throws(() => new Figbird({ schema, adapter, staleTime: Number.NaN }), {
    instanceOf: RangeError,
    message: /Figbird\(\): staleTime must be a non-negative number or Infinity/,
  })
  t.notThrows(() => new Figbird({ schema, adapter, staleTime: Infinity }))

  const { App, figbird } = createApp()
  const builder = figbird.q.issues.related('creator')

  function InvalidReader() {
    useQuery(builder, { staleTime: Number.NaN })
    return null
  }

  t.throws(
    () =>
      renderToString(
        <App>
          <InvalidReader />
        </App>,
      ),
    {
      instanceOf: RangeError,
      message: /useQuery\(\): staleTime must be a non-negative number or Infinity/,
    },
  )

  t.throws(() => figbird.query(builder).subscribe(() => {}, { staleTime: -1 }), {
    instanceOf: RangeError,
    message: /query\(\): staleTime must be a non-negative number or Infinity/,
  })
  t.throws(() =>
    figbird
      .queryDesc({ serviceName: 'issues', method: 'find' })
      .subscribe(() => {}, { staleTime: Number.NaN }),
  )
  t.throws(() => figbird.prepare(builder, { staleTime: -1 }), {
    instanceOf: RangeError,
    message: /prepare\(\): staleTime must be a non-negative number or Infinity/,
  })
  t.throws(() => figbird.prefetch(builder, { staleTime: Infinity }), {
    instanceOf: RangeError,
    message: /prefetch\(\): staleTime must be between 0 and 2147483647/,
  })
  t.throws(() => figbird.prefetch(builder, { staleTime: Number.MAX_SAFE_INTEGER }))
})

test('prefetched result adoption covers one preparation and subscriber wave', async t => {
  for (const completePrefetch of [false, true]) {
    const { adapter, feathers } = createApp()
    const figbird = new Figbird({ schema, adapter, staleTime: 0 })
    const { q } = createHooks(schema)
    const issueDetail = defineQuery('preparedIssueStaleTime', ({ id }: { id: number }) =>
      q.issues.get(id).related('creator'),
    )
    const request = issueDetail({ id: 1 })

    figbird.prefetch(request)
    if (completePrefetch) {
      await figbird.query(request).suspensePromise()
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const prepared = figbird.prepare(request)
    await prepared.promise
    await new Promise(resolve => setTimeout(resolve, 10))
    const ref = figbird.query(request)
    const first = ref.subscribe(() => {}, { staleTime: 0 })
    const sibling = ref.subscribe(() => {}, { staleTime: 0 })
    first()
    sibling()
    const strictModeReplay = ref.subscribe(() => {}, { staleTime: 0 })
    await new Promise<void>(resolve => queueMicrotask(resolve))

    t.is(feathers.service('issues').counts.get, 1, 'the initial subscriber wave adopts the root')
    t.is(
      feathers.service('users').counts.find,
      1,
      'the initial subscriber wave adopts the relation',
    )

    strictModeReplay()
    let releaseLaterMount = () => {}
    await new Promise<void>(resolve => {
      releaseLaterMount = ref.subscribe(
        state => {
          if (state.status === 'success' && !state.isFetching) resolve()
        },
        { staleTime: 0 },
      )
    })

    t.is(feathers.service('issues').counts.get, 2, 'a later mount revalidates the root')
    t.is(feathers.service('users').counts.find, 2, 'a later mount revalidates the relation')
    prepared.release()
    releaseLaterMount()

    const laterPreparation = figbird.prepare(request)
    await laterPreparation.promise
    await new Promise(resolve => setTimeout(resolve, 10))
    t.is(feathers.service('issues').counts.get, 3, 'a later preparation revalidates the root')
    t.is(feathers.service('users').counts.find, 3, 'a later preparation revalidates the relation')
    laterPreparation.release()
  }
})

test('prepared result adoption orders overlapping and cancelled generations', async t => {
  const { figbird, feathers } = createApp()
  const { q } = createHooks(schema)
  const issueDetail = defineQuery('preparedIssueGeneration', ({ id }: { id: number }) =>
    q.issues.get(id).related('creator'),
  )
  const request = issueDetail({ id: 1 })

  const older = figbird.prepare(request)
  const cancelledBeforeClaim = figbird.prepare(request, { staleTime: Infinity })
  cancelledBeforeClaim.release()
  await older.promise

  const ref = figbird.query(request)
  const firstMount = ref.subscribe(() => {}, { staleTime: 0 })
  await new Promise<void>(resolve => queueMicrotask(resolve))
  t.is(feathers.service('issues').counts.get, 1, 'the surviving older generation is adopted')
  t.is(feathers.service('users').counts.find, 1)
  firstMount()

  const newer = figbird.prepare(request, { staleTime: Infinity })
  await newer.promise
  const secondMount = ref.subscribe(() => {}, { staleTime: 0 })
  await new Promise<void>(resolve => queueMicrotask(resolve))
  t.is(feathers.service('issues').counts.get, 1, 'a newer generation gets its own adoption wave')
  t.is(feathers.service('users').counts.find, 1)
  secondMount()
  newer.release()

  const cancelledAfterClaim = figbird.prepare(request, { staleTime: Infinity })
  cancelledAfterClaim.release()
  let releaseLaterMount = () => {}
  await new Promise<void>(resolve => {
    releaseLaterMount = ref.subscribe(
      state => {
        if (state.status === 'success' && !state.isFetching) resolve()
      },
      { staleTime: 0 },
    )
  })

  t.is(feathers.service('issues').counts.get, 2, 'the consumed older generation stays closed')
  t.is(feathers.service('users').counts.find, 2)
  older.release()
  releaseLaterMount()
})

test('staleTime: stricter subscriber revalidates an already-live relational query', async t => {
  const { figbird, feathers } = createApp()
  const issueDetail = defineQuery('issueDetailStaleTime', ({ id }: { id: number }) =>
    figbird.q.issues.get(id).related('creator'),
  )

  // A speculative read keeps the relational ref alive with a lenient freshness window.
  figbird.prefetch(issueDetail({ id: 1 }), { staleTime: 60_000 })
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(feathers.service('issues').counts.get, 1)
  t.is(feathers.service('users').counts.find, 1)

  // An explicitly strict subscriber has staleTime 0. Even though it joins the already-live
  // relational ref, its stricter tolerance must propagate to the root and relation refs.
  const ref = figbird.query(issueDetail({ id: 1 }))
  const unsub = ref.subscribe(() => {}, { staleTime: 0 })
  await new Promise(resolve => setTimeout(resolve, 10))

  t.is(feathers.service('issues').counts.get, 2, 'root get must revalidate')
  t.is(feathers.service('users').counts.find, 2, 'relation find must revalidate')
  unsub()
})

test('prefetch: idempotent within staleTime and warms the cache for a later read', async t => {
  const { figbird, feathers } = createApp()
  const issueDetail = defineQuery('issueDetailPrefetch', ({ id }: { id: number }) =>
    figbird.q.issues.get(id).related('creator'),
  )

  // Hover-spam: repeated calls within staleTime must not re-trigger fetches.
  figbird.prefetch(issueDetail({ id: 1 }))
  figbird.prefetch(issueDetail({ id: 1 }))
  figbird.prefetch(issueDetail({ id: 1 }))
  await new Promise(resolve => setTimeout(resolve, 10))

  // `.get(id)` fetches via the resource verb, so count `get` calls.
  t.is(feathers.service('issues').counts.get, 1, 'three prefetch calls, one fetch')

  // The data is warm — the interned ref reads success synchronously.
  const ref = figbird.query(issueDetail.build({ id: 1 }))
  t.is(ref.getSnapshot().status, 'success')
})

it('useQueryResult suspense:false returns the tagged union and never suspends', async t => {
  const { render, unmount, flush, $ } = dom()
  const { App, figbird } = createApp()

  function IssueView() {
    const issues = useQueryResult(figbird.q.issues.related('creator'), { suspense: false })
    if (issues.status === 'error') return <div className='error'>{issues.error.message}</div>
    if (issues.status !== 'success') return <div className='loading'>loading</div>
    return <div className='count'>{issues.data.length}</div>
  }

  // No Suspense boundary anywhere — the loading branch renders instead of throwing.
  render(
    <App>
      <IssueView />
    </App>,
  )
  t.truthy($('.loading'))

  await flush()
  t.is($('.count')!.innerHTML, '3')

  unmount()
})

test('defineQuery: typed-args form (no validator, no name) builds and prepares', t => {
  const { figbird } = createApp()

  // No Standard Schema, no name — args are typed from the build function's parameter,
  // and identity is the built AST's hash (the name is optional label metadata).
  const issueDetail = defineQuery(({ id }: { id: number }) => figbird.q.issues.get(id))
  t.is(issueDetail.name, '')

  const a = figbird.prepare(issueDetail({ id: 1 }))
  const b = figbird.prepare(issueDetail({ id: 1 }))
  t.is(a.key, b.key, 'same args must map to the same cache key')
  t.false('priority' in a, 'prepare handles carry no router vocabulary')

  a.release()
  b.release()
})

it('defineQuery: argumentless definitions are direct query inputs', async t => {
  const { App, figbird } = createApp()
  const { render, unmount, flush, $ } = dom()

  const allIssues = defineQuery(() => figbird.q.issues)

  const prepared = figbird.prepare(allIssues, { staleTime: 60_000 })
  await prepared.promise

  const builderPrepared = figbird.prepare(figbird.q.issues, { staleTime: 60_000 })
  t.is(builderPrepared.key, prepared.key)

  figbird.prefetch(allIssues, { staleTime: 60_000 })
  figbird.prefetch(figbird.q.issues, { staleTime: 60_000 })

  function NonSuspense() {
    const result = useQueryResult(allIssues, { suspense: false })
    return <div className='count'>{result.status === 'success' ? result.data.length : '…'}</div>
  }
  render(
    <App>
      <NonSuspense />
    </App>,
  )
  await flush()
  t.is($('.count')!.innerHTML, '3')

  prepared.release()
  builderPrepared.release()
  unmount()
})

// ============================================================================
// embed() — relation through an embedded list-of-ids field
// ============================================================================

interface Role {
  id: number
  name: string
  /** Server-materialised preview: top-N member ids alphabetically. */
  membersPreview: number[]
}

interface RoleService {
  item: Role
}

interface PersonRow {
  id: number
  name: string
}

interface PersonService {
  item: PersonRow
}

const embedSchema = createSchema({
  services: {
    roles: service<RoleService>(),
    people: service<PersonService>(),
  },
  relationships: {
    roles: ({ embed: embedRel }) => ({
      membersPreview: embedRel({
        sourceField: 'membersPreview',
        destService: 'people',
        destField: 'id',
      }),
    }),
  },
})

function createEmbedApp() {
  const services = {
    roles: {
      data: {
        1: { id: 1, name: 'Admin', membersPreview: [3, 1, 4] }, // Cara, Alice, Dan
        2: { id: 2, name: 'Editor', membersPreview: [2] }, // Bob
        3: { id: 3, name: 'Viewer', membersPreview: [] }, // empty preview
      },
    },
    people: {
      data: {
        1: { id: 1, name: 'Alice' },
        2: { id: 2, name: 'Bob' },
        3: { id: 3, name: 'Cara' },
        4: { id: 4, name: 'Dan' },
        5: { id: 5, name: 'Erin' },
      },
    },
  }
  return createTestApp(embedSchema, services, { queryAwareFind: true })
}

test('embed: helper returns cardinality "embedded"', t => {
  const s = createSchema({
    services: {
      roles: service<{ item: Record<string, unknown> }>(),
      people: service<{ item: Record<string, unknown> }>(),
    },
    relationships: {
      roles: ({ embed }) => ({
        membersPreview: embed({
          sourceField: 'membersPreview',
          destService: 'people',
          destField: 'id',
        }),
      }),
    },
  })
  const rel = s.relationships.roles.membersPreview
  t.is(rel.cardinality, 'embedded')
  t.is(rel.sourceField, 'membersPreview')
  t.is(rel.destField, 'id')
})

it("embed: useQuery resolves the parent's id-list field, preserving order", async t => {
  const { App, figbird } = createEmbedApp()
  const { render, unmount, flush, $all } = dom()

  function RoleList() {
    const data = useQuery(figbird.q.roles.where({}).related('membersPreview'))
    return (
      <ul className='roles'>
        {data.map(role => (
          <li key={role.id} className='role' data-id={role.id} data-name={role.name}>
            <span className='preview'>{role.membersPreview.map(p => p.name).join(',')}</span>
          </li>
        ))}
      </ul>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <RoleList />
      </React.Suspense>
    </App>,
  )
  await flush()

  const roles = $all('.role')
  t.is(roles.length, 3)
  // Order from the parent's membersPreview list is preserved verbatim.
  const previewByRole = new Map(
    roles.map(el => [el.getAttribute('data-name'), el.querySelector('.preview')!.innerHTML]),
  )
  t.is(previewByRole.get('Admin'), 'Cara,Alice,Dan')
  t.is(previewByRole.get('Editor'), 'Bob')
  t.is(previewByRole.get('Viewer'), '')

  unmount()
})

it('embed: realtime — patching a referenced person updates the inline preview', async t => {
  const { App, figbird, feathers } = createEmbedApp()
  const { render, unmount, flush, $ } = dom()

  function AdminRole() {
    const data = useQuery(figbird.q.roles.get(1).related('membersPreview'))
    return <div className='preview'>{data!.membersPreview.map(p => p.name).join(',')}</div>
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <AdminRole />
      </React.Suspense>
    </App>,
  )
  await flush()
  t.is($('.preview')!.innerHTML, 'Cara,Alice,Dan')

  await flush(async () => {
    await feathers.service('people').patch(1, { id: 1, name: 'Alicia' })
  })
  // Realtime patch on a person referenced from membersPreview should re-flow into the
  // assembled view because the dest sub's data ref changes.
  t.is($('.preview')!.innerHTML, 'Cara,Alicia,Dan')

  unmount()
})

it("embed: realtime — patching the parent's id-list reorders/changes the preview", async t => {
  const { App, figbird, feathers } = createEmbedApp()
  const { render, unmount, flush, $ } = dom()

  function AdminRole() {
    const data = useQuery(figbird.q.roles.get(1).related('membersPreview'))
    return <div className='preview'>{data!.membersPreview.map(p => p.name).join(',')}</div>
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <AdminRole />
      </React.Suspense>
    </App>,
  )
  await flush()
  t.is($('.preview')!.innerHTML, 'Cara,Alice,Dan')

  // The server has recomputed the preview: Erin (5) bumped Dan (4).
  await flush(async () => {
    await feathers.service('roles').patch(1, {
      id: 1,
      name: 'Admin',
      membersPreview: [3, 1, 5],
    })
  })
  t.is($('.preview')!.innerHTML, 'Cara,Alice,Erin')

  unmount()
})

// ============================================================================
// many(parentToJunction, junctionToDest) — true many-to-many via a junction table
// ============================================================================

interface Role2 {
  id: number
  name: string
}
interface Role2Service {
  item: Role2
}

interface RoleMember {
  id: number
  roleId: number
  userId: number
}
interface RoleMemberService {
  item: RoleMember
}

interface User2 {
  id: number
  name: string
}
interface User2Service {
  item: User2
}

const junctionSchema = createSchema({
  services: {
    roles2: service<Role2Service>(),
    roleMembers: service<RoleMemberService>(),
    users2: service<User2Service>(),
  },
  relationships: {
    roles2: ({ many: manyRel }) => ({
      // Two-hop many: roles2 → roleMembers → users2. The consumer of `.related('members')`
      // never sees roleMembers; figbird traverses the junction transparently.
      members: manyRel(
        {
          sourceField: 'id',
          destService: 'roleMembers',
          destField: 'roleId',
        },
        { sourceField: 'userId', destService: 'users2', destField: 'id' },
      ),
    }),
  },
})

function createJunctionApp() {
  const services = {
    roles2: {
      data: {
        1: { id: 1, name: 'Admin' },
        2: { id: 2, name: 'Editor' },
        3: { id: 3, name: 'Viewer' },
      },
    },
    roleMembers: {
      data: {
        1: { id: 1, roleId: 1, userId: 1 },
        2: { id: 2, roleId: 1, userId: 2 },
        3: { id: 3, roleId: 2, userId: 2 },
        4: { id: 4, roleId: 2, userId: 3 },
        // role 3 has no members
      },
    },
    users2: {
      data: {
        1: { id: 1, name: 'Alice' },
        2: { id: 2, name: 'Bob' },
        3: { id: 3, name: 'Cara' },
        4: { id: 4, name: 'Dan' },
      },
    },
  }
  return createTestApp(junctionSchema, services, { queryAwareFind: true })
}

test('many variadic: helper records via hop and stores the dest hop at the top level', t => {
  const s = createSchema({
    services: {
      roles2: service<{ item: Record<string, unknown> }>(),
      roleMembers: service<{ item: Record<string, unknown> }>(),
      users2: service<{ item: Record<string, unknown> }>(),
    },
    relationships: {
      roles2: ({ many }) => ({
        members: many(
          { sourceField: 'id', destService: 'roleMembers', destField: 'roleId' },
          { sourceField: 'userId', destService: 'users2', destField: 'id' },
        ),
      }),
    },
  })
  const rel = s.relationships.roles2.members
  t.is(rel.cardinality, 'many')
  t.is(rel.destService, 'users2')
  t.is(rel.sourceField, 'userId') // junction → dest field name
  t.is(rel.destField, 'id')
  t.truthy(rel.via)
  t.is(rel.via!.destService, 'roleMembers')
  t.is(rel.via!.sourceField, 'id')
  t.is(rel.via!.destField, 'roleId')
})

it('junction: useQuery returns dest items via the junction transparently', async t => {
  const { App, figbird } = createJunctionApp()
  const { render, unmount, flush, $all } = dom()

  function RoleList() {
    const data = useQuery(figbird.q.roles2.where({}).related('members'))
    return (
      <ul className='roles'>
        {data.map(role => (
          <li key={role.id} className='role' data-name={role.name}>
            <span className='members'>
              {role.members
                .map(u => u.name)
                .sort()
                .join(',')}
            </span>
          </li>
        ))}
      </ul>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <RoleList />
      </React.Suspense>
    </App>,
  )
  await flush()

  const byRole = new Map(
    $all('.role').map(el => [
      el.getAttribute('data-name'),
      el.querySelector('.members')!.innerHTML,
    ]),
  )
  t.is(byRole.get('Admin'), 'Alice,Bob')
  t.is(byRole.get('Editor'), 'Bob,Cara')
  t.is(byRole.get('Viewer'), '')

  const active = figbird.inspect()
  t.true(active.some(row => row.serviceName === 'roleMembers' && row.subscriberCount > 0))
  t.true(active.some(row => row.serviceName === 'users2' && row.subscriberCount > 0))
  unmount()
  await flush()
  t.true(
    figbird.inspect().every(row => row.subscriberCount === 0),
    'both junction hops release their subscribers',
  )
})

it('junction: realtime — adding a roleMember row appears under the right role', async t => {
  const { App, figbird, feathers } = createJunctionApp()
  const { render, unmount, flush, act, $ } = dom()

  function AdminRole() {
    // Materialize the reference service, matching lookup-table-heavy applications.
    useQuery(figbird.q.users2.all())
    const data = useQuery(figbird.q.roles2.get(1).related('members'))
    return (
      <div className='members'>
        {data!.members
          .map(u => u.name)
          .sort()
          .join(',')}
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <AdminRole />
      </React.Suspense>
    </App>,
  )
  await flush()
  t.is($('.members')!.innerHTML, 'Alice,Bob')

  let resolveCreate!: (item: RoleMember) => void
  feathers.service('roleMembers').create = (() =>
    new Promise(resolve => {
      resolveCreate = resolve
    })) as never
  const queue = figbird.createMutationQueue({ schedule: () => ({ wait: 10_000 }) })
  let pending!: Promise<RoleMember>
  act(() => {
    pending = queue.m.roleMembers.create({ id: 5, roleId: 1, userId: 3 })
  })

  await flush()
  t.is(
    $('.members')!.innerHTML,
    'Alice,Bob,Cara',
    'an optimistic junction edge resolves immediately from a materialized destination',
  )

  await act(async () => {
    queue.flush()
    resolveCreate({ id: 5, roleId: 1, userId: 3 })
    await pending
  })

  unmount()
})

it('junction: realtime — patching a destination user updates the assembled view', async t => {
  const { App, figbird, feathers } = createJunctionApp()
  const { render, unmount, flush, $ } = dom()

  function AdminRole() {
    const data = useQuery(figbird.q.roles2.get(1).related('members'))
    return (
      <div className='members'>
        {data!.members
          .map(u => u.name)
          .sort()
          .join(',')}
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <AdminRole />
      </React.Suspense>
    </App>,
  )
  await flush()
  t.is($('.members')!.innerHTML, 'Alice,Bob')

  await flush(async () => {
    await feathers.service('users2').patch(1, { id: 1, name: 'Alicia' })
  })
  t.is($('.members')!.innerHTML, 'Alicia,Bob')

  unmount()
})

it('junction and embed: windows apply per parent and orderBy orders junction destinations', async t => {
  const junctionApp = createJunctionApp()
  const users = junctionApp.feathers.service('users2')
  const findUsers = users.find.bind(users)
  const userQueries: Array<Record<string, unknown> | undefined> = []
  users.find = (params => {
    userQueries.push(params?.query)
    return findUsers(params)
  }) as typeof findUsers
  const embedApp = createEmbedApp()
  const { render, unmount, flush, $ } = dom()

  function Members() {
    const roles = useQuery(
      junctionApp.figbird.q.roles2.related('members', u => u.orderBy('name', 'desc')),
    )
    return (
      <div
        className='members'
        data-names={roles.map(role => role.members.map(u => u.name).join(',')).join('|')}
      />
    )
  }

  // Each role's first member by name, desc — windowed per parent, not across parents.
  function TopMembers() {
    const roles = useQuery(
      junctionApp.figbird.q.roles2.related('members', u => u.orderBy('name', 'desc').limit(1)),
    )
    return (
      <div
        className='top-members'
        data-names={roles.map(role => role.members.map(u => u.name).join(',')).join('|')}
      />
    )
  }

  function Previews() {
    const roles = useQuery(embedApp.figbird.q.roles.related('membersPreview', p => p.limit(2)))
    return (
      <div
        className='previews'
        data-names={roles.map(role => role.membersPreview.map(p => p.name).join(',')).join('|')}
      />
    )
  }

  render(
    <>
      <junctionApp.App>
        <React.Suspense fallback={<div>Loading...</div>}>
          <Members />
          <TopMembers />
        </React.Suspense>
      </junctionApp.App>
      <embedApp.App>
        <React.Suspense fallback={<div>Loading...</div>}>
          <Previews />
        </React.Suspense>
      </embedApp.App>
    </>,
  )
  await flush()

  t.is($('.members')!.getAttribute('data-names'), 'Bob,Alice|Cara,Bob|')
  t.is($('.top-members')!.getAttribute('data-names'), 'Bob|Cara|')
  t.false(
    userQueries.some(query => query?.$limit === 1),
    'the window is applied per parent, not sent as a shared $limit',
  )
  t.is($('.previews')!.getAttribute('data-names'), 'Cara,Alice|Bob|')
  unmount()
})

test('junction: a destination window compiles to a per-parent slice; a junction-hop window is rejected', t => {
  const { figbird } = createJunctionApp()
  const ast = figbird.q.roles2.related('members').toAST()
  const windowed = {
    ...ast,
    related: { members: { ...ast.related.members!, query: { $skip: 1, $limit: 1 } } },
  }
  const [plan] = compileRelations(windowed, junctionSchema, 'merge')
  t.like(plan, { kind: 'junction', listWindow: { start: 1, end: 2, fetchEnd: undefined } })

  const viaWindowed = createSchema({
    services: {
      roles2: service<Role2Service>(),
      roleMembers: service<RoleMemberService>(),
      users2: service<User2Service>(),
    },
    relationships: {
      roles2: ({ many }) => ({
        members: many(
          {
            sourceField: 'id',
            destService: 'roleMembers',
            destField: 'roleId',
            query: { $skip: 1 },
          },
          { sourceField: 'userId', destService: 'users2', destField: 'id' },
        ),
      }),
    },
  })
  t.throws(() => compileRelations(ast, viaWindowed, 'merge'), {
    message: /windows its junction service "roleMembers"/,
  })
})

it('junction and embed: orderBy holds when new destination ids arrive in a later chunk', async t => {
  const junctionApp = createJunctionApp()
  const embedApp = createEmbedApp()
  const { render, unmount, flush, $ } = dom()

  function Members() {
    const roles = useQuery(
      junctionApp.figbird.q.roles2.related('members', u => u.orderBy('name', 'desc')),
    )
    return (
      <div
        className='members'
        data-names={roles.map(role => role.members.map(u => u.name).join(',')).join('|')}
      />
    )
  }

  function Previews() {
    const roles = useQuery(
      embedApp.figbird.q.roles.related('membersPreview', p => p.orderBy('name', 'desc')),
    )
    return (
      <div
        className='previews'
        data-names={roles.map(role => role.membersPreview.map(p => p.name).join(',')).join('|')}
      />
    )
  }

  render(
    <>
      <junctionApp.App>
        <React.Suspense fallback={<div>Loading...</div>}>
          <Members />
        </React.Suspense>
      </junctionApp.App>
      <embedApp.App>
        <React.Suspense fallback={<div>Loading...</div>}>
          <Previews />
        </React.Suspense>
      </embedApp.App>
    </>,
  )
  await flush()
  t.is($('.members')!.getAttribute('data-names'), 'Bob,Alice|Cara,Bob|')
  t.is($('.previews')!.getAttribute('data-names'), 'Dan,Cara,Alice|Bob|')

  // Dan and Erin are new destination ids, so each is fetched in a chunk of its own.
  await flush(async () => {
    await junctionApp.feathers.service('roleMembers').create({ id: 5, roleId: 2, userId: 4 })
    await embedApp.feathers.service('roles').patch(2, { membersPreview: [2, 5] })
  })
  t.is($('.members')!.getAttribute('data-names'), 'Bob,Alice|Dan,Cara,Bob|')
  t.is($('.previews')!.getAttribute('data-names'), 'Dan,Cara,Alice|Erin,Bob|')
  unmount()
})

it('embed: an unsorted window slices each id list in one batched fetch', async t => {
  const { App, figbird, feathers } = createEmbedApp()
  const { render, unmount, flush, $ } = dom()
  const people = feathers.service('people')
  const find = people.find.bind(people)
  const requested: unknown[] = []
  people.find = (params => {
    requested.push(params?.query?.id)
    return find(params)
  }) as typeof find

  function Previews() {
    const first = useQuery(figbird.q.roles.related('membersPreview', p => p.limit(1)))
    const filtered = useQuery(
      figbird.q.roles.related('membersPreview', p => p.where({ name: 'Dan' }).limit(1)),
    )
    const names = (roles: typeof first) =>
      roles.map(role => role.membersPreview.map(p => p.name).join(',')).join('|')
    return <div className='previews' data-first={names(first)} data-filtered={names(filtered)} />
  }

  render(
    <App>
      <React.Suspense fallback={<div>Loading...</div>}>
        <Previews />
      </React.Suspense>
    </App>,
  )
  await flush()

  // Role 1 lists [3, 1, 4] and role 2 lists [2]; the window is the head of each list,
  // after the filter when there is one.
  t.is($('.previews')!.getAttribute('data-first'), 'Cara|Bob|')
  t.is($('.previews')!.getAttribute('data-filtered'), 'Dan||')
  t.deepEqual(requested, [{ $in: [2, 3] }, { $in: [1, 2, 3, 4] }])
  unmount()
})

it('junction: empty parent set (no find match) resolves with no junction fetch needed', async t => {
  const { App, figbird, feathers } = createJunctionApp()
  const { render, unmount, flush, $ } = dom()

  function NoSuchRole() {
    const data = useQuery(figbird.q.roles2.where({ id: 999 }).limit(1).related('members'))
    return <div className='result'>{data.length === 0 ? 'no-match' : 'matched'}</div>
  }

  const beforeJunctionFinds = feathers.service('roleMembers').counts.find

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <NoSuchRole />
      </React.Suspense>
    </App>,
  )
  await flush()
  t.is($('.result')!.innerHTML, 'no-match')
  // No parents → no junction IN(...) query was issued.
  t.is(feathers.service('roleMembers').counts.find, beforeJunctionFinds)

  unmount()
})

// ============================================================================
// Chained `one` (two-hop): parent → intermediate → destination as one edge
// ============================================================================

const chainedOneSchema = createSchema({
  services: {
    chainPeople: service<{
      item: { id: number; name: string; currentEmploymentId: number | null }
    }>(),
    chainEmployments: service<{
      item: { id: number; personId: number; jobRoleId: number; isCurrent: boolean }
    }>(),
    chainJobRoles: service<{ item: { id: number; title: string; departmentId: number } }>(),
    chainDepartments: service<{ item: { id: number; name: string } }>(),
  },
  relationships: {
    chainPeople: ({ one }) => ({
      // FK on the parent: person points at its employment, employment at its role.
      jobRole: one(
        { sourceField: 'currentEmploymentId', destService: 'chainEmployments' },
        { sourceField: 'jobRoleId', destService: 'chainJobRoles' },
      ),
      // FK on the intermediate + a selective hop filter picking "the one".
      currentRole: one(
        {
          sourceField: 'id',
          destService: 'chainEmployments',
          destField: 'personId',
          query: { isCurrent: true },
        },
        { sourceField: 'jobRoleId', destService: 'chainJobRoles' },
      ),
    }),
    chainJobRoles: ({ one }) => ({
      department: one({ sourceField: 'departmentId', destService: 'chainDepartments' }),
    }),
  },
})

function createChainedOneApp() {
  const services = {
    chainPeople: {
      data: {
        1: { id: 1, name: 'Ada', currentEmploymentId: 10 },
        2: { id: 2, name: 'Bo', currentEmploymentId: 11 },
        3: { id: 3, name: 'Cy', currentEmploymentId: null },
      },
    },
    chainEmployments: {
      data: {
        10: { id: 10, personId: 1, jobRoleId: 100, isCurrent: true },
        11: { id: 11, personId: 2, jobRoleId: 101, isCurrent: true },
        // historical employment for Ada — must not resolve via the hop filter
        12: { id: 12, personId: 1, jobRoleId: 102, isCurrent: false },
      },
    },
    chainJobRoles: {
      data: {
        100: { id: 100, title: 'Engineer', departmentId: 1000 },
        101: { id: 101, title: 'Designer', departmentId: 1000 },
        102: { id: 102, title: 'Intern', departmentId: 1000 },
      },
    },
    chainDepartments: {
      data: {
        1000: { id: 1000, name: 'Product' },
      },
    },
  }
  return createTestApp(chainedOneSchema, services, { queryAwareFind: true })
}

test('chained one: helper stores the via hop with cardinality one', t => {
  const rel = chainedOneSchema.relationships.chainPeople.jobRole
  t.is(rel.cardinality, 'one')
  t.is(rel.sourceField, 'jobRoleId')
  t.is(rel.destService, 'chainJobRoles')
  t.truthy(rel.via)
  t.is(rel.via!.destService, 'chainEmployments')
  t.is(rel.via!.sourceField, 'currentEmploymentId')
  t.is(rel.via!.destField, 'id')
})

it('chained one: resolves through the intermediate, null when the chain breaks', async t => {
  const { App, figbird } = createChainedOneApp()
  const { render, unmount, flush, $ } = dom()

  function People() {
    const data = useQuery(figbird.q.chainPeople.related('jobRole', r => r.related('department')))
    return (
      <div className='chain'>
        {data
          .map(
            p =>
              `${p.name}:${p.jobRole ? `${p.jobRole.title}@${p.jobRole.department?.name}` : 'none'}`,
          )
          .join(',')}
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <People />
      </React.Suspense>
    </App>,
  )
  await flush()
  t.is($('.chain')!.innerHTML, 'Ada:Engineer@Product,Bo:Designer@Product,Cy:none')

  unmount()
})

it('chained one: a hop filter selects the current intermediate (FK on the child)', async t => {
  const { App, figbird } = createChainedOneApp()
  const { render, unmount, flush, $ } = dom()

  function People() {
    const data = useQuery(figbird.q.chainPeople.related('currentRole'))
    return (
      <div className='current'>
        {data.map(p => `${p.name}:${p.currentRole?.title ?? 'none'}`).join(',')}
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <People />
      </React.Suspense>
    </App>,
  )
  await flush()
  // Ada's historical (isCurrent: false) employment is excluded by the hop filter.
  t.is($('.current')!.innerHTML, 'Ada:Engineer,Bo:Designer,Cy:none')

  unmount()
})

it('chained one: realtime on intermediate and destination re-resolves the edge', async t => {
  const { App, figbird, feathers } = createChainedOneApp()
  const { render, unmount, flush, $ } = dom()

  function People() {
    const data = useQuery(figbird.q.chainPeople.related('jobRole'))
    return (
      <div className='live'>
        {data.map(p => `${p.name}:${p.jobRole?.title ?? 'none'}`).join(',')}
      </div>
    )
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <People />
      </React.Suspense>
    </App>,
  )
  await flush()
  t.is($('.live')!.innerHTML, 'Ada:Engineer,Bo:Designer,Cy:none')

  // Patching the destination merges locally — no refetch of the roles fan-in.
  const roleFinds = feathers.service('chainJobRoles').counts.find
  await flush(() => {
    feathers.service('chainJobRoles').emit('patched', {
      id: 100,
      title: 'Staff Engineer',
      departmentId: 1000,
    })
  })
  t.is($('.live')!.innerHTML, 'Ada:Staff Engineer,Bo:Designer,Cy:none')
  t.is(feathers.service('chainJobRoles').counts.find, roleFinds)

  // Re-pointing the intermediate's FK re-resolves the chain end-to-end.
  await flush(() => {
    feathers.service('chainEmployments').emit('patched', {
      id: 10,
      personId: 1,
      jobRoleId: 102,
      isCurrent: true,
    })
  })
  t.is($('.live')!.innerHTML, 'Ada:Intern,Bo:Designer,Cy:none')

  unmount()
})

// ============================================================================
// Nullable request skip
// ============================================================================

it('useQuery: null request skips without invoking the factory or fetching', async t => {
  const { App, figbird, feathers } = createApp()
  const { render, unmount, flush, $ } = dom()

  let buildCalls = 0
  const issueDetail = defineQuery(({ id }: { id: number }) => {
    buildCalls += 1
    return figbird.q.issues.get(id)
  })

  function Issue({ id }: { id: number | null }) {
    const data = useQuery(id ? issueDetail({ id }) : null)
    return <div className='detail'>{data?.title ?? 'none'}</div>
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <Issue id={null} />
      </React.Suspense>
    </App>,
  )
  await flush()

  t.is($('.detail')?.innerHTML, 'none')
  t.is(buildCalls, 0, 'factory is never invoked for a null request')
  t.is(feathers.service('issues').counts.get, 0, 'nothing fetched')

  unmount()
})

it('useQuery: request flipping from null to real starts the query', async t => {
  const { App, figbird } = createApp()
  const { render, unmount, flush, $, act } = dom()

  const issueDetail = defineQuery(({ id }: { id: number }) => figbird.q.issues.get(id))

  let setId: (id: number | null) => void
  function Issue() {
    const [id, _setId] = React.useState<number | null>(null)
    useLayoutEffect(() => {
      setId = _setId
    }, [_setId])
    const data = useQuery(id ? issueDetail({ id }) : null)
    return <div className='detail'>{data?.title ?? 'none'}</div>
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <Issue />
      </React.Suspense>
    </App>,
  )
  await flush()
  t.is($('.detail')?.innerHTML, 'none')

  await flush(() => {
    act(() => setId(1))
  })
  t.is($('.detail')?.innerHTML, 'First issue')

  unmount()
})

// ============================================================================
// figbird.refetch() — manual escape hatch for eventless changes
// ============================================================================

it('figbird.refetch(service): refetches active queries after out-of-band changes', async t => {
  const { App, figbird, feathers } = createApp()
  const { render, unmount, flush, $ } = dom()

  function OpenIssues() {
    const data = useQuery(figbird.q.issues.where({ status: 'open' }))
    return <div className='open-count'>{data.length}</div>
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <OpenIssues />
      </React.Suspense>
    </App>,
  )
  await flush()
  t.is($('.open-count')?.innerHTML, '3')

  // Out-of-band change: a custom method or another system wrote directly — no
  // realtime event was emitted.
  const issues = feathers.service('issues')
  issues.data[4] = { id: 4, title: 'Silent issue', status: 'open', creatorId: 1 }

  const creatorFinds = feathers.service('users').counts.find

  await flush(() => {
    figbird.refetch('issues')
  })
  t.is($('.open-count')?.innerHTML, '4', 'the nudged service refetched')
  t.is(feathers.service('users').counts.find, creatorFinds, 'other services untouched')

  unmount()
})

// ============================================================================
// Cold error → error boundary retry recovers
// ============================================================================

it('suspense: remounting after a cold error refetches and recovers', async t => {
  const caughtErrors: unknown[] = []
  const { render, unmount, flush, $, act } = dom({
    onCaughtError: error => caughtErrors.push(error),
  })
  const { App, figbird, feathers } = createApp()

  // Cold failure: the root find rejects.
  const issues = feathers.service('issues')
  const workingFind = issues.find.bind(issues)
  issues.find = () => Promise.reject(new Error('cold failure'))

  function OpenIssues() {
    const data = useQuery(figbird.q.issues.where({ status: 'open' }))
    return <div className='issues'>{data.length}</div>
  }

  let reset: () => void
  function Retryable() {
    const [attempt, setAttempt] = React.useState(0)
    useLayoutEffect(() => {
      reset = () => setAttempt(a => a + 1)
    })
    return (
      <ErrorBoundary key={attempt} fallback={err => <div className='boundary'>{err.message}</div>}>
        <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
          <OpenIssues />
        </React.Suspense>
      </ErrorBoundary>
    )
  }

  render(
    <App>
      <Retryable />
    </App>,
  )
  await flush()
  // onCaughtError is a React 19 root option; the boundary assertions cover React 18.
  if (REACT_19) t.deepEqual(caughtErrors, [new Error('cold failure')])
  t.is($('.boundary')?.innerHTML, 'cold failure')

  // The server recovers; the user hits "retry" (boundary remounts its subtree).
  issues.find = workingFind
  await flush(() => {
    act(() => reset())
  })
  await flush()
  t.is($('.issues')?.innerHTML, '3', 'retry refetched and rendered data')

  unmount()
})

it('useQuery: a null argumentless request skips the query', async t => {
  const { App, figbird, feathers } = createApp()
  const { render, unmount, flush, $ } = dom()

  const allIssues = defineQuery(() => figbird.q.issues)

  function Issues({ enabled }: { enabled: boolean }) {
    const data = useQuery(enabled ? allIssues() : null)
    return <div className='all'>{data ? data.length : 'skipped'}</div>
  }

  render(
    <App>
      <React.Suspense fallback={<div className='fallback'>Loading...</div>}>
        <Issues enabled={false} />
      </React.Suspense>
    </App>,
  )
  await flush()

  t.is($('.all')?.innerHTML, 'skipped')
  t.is(feathers.service('issues').counts.find, 0, 'nothing fetched')

  unmount()
})

test('.all(): get(id) answers locally from the materialized service', async t => {
  const { figbird, feathers } = createApp()

  const unsubAll = figbird.query(figbird.q.issues.all()).subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  const getsAfterAll = feathers.service('issues').counts.get

  // Present entity — served from the entity cache, no roundtrip.
  const ref = figbird.query(figbird.q.issues.get(1))
  const unsub = ref.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(ref.getSnapshot().status, 'success')
  t.is((ref.getSnapshot().data as Issue).title, 'First issue')
  t.is(feathers.service('issues').counts.get, getsAfterAll, 'local get must not fetch')

  // Realtime keeps the locally-served get fresh — still no roundtrip.
  await feathers.service('issues').patch(1, { title: 'Renamed' })
  await waitFor(() => (ref.getSnapshot().data as Issue).title === 'Renamed', 'the realtime patch')
  t.is((ref.getSnapshot().data as Issue).title, 'Renamed')
  t.is(feathers.service('issues').counts.get, getsAfterAll)

  // A miss falls through to the server (conservative on event-arrival races).
  const missRef = figbird.query(figbird.q.issues.get(999))
  const unsubMiss = missRef.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(missRef.getSnapshot().status, 'error')
  t.is(feathers.service('issues').counts.get, getsAfterAll + 1, 'miss goes to the server')

  // Locally-decidable conditions evaluate against the cached entity — a matching
  // predicate serves locally, same matcher as finds.
  const matchRef = figbird.query(figbird.q.issues.get(3).where({ status: 'open' }))
  const unsubMatch = matchRef.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(matchRef.getSnapshot().status, 'success')
  t.is(feathers.service('issues').counts.get, getsAfterAll + 1, 'matching condition stays local')

  // A failing predicate falls through — the server owns the error shape.
  const condRef = figbird.query(figbird.q.issues.get(2).where({ status: 'open' }))
  const unsubCond = condRef.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(feathers.service('issues').counts.get, getsAfterAll + 2, 'failing condition fetches')

  // Non-local operators always go out.
  const regexRef = figbird.query(figbird.q.issues.get(1).where({ title: { $regex: 'First' } }))
  const unsubRegex = regexRef.subscribe(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  t.is(feathers.service('issues').counts.get, getsAfterAll + 3, 'server-only operator fetches')

  unsub()
  unsubMiss()
  unsubMatch()
  unsubCond()
  unsubRegex()
  unsubAll()
})

test('relational filters: undefined dotted values are ignored in classification and dependencies', t => {
  const { figbird } = createApp()
  const report = figbird.explain(
    figbird.q.issues.related('comments', c => c.where({ 'author.name': undefined } as never)),
  )
  const commentsNode = report.nodes.find(node => node.path === 'comments')
  t.truthy(commentsNode)
  t.is(commentsNode?.class, 'local-exact')
})

test('relational filters: junction via.query dotted filters are server-authoritative and track dependencies', async t => {
  const filteredJunctionSchema = createSchema({
    services: {
      roles: service<{ item: { id: number; name: string } }>(),
      users: service<{ item: { id: number; name: string; active: boolean } }>(),
      roleMembers: service<{
        item: { id: number; roleId: number; userId: number; teamId: number }
      }>(),
      teams: service<{ item: { id: number; status: string } }>(),
    },
    relationships: {
      roles: ({ many: manyRel }) => ({
        members: manyRel(
          {
            sourceField: 'id',
            destService: 'roleMembers',
            destField: 'roleId',
            query: { 'team.status': 'active' },
          },
          { sourceField: 'userId', destService: 'users', destField: 'id' },
        ),
      }),
      roleMembers: ({ one: oneRel }) => ({
        team: oneRel({
          sourceField: 'teamId',
          destService: 'teams',
          destField: 'id',
        }),
      }),
    },
  })

  const { figbird, feathers } = createTestApp(
    filteredJunctionSchema,
    {
      roles: { data: { 1: { id: 1, name: 'Admin' } } },
      users: { data: { 10: { id: 10, name: 'Alice', active: true } } },
      roleMembers: { data: { 100: { id: 100, roleId: 1, userId: 10, teamId: 1 } } },
      teams: { data: { 1: { id: 1, status: 'active' } } },
    },
    { queryAwareFind: true },
  )

  const builder = figbird.q.roles.related('members')
  const report = figbird.explain(builder)
  const junctionNode = report.nodes.find(node => node.service === 'roleMembers')
  t.truthy(junctionNode)
  t.is(junctionNode?.class, 'server-authoritative')

  const ref = figbird.query(builder)
  const unsub = ref.subscribe(() => {})
  await flushTasks()
  const junctionFinds = feathers.service('roleMembers').counts.find
  const roleFinds = feathers.service('roles').counts.find

  await feathers.service('teams').patch(1, { status: 'archived' })
  await flushTasks()

  t.is(
    feathers.service('roleMembers').counts.find,
    junctionFinds + 1,
    'junction leaf reconciles when its filter dependency changes',
  )
  t.is(feathers.service('roles').counts.find, roleFinds, 'parent root stays warm')
  unsub()
})

test('matcher: matches Date instances on items and preserves RegExp operands', t => {
  const now = new Date('2025-05-01T12:00:00.000Z')
  const matchDate = matcher<{ createdAt: Date | string }>({ createdAt: now as never })
  t.true(matchDate({ createdAt: new Date('2025-05-01T12:00:00.000Z') }))
  t.true(matchDate({ createdAt: '2025-05-01T12:00:00.000Z' }))
  t.false(matchDate({ createdAt: new Date('2025-05-02T12:00:00.000Z') }))

  const matchRegex = matcher<{ title: string }>({ title: /^ship/i as never })
  t.true(matchRegex({ title: 'Ship it' }))
  t.false(matchRegex({ title: 'Draft' }))

  const matchRegexOp = matcher<{ title: string }>(
    { title: { $regex: /^ship/i } as never },
    { operators: ['$regex'] },
  )
  t.true(matchRegexOp({ title: 'Ship it' }))
  t.false(matchRegexOp({ title: 'Draft' }))

  // Nested cyclic objects must not stack-overflow, and shared DAG subtrees must
  // normalize Dates in every branch.
  const child: Record<string, unknown> = { label: 'nested' }
  child.self = child
  const matchNestedCycle = matcher<{ tag: string }>({ tag: 'ok' })
  t.true(matchNestedCycle({ tag: 'ok', wrapper: child } as never))

  const shared = [new Date('2025-05-01T12:00:00.000Z')]
  const matchBothBranches = matcher<{ a: Date[]; b: Date[] }>({
    a: now as never,
    b: now as never,
  })
  t.true(matchBothBranches({ a: shared, b: shared }))
})

test('QueryBuilder: mergeWhere wraps conflicting plain objects in $and and allows a service named "call"', t => {
  const callSchema = createSchema({
    services: {
      call: service<{ item: { id: number; meta: { a?: number; b?: number } } }>(),
    },
  })
  const { figbird } = createTestApp(callSchema, { call: { data: {} } })
  t.teardown(() => figbird.dispose())

  const built = figbird.q.call
    .where({ meta: { a: 1 } })
    .where({ meta: { b: 2 } })
    .toAST()
  t.is(built.service, 'call')
  t.deepEqual(built.query, {
    $and: [{ meta: { a: 1 } }, { meta: { b: 2 } }],
  })
})

test('FeathersAdapter & MockService: preserve $limit: 0, id: 0, and tolerate null items in getId/isItemStale', async t => {
  const { figbird, feathers, adapter } = createTestApp(
    createSchema({
      services: {
        items: service<{ item: { id: number; title: string } }>(),
      },
    }),
    {
      items: { data: { 1: { id: 1, title: 'One' } } },
    },
  )
  t.teardown(() => figbird.dispose())

  const countOnly = await adapter.find('items', { query: { $limit: 0 } })
  t.deepEqual(countOnly.data, [])
  t.is(countOnly.meta.limit, 0)
  t.is(countOnly.meta.total, 1)

  const zero = await feathers.service('items').create({ id: 0, title: 'Zero' })
  t.is(zero.id, 0)
  t.is(adapter.getId(null), undefined)
  t.is(adapter.getId(undefined), undefined)
  t.false(adapter.isItemStale(null, { id: 1, updatedAt: 1 }))
  t.false(adapter.isItemStale({ id: 1, updatedAt: 1 }, undefined))
})

test('ordering-cursor paginate does not self-reconcile on cold fetch or loadMore', async t => {
  const pagedSchema = createSchema({
    services: {
      items: service<{ item: { id: number; rank: number; name: string } }>(),
    },
  })
  const rows = [
    { id: 1, rank: 1, name: 'a' },
    { id: 2, rank: 2, name: 'b' },
    { id: 3, rank: 3, name: 'c' },
    { id: 4, rank: 4, name: 'd' },
  ]
  const feathers = mockFeathers({ items: { data: {} } })
  let findCalls = 0
  feathers.service('items').find = (async (params?: {
    query?: { $limit?: number; after?: string }
  }) => {
    findCalls++
    const limit = params?.query?.$limit ?? 2
    const after = params?.query?.after ? Number(params.query.after) : 0
    const slice = rows.filter(r => r.rank > after).slice(0, limit)
    const last = slice.at(-1)
    const hasMore = last ? rows.some(r => r.rank > last.rank) : false
    return {
      data: slice,
      limit,
      skip: 0,
      total: rows.length,
      pageInfo: hasMore
        ? { hasMore: true as const, endCursor: String(last!.rank) }
        : { hasMore: false as const },
    }
  }) as never

  const adapter = new FeathersAdapter(feathers, {
    pagination: {
      items: cursorPagination({
        cursorStability: 'ordering',
        query: page => ({ $limit: page.limit, ...(page.after ? { after: page.after } : {}) }),
        pageInfo: raw =>
          (raw as { pageInfo: { hasMore: true; endCursor: string } | { hasMore: false } }).pageInfo,
      }),
    },
  })
  const figbird = new Figbird({ schema: pagedSchema, adapter })
  t.teardown(() => figbird.dispose())

  const ref = figbird.query(figbird.q.items.orderBy('rank', 'asc').paginate({ pageSize: 2 }))
  const unsub = ref.subscribe(() => {})
  t.teardown(unsub)
  await flushTasks()
  t.is(findCalls, 1, 'initial cold fetch must not self-reconcile page 0')

  ref.loadMore()
  await flushTasks()
  t.is(findCalls, 2, 'loadMore discovering uncached rows must not self-reconcile page 0')
  t.deepEqual(
    ref.getSnapshot().data?.map(r => r.id),
    [1, 2, 3, 4],
  )
})

test('types: ResolveRelatedItem rejects typos, SkipAware widens optional skip, and useQuery accepts nullable builder', t => {
  interface IndexedItem {
    id: number
    email: string
    capabilities: string[]
    [key: string]: unknown
  }
  const typedSchema = createSchema({
    services: {
      users: service<{ item: { id: number; name: string }; create: never }>(),
      issues: service<{ item: { id: number; title: string; creatorId: number } }>(),
      indexed: service<{ item: IndexedItem }>(),
    },
    relationships: {
      issues: ({ one }) => ({
        creator: one({ sourceField: 'creatorId', destService: 'users', destField: 'id' }),
      }),
    },
  })
  const hooks = createHooks(typedSchema)
  const check = (
    cond: boolean,
    opts: { skip?: boolean },
    unionOpts: { skip: true } | { staleTime: number },
  ) => {
    const issue = hooks.useQuery(hooks.q.issues.get(1).related('creator'))
    if (issue?.creator) {
      const name: string = issue.creator.name
      // @ts-expect-error -- unrefined related item must not have Record<string, never> index signature
      const typo = issue.creator.doesNotExist
      void name
      void typo
    }
    const maybeSkipped = hooks.useQuery(hooks.q.issues.get(1), opts)
    // @ts-expect-error -- optional skip widens result to T | undefined
    const mustNotBeNonNull: { id: number } | null = maybeSkipped
    void mustNotBeNonNull

    const unionSkipped = hooks.useQuery(hooks.q.issues.get(1), unionOpts)
    // @ts-expect-error -- union options containing skip: true widen result to T | undefined
    const unionMustAllowUndefined: { id: number } | null = unionSkipped
    void unionMustAllowUndefined

    const conditionalBuilder = hooks.useQuery(cond ? hooks.q.issues.get(1) : null)
    const allowed: { id: number; title: string } | null | undefined = conditionalBuilder
    void allowed

    // Index-signature items preserve named properties when no relations are declared,
    // and array fields accept scalar element filters in .where().
    const indexedRows = hooks.useQuery(hooks.q.indexed.where({ capabilities: 'token' }).all())
    const email: string | undefined = indexedRows[0]?.email
    void email

    // Explicit `create: never` is preserved rather than widened to Partial<item>.
    const feathers = hooks.useFeathers()
    // @ts-expect-error -- create: never forbids creating users
    void feathers.service('users').create({ name: 'nope' })
    // Multi-row patch/remove with null id is supported on TypedFeathersService.
    void feathers.service('issues').patch(null, { title: 'bulk' }, { query: {} })
    void feathers.service('issues').remove(null, { query: {} })
  }
  void check
  t.pass()
})
