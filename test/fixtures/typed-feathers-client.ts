import {
  createHooks,
  createSchema,
  FeathersAdapter,
  service,
  useFeathers as useStandaloneFeathers,
} from '../../lib'

// Test typed Feathers client with CRUD methods
interface Note {
  id: string
  title: string
  content: string
}

interface CreateNote {
  title: string
  content?: string
}

interface PatchNote {
  title?: string
  content?: string
}

interface NoteQuery {
  search?: string
  $limit?: number
}

interface NotesService {
  item: Note
  create: CreateNote
  patch: PatchNote
  query: NoteQuery
  methods: {
    archive: (ids: string[]) => Promise<{ count: number }>
    search: (term: string, limit?: number) => Promise<Note[]>
  }
}

// Service without custom types (uses defaults)
interface Task {
  id: string
  title: string
  done: boolean
}

interface TaskService {
  item: Task
}

export const schema = createSchema({
  services: {
    notes: service<NotesService>().at('api/notes'),
    tasks: service<TaskService>(),
  },
})

// Create typed hooks including useFeathers
const { useFeathers } = createHooks(schema)

// Get typed feathers client
const typedFeathers = useFeathers()

// Get notes service
// oxlint-disable-next-line @typescript-eslint/no-unused-vars
const _notesService = typedFeathers.service('api/notes')

// Get tasks service
// oxlint-disable-next-line @typescript-eslint/no-unused-vars
const _tasksService = typedFeathers.service('tasks')

// ========================================
// Type exports for CRUD methods on notes
// ========================================

// get returns Note
export type NotesGetResult = Awaited<ReturnType<typeof _notesService.get>>

// find returns array of Notes (or paginated)
export type NotesFindResult = Awaited<ReturnType<typeof _notesService.find>>

// create returns Note
export type NotesCreateResult = Awaited<ReturnType<typeof _notesService.create>>

// update returns Note
export type NotesUpdateResult = Awaited<ReturnType<typeof _notesService.update>>

// patch returns Note
export type NotesPatchResult = Awaited<ReturnType<typeof _notesService.patch>>

// remove returns Note
export type NotesRemoveResult = Awaited<ReturnType<typeof _notesService.remove>>

// ========================================
// Type exports for tasks
// ========================================

export type TasksGetResult = Awaited<ReturnType<typeof _tasksService.get>>

// ========================================
// Custom methods type exports
// ========================================

// archive returns { count: number }
export type NotesArchiveResult = Awaited<ReturnType<typeof _notesService.archive>>

// search returns Note[]
export type NotesSearchResult = Awaited<ReturnType<typeof _notesService.search>>

// ========================================
// Test service type is correctly narrowed
// ========================================

// The typed client should narrow based on service name
export type NotesServiceType = typeof _notesService
export type TasksServiceType = typeof _tasksService

// ========================================
// Real Feathers Application assignability & custom useFeathers client generic
// ========================================

interface StrictFeathersParams {
  query?: Record<string, unknown>
  connection?: { id: string }
}

interface StrictFeathersService<T> {
  get(id: string | number, params?: StrictFeathersParams): Promise<T>
  find(
    params?: StrictFeathersParams,
  ): Promise<{ data: T[]; total: number; limit: number; skip: number }>
  create(data: Partial<T>, params?: StrictFeathersParams): Promise<T>
  update(id: string | number, data: T, params?: StrictFeathersParams): Promise<T>
  patch(id: string | number | null, data: Partial<T>, params?: StrictFeathersParams): Promise<T>
  remove(id: string | number | null, params?: StrictFeathersParams): Promise<T>
  on(event: string, listener: (data: T) => void): this
  off(event: string, listener: (data: T) => void): this
}

interface PartialV5Service<T> {
  get(id: string | number, params?: StrictFeathersParams): Promise<T>
  find(
    params?: StrictFeathersParams,
  ): Promise<{ data: T[]; total: number; limit: number; skip: number }>
  create(data: Partial<T>, params?: StrictFeathersParams): Promise<T>
  patch(id: string | number | null, data: Partial<T>, params?: StrictFeathersParams): Promise<T>
  remove(id: string | number | null, params?: StrictFeathersParams): Promise<T>
  on(event: string, listener: (data: T) => void): this
  off(event: string, listener: (data: T) => void): this
}

interface AuthOnlyService {
  create(
    data: { strategy: string },
    params?: StrictFeathersParams,
  ): Promise<{ accessToken: string }>
  remove(id: string | null, params?: StrictFeathersParams): Promise<{ accessToken: string }>
  on(event: string, listener: (data: unknown) => void): this
  off(event: string, listener: (data: unknown) => void): this
}

interface AppServices {
  'api/notes': StrictFeathersService<Note>
  tasks: PartialV5Service<Task>
  authentication: AuthOnlyService
}

interface CustomFeathersApp {
  service<K extends keyof AppServices>(location: K): AppServices[K]
  authenticate(): Promise<{ accessToken: string }>
  io: { connected: boolean }
}

declare const customApp: CustomFeathersApp
// Directly assignable to FeathersAdapter without a proxy wrapper or cast:
export const directAdapter = new FeathersAdapter(customApp)

const customHooks = createHooks<typeof schema, FeathersAdapter, CustomFeathersApp>(schema)
const customFeathers = customHooks.useFeathers()
export type CustomUseFeathersType = typeof customFeathers
export type CustomAuthenticateResult = Awaited<ReturnType<typeof customFeathers.authenticate>>

// Standalone untyped useFeathers() keeps strict required CRUD methods and FeathersFindResult:
const standaloneFeathers = useStandaloneFeathers()
export const standaloneGet = standaloneFeathers.service('api/notes').get('1')
export const standaloneFind = standaloneFeathers.service('api/notes').find()
export type StandaloneFindResult = Awaited<typeof standaloneFind>
