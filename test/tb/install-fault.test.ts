import { test } from 'node:test'
import assert from 'node:assert/strict'
import { InstallLines, findInstallFault } from '../../src/tb/install-fault.ts'

test('findInstallFault: a missing file of node_modules, or a module that node_modules requires, is an install fault', () => {
  assert.equal(
    findInstallFault("Error: Cannot find module '/home/user/cib/1/o__n/packages/web/node_modules/vitest/vitest.mjs'\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1225:15) {\n  code: 'MODULE_NOT_FOUND',\n"),
    "module '/home/user/cib/1/o__n/packages/web/node_modules/vitest/vitest.mjs' not found",
  )
  assert.equal(
    findInstallFault("node:internal/modules/cjs/loader:1228\n  throw err;\n  ^\n\nError: Cannot find module '@typescript/native-preview-linux-x64/package.json'\nRequire stack:\n- /home/user/cib/0/o__n/node_modules/.pnpm/@typescript+native-preview@7.0.0/node_modules/@typescript/native-preview/lib/getExePath.js\n- /home/user/cib/0/o__n/node_modules/@typescript/native-preview/bin/tsgo.js\n"),
    "module '@typescript/native-preview-linux-x64/package.json' not found (from /home/user/cib/0/o__n/node_modules/.pnpm/@typescript+native-preview@7.0.0/node_modules/@typescript/native-preview/lib/getExePath.js)",
  )
  assert.equal(
    findInstallFault("\x1b[31mError [ERR_MODULE_NOT_FOUND]: Cannot find package 'tinyrainbow' imported from /home/user/cib/0/o__n/node_modules/.pnpm/vitest@3.2.4/node_modules/vitest/dist/chunks/x.js\x1b[39m\n"),
    "package 'tinyrainbow' not found (from /home/user/cib/0/o__n/node_modules/.pnpm/vitest@3.2.4/node_modules/vitest/dist/chunks/x.js)",
  )
})

test('findInstallFault: what the code under test can cause is not an install fault', () => {
  // TypeScript's own error
  assert.equal(findInstallFault("src/a.ts(1,20): error TS2307: Cannot find module 'left-pad' or its corresponding type declarations.\n"), null)
  // a relative import, and a path outside node_modules
  assert.equal(findInstallFault("Error: Cannot find module './gone'\nRequire stack:\n- /home/user/cib/0/o__n/src/a.js\n"), null)
  assert.equal(findInstallFault("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/home/user/cib/0/o__n/src/gone.ts' imported from /home/user/cib/0/o__n/src/a.ts\n"), null)
  // a package the repo's own source imports (a branch can add the import with no dependency)
  assert.equal(findInstallFault("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'left-pad' imported from /home/user/cib/0/o__n/src/a.ts\n"), null)
  assert.equal(findInstallFault('all fine\n'), null)
})

test('InstallLines: keeps the error and the lines after it (its require stack), across feeds', () => {
  const l = new InstallLines()
  l.feed('noise\nmore noise')
  assert.equal(l.fault(), null)
  l.feed("Error: Cannot find module 'tinyglobby'")
  l.feed('Require stack:\n- /home/user/cib/2/o__n/node_modules/vitest/dist/x.cjs\nunrelated')
  assert.equal(l.fault(), "module 'tinyglobby' not found (from /home/user/cib/2/o__n/node_modules/vitest/dist/x.cjs)")
})

test('findInstallFault: a require stack under a runner prefix on every line (turbo, pnpm -r)', () => {
  assert.equal(
    findInstallFault("web:typecheck: Error: Cannot find module '@typescript/native-preview-linux-x64/package.json'\nweb:typecheck: Require stack:\nweb:typecheck: - /home/user/cib/0/o__n/node_modules/@typescript/native-preview/lib/getExePath.js\n"),
    "module '@typescript/native-preview-linux-x64/package.json' not found (from /home/user/cib/0/o__n/node_modules/@typescript/native-preview/lib/getExePath.js)",
  )
})

test('InstallLines: an attempt that reported a test result got through setup: not an install fault', () => {
  const l = new InstallLines()
  l.feed("Error: Cannot find module '/x/node_modules/opt-dep/index.js'\n  code: 'MODULE_NOT_FOUND'\n")
  assert.ok(l.fault())
  l.feed(' \x1b[2mTest Files \x1b[22m 1 failed | 3 passed (4)\n')
  assert.equal(l.fault(), null)
  const p = new InstallLines()
  p.feed(" ✓ src/a.test.ts (3 tests) 12ms\nError: Cannot find module '/x/node_modules/opt-dep/index.js'\n")
  assert.equal(p.fault(), null)
})
