import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const root = fileURLToPath(new URL('../', import.meta.url))
const text = (path) => readFile(resolve(root, path), 'utf8')
const json = async (path) => JSON.parse(await text(path))

test('Iris-Creatorium branding is consistent across package, Tauri, and Cargo metadata', async () => {
  const branding = await json('branding.json')
  const pkg = await json('package.json')
  const webui = await json('webui/package.json')
  const tauri = await json('src-tauri/tauri.conf.json')
  const cargo = await text('src-tauri/Cargo.toml')
  const lock = await text('src-tauri/Cargo.lock')

  assert.equal(branding.displayName, 'Iris-Creatorium')
  assert.equal(branding.npmName, 'iris-creatorium')
  assert.equal(branding.crateName, 'iris-creatorium')
  assert.equal(pkg.name, branding.npmName)
  assert.equal(webui.name, `${branding.npmName}-webui`)
  assert.equal(tauri.productName, branding.displayName)
  assert.ok(tauri.app.windows.every((window) => window.title === branding.displayName))
  assert.match(cargo, /^name = "iris-creatorium"$/m)
  assert.match(cargo, /^default-run = "iris-creatorium"$/m)
  assert.match(cargo, /^\[lib\]\nname = "iris_creatorium"$/m)
  assert.match(cargo, /^\[\[bin\]\]\nname = "iris-creatorium"$/m)
  assert.match(cargo, /^\[\[bin\]\]\nname = "iris-creatorium-server"$/m)
  assert.match(lock, /^name = "iris-creatorium"\r?\nversion = "0\.1\.1-rc\.6"$/m)
  assert.match(await text('webui/index.html'), /<title>Iris-Creatorium<\/title>/)
  assert.match(await text('webui/src/branding.ts'), /DISPLAY_NAME = "Iris-Creatorium"/)
  assert.match(await text('src-tauri/src/bin/iris-creatorium-server.rs'), /iris_creatorium::server/)
  await assert.rejects(text('src-tauri/src/bin/iris-creation-server.rs'), { code: 'ENOENT' })
})

test('renaming preserves installed-app, user-data, browser, VS Code, and health-check identities', async () => {
  const branding = await json('branding.json')
  const tauri = await json('src-tauri/tauri.conf.json')
  const plugin = await json('packages/vscode-plugin/package.json')
  const rust = await text('src-tauri/src/server/mod.rs')
  const health = await text('webui/src/api/health.ts')
  const appData = await text('src-tauri/src/app_data.rs')
  const rpc = await text('webui/src/api/rpc.ts')

  assert.equal(tauri.identifier, 'com.iriscreation.desktop')
  assert.equal(branding.tauriIdentifier, tauri.identifier)
  assert.equal(branding.dataDirName, 'Iris-Creation')
  assert.equal(branding.editor.namespace, 'IrisCreationEditor')
  assert.equal(branding.editor.configStorageKey, 'iris-creation-editor-config')
  assert.equal(plugin.publisher, 'iris-creation')
  assert.match(rust, /"app": "iris-creation-server"/)
  assert.match(health, /result\.app !== 'iris-creation-server'/)
  assert.match(appData, /IRIS_CREATION_DATA_DIR/)
  assert.match(rpc, /VITE_IRIS_CREATION_API_BASE/)

  const readme = await text('README.md')
  for (const identity of [
    'com.iriscreation.desktop',
    'Iris-Creation',
    'iris-creation-server',
    'IRIS_CREATION_*',
    'VITE_IRIS_CREATION_API_BASE',
  ]) assert.ok(readme.includes(identity), `README documents retained compatibility identity: ${identity}`)
})
