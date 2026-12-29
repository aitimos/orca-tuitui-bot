import * as esbuild from 'esbuild'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'

const outfile = resolve('dist/worker.mjs')

await esbuild.build({
  entryPoints: ['src/worker/index.ts'],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  minify: false,
  sourcemap: 'inline',
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"
  }
})

const { size } = statSync(outfile)
const kb = (size / 1024).toFixed(1)
console.log(`Built ${outfile} (${kb} KiB)`)
