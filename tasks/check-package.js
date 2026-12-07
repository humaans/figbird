import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const cache = join(root, 'node_modules/.cache/figbird')
await mkdir(cache, { recursive: true })
const consumer = await mkdtemp(join(cache, 'package-check-'))
const run = (command, args, cwd = consumer) =>
  execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })

try {
  const [packed] = JSON.parse(
    run(
      'npm',
      [
        'pack',
        '--ignore-scripts',
        '--json',
        '--cache',
        join(consumer, 'npm-cache'),
        '--pack-destination',
        consumer,
      ],
      root,
    ),
  )
  // The devtools panel builds from the repo; only the core bridge ships.
  const files = packed.files.map(file => file.path)
  assert.deepEqual(
    files.filter(path => path.startsWith('devtools/') || path.includes('/devtools/')),
    [],
    'devtools panel files are not published',
  )
  assert.ok(files.includes('dist/esm/core/devtoolsBridge.d.ts'), 'the core devtools bridge ships')
  const installed = join(consumer, 'node_modules/figbird')
  await mkdir(installed, { recursive: true })
  run('tar', ['-xzf', join(consumer, packed.filename), '-C', installed, '--strip-components=1'])
  const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'))
  assert.deepEqual(Object.keys(manifest.exports).sort(), [
    '.',
    './package.json',
    './testing',
    './tsconfig.json',
  ])
  assert.equal(manifest.exports['.'].import.types, './dist/esm/index.d.ts')
  assert.equal(manifest.exports['.'].require.types, './dist/cjs/index.d.ts')
  assert.equal(manifest.exports['./testing'].import.types, './dist/esm/testing.d.ts')
  assert.equal(manifest.exports['./testing'].require.types, './dist/cjs/testing.d.ts')

  for (const mode of ['module', 'commonjs']) {
    run(process.execPath, [
      `--input-type=${mode}`,
      '-e',
      `
        const assert = ${mode === 'module' ? "(await import('node:assert/strict')).default" : "require('node:assert/strict')"};
        const load = ${mode === 'module' ? 'specifier => import(specifier)' : 'specifier => Promise.resolve().then(() => require(specifier))'};
        (async () => {
          const library = await load('figbird');
          for (const name of ['Figbird', 'createSchema', 'createHooks', 'useQuery', 'useGet', 'useFind', 'useMutation', 'matcher']) {
            assert.equal(typeof library[name], 'function', name);
          }
          for (const name of ['QUERY_DEFINITION_BRAND', 'QUERY_REQUEST_BRAND', 'useFigbirdMaybe', 'QueryBuilder', 'RelationalQueryRef']) {
            assert.equal(Object.hasOwn(library, name), false, name);
          }
          assert.equal(typeof (await load('figbird/testing')).mockFeathers, 'function');
          for (const path of ['core/queryStore', 'react/useQuery', 'adapters/feathers', 'devtools/Devtools', 'dist/esm/index.js']) {
            await assert.rejects(load('figbird/' + path), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
          }
        })().catch(error => { console.error(error); process.exitCode = 1; });
      `,
    ])
  }

  const source = `
    import { Figbird, FeathersAdapter, createSchema, createHooks, service } from 'figbird'
    import type {
      AnyQueryBuilder,
      AnyWindowQueryBuilder,
      CacheQueryEffect,
      ColdReadGroup,
      CustomQueryMethods,
      InspectedPagination,
      QueryBuilder,
      QueryDeclarations,
      QueryDescriptor,
      QueryExecutionOptions,
      QueryGraphRef,
      RelationalQueryRef,
      RootMetadata,
      ServiceState,
      TraceCause,
    } from 'figbird'
    import { mockFeathers } from 'figbird/testing'
    const schema = createSchema({ services: { notes: service<{ item: { id: number; title: string } }>() } })
    const client = mockFeathers({ notes: { data: { 1: { id: 1, title: 'one' } } } })
    const figbird = new Figbird({ schema, adapter: new FeathersAdapter(client) })
    const { useGet, useFind, useMutation } = createHooks(schema)
    const builder: QueryBuilder<typeof schema, 'notes', { id: number; title: string }> = figbird.q.notes
    const query = figbird.query(builder.get(1))
    const snapshot: ReturnType<RelationalQueryRef<{ id: number; title: string } | null>['getSnapshot']> = query.getSnapshot()
    const title: string | undefined = snapshot.data?.title
    export const exportedPagination: InspectedPagination | undefined = figbird.inspectRelational()[0]?.pagination
    export const exportedState: Map<string, ServiceState<import('figbird').FeathersFindMeta>> = figbird.getState()
    export const exportedMeta: RootMetadata = query.rootMetadata()
    export type ExportedTypes = [
      AnyQueryBuilder<typeof schema>,
      AnyWindowQueryBuilder<typeof schema>,
      CacheQueryEffect,
      ColdReadGroup,
      CustomQueryMethods<typeof schema, 'notes'>,
      QueryDeclarations,
      QueryDescriptor,
      QueryExecutionOptions,
      QueryGraphRef,
      TraceCause,
    ]
    void [title, useGet, useFind, useMutation]
    figbird.dispose()
  `
  for (const extension of ['mts', 'cts']) {
    await writeFile(join(consumer, `consumer.${extension}`), source)
  }
  run(join(root, 'node_modules/.bin/tsc'), [
    '--ignoreConfig',
    '--declaration',
    '--emitDeclarationOnly',
    '--strict',
    '--skipLibCheck',
    '--module',
    'nodenext',
    '--target',
    'es2022',
    'consumer.mts',
    'consumer.cts',
  ])
  console.log(
    'Packed ESM, CommonJS, declarations, type-only exports, legacy hooks, and private exports verified.',
  )
} finally {
  await rm(consumer, { recursive: true, force: true })
}
