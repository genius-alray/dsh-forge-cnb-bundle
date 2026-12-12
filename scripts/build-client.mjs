#!/usr/bin/env node
/**
 * Build the browser half into the one registration shape the dsh shell's module table accepts.
 *
 * `tsc` cannot emit this artifact (research §1.4): the module loader wants a classic script that calls
 * `window.__ModuleLoader__.load({id, factory, meta})`, not ESM, and every relative import must be inlined because
 * `require('./x.js')` is reserved for package-local `client.<name>.js` chunks. So the build is:
 *
 *   1. bundle `src/client/index.tsx` to one CommonJS chunk with rolldown, keeping React, the primitives, the client
 *      store, zod and cordis external (the shell provides them: React and cordis statically, the rest as graph rows);
 *   2. wrap that chunk in the registration the shell expects, with the stylesheet inlined through `meta().stylesheets`
 *      (there is no CSS pipeline for a third-party client half);
 *   3. write exactly the file `exports["./client"]` names.
 *
 * The package name (not a hard-coded string) becomes the module id, so renaming the package cannot desynchronize the
 * registration from `package.json`.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { rolldown } from 'rolldown'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = join(ROOT, 'src', 'client', 'index.tsx')
const OUTPUT = join(ROOT, 'lib', 'client', 'index.js')
const STYLESHEET = 'src/client/cnb.css'

/** Modules the shell provides; anything else must be bundled into the single file. */
const EXTERNAL = [
  /^react(\/.*)?$/,
  /^react-dom(\/.*)?$/,
  /^@deepseek-ai\/cordis(\/.*)?$/,
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-primitives/client',
  'zod',
]

const manifest = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
if (typeof manifest.name !== 'string' || manifest.name.length === 0) {
  throw new Error('build-client: package.json has no package name')
}

const css = await readFile(join(ROOT, STYLESHEET), 'utf8')

const bundle = await rolldown({ input: ENTRY, external: EXTERNAL, platform: 'browser' })
const { output } = await bundle.generate({
  format: 'cjs',
  exports: 'named',
  // The chunk becomes the factory body: `module`/`exports` are the loader's per-module table entries.
  banner: `window.__ModuleLoader__.load({id:${JSON.stringify(manifest.name)},factory:require=>{var module={exports:{}};var exports=module.exports;`,
  // `meta` runs once per materialization; the CSS text is inlined so the build emits one file and no asset.
  footer: `return module.exports},meta:()=>({stylesheets:{${JSON.stringify(STYLESHEET)}:{text:()=>${JSON.stringify(css)}}}})})`,
})

const chunks = output.filter(entry => entry.type === 'chunk')
if (output.length !== 1 || chunks.length !== 1) {
  throw new Error(`build-client: expected one bundled chunk, got ${output.map(entry => entry.type).join(', ')}`)
}
const [chunk] = chunks
if (chunk === undefined) throw new Error('build-client: rolldown emitted no chunk')

await mkdir(dirname(OUTPUT), { recursive: true })
await writeFile(OUTPUT, `${chunk.code}\n`)
process.stdout.write(`build-client: ${manifest.name} -> ${OUTPUT}\n`)
