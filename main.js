'use strict'

// NetStar Store - installs emulators and tools from plain URLs, then wires them with the core.
//
// The catalog (catalog.json) is data: a GitHub release plus an asset pattern, a pinned url, or a
// zip in the packages repo.
// There is no winget and no feed, and this app owns two files under its own userData folder:
//   store.json     the BIOS root, the GitHub token and nothing else about locations
//   installs.json  what it installed, with the executable it found
//
// Where an install goes is not this app's choice: the emulators folder and the games folder are the
// shell's shared settings (paths.js, Settings → Advanced), the same folders NetStar ROMs reads and
// NetStar Config wires, so an emulator installed here is found by all of them.
//
// After an install it can run the vendored core's BIOS wiring for that emulator, which is the same
// idempotent config write NetStar Setup performs; both are safe to run in either order.

const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron')
const fsp = require('node:fs/promises')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const core = require('./vendor/netstar-core')
const paths = require('./paths')
const store = require('./store')

const SMOKE = process.argv.includes('--smoke')
const ROOT = path.join(os.homedir(), 'NetStar Shell')
const CATALOG = require('./catalog.json')
const PROGRAMS = require('./programs.json')

app.setName('NetStar Store')

let mainWindow = null
let settings = null
let installs = null

function settingsFile() {
  return path.join(app.getPath('userData'), 'store.json')
}

function installsFile() {
  return path.join(app.getPath('userData'), 'installs.json')
}

function sevenZipFile() {
  return path.join(app.getPath('userData'), 'tools', '7zr.exe')
}

function downloadsDirectory() {
  return path.join(app.getPath('userData'), 'downloads')
}

/**
 * Where the family's programs are checked out: beside the launcher, which owns this store's parent
 * folder. NETSTAR_PROGRAMS_DIR moves it, which is how an install can be exercised against a
 * scratch folder instead of the real one.
 */
function programsBase() {
  const override = String(process.env.NETSTAR_PROGRAMS_DIR || '').trim()
  return override.length > 0 ? path.resolve(override) : path.join(app.getAppPath(), '..')
}

/**
 * The folder a program keeps for itself under %APPDATA%, where its own files live rather than its
 * checkout: Escapes' wallpaper library is there. A program that names none keeps nothing outside
 * its checkout.
 */
function programData(program) {
  if (typeof program.appData !== 'string' || program.appData.length === 0) return ''
  return path.join(app.getPath('appData'), program.appData)
}

/**
 * Removes a folder through the Recycle Bin: a program is a git checkout that may hold someone's work,
 * and the wallpapers it installed are the same kind of thing.
 */
async function trash(directory) {
  if (typeof directory !== 'string' || directory.length === 0 || !fs.existsSync(directory)) return
  try {
    await shell.trashItem(directory)
  } catch {
    await fsp.rm(directory, { recursive: true, force: true })
  }
}


function defaultSettings() {
  return {
    biosRoot: path.join(ROOT, 'BIOS'),
    githubToken: '',
  }
}

function currentSettings() {
  if (settings === null) {
    try {
      settings = { ...defaultSettings(), ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }
    } catch {
      settings = defaultSettings()
    }
  }

  // The two folders are read fresh from the shell's shared settings, so a change made in Settings →
  // Advanced moves where this store installs without a restart.
  const shared = paths.read()
  // The GitHub token is not this app's own: it lives with the family's other API keys, edited in
  // NetStar Shell Settings → API. Read fresh so a key saved there applies without a restart.
  const shellKeys = core.apiKeys.get({ appDataDir: app.getPath('appData') })
  return {
    ...settings,
    installRoot: shared.emulatorsRoot,
    romsRoot: shared.romsRoot,
    githubToken: shellKeys.github.token,
  }
}

function saveSettings(patch = {}) {
  // Only this app's own settings are stored here; the folders are the shell's.
  const { installRoot, romsRoot, ...own } = { ...currentSettings(), ...patch }
  settings = own
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true })
  fs.writeFileSync(settingsFile(), `${JSON.stringify(settings, null, 2)}\n`)
  return currentSettings()
}

function currentInstalls() {
  if (installs !== null) return installs

  try {
    installs = JSON.parse(fs.readFileSync(installsFile(), 'utf8'))
  } catch {
    installs = {}
  }

  return installs
}

function saveInstalls() {
  fs.mkdirSync(path.dirname(installsFile()), { recursive: true })
  fs.writeFileSync(installsFile(), `${JSON.stringify(currentInstalls(), null, 2)}\n`)
  return currentInstalls()
}

/** 7zr.exe, wherever this app put it: its own tools folder, or a recorded install. */
function sevenZip() {
  const recorded = currentInstalls().sevenzip
  if (recorded && typeof recorded.exePath === 'string' && fs.existsSync(recorded.exePath)) return recorded.exePath
  return fs.existsSync(sevenZipFile()) ? sevenZipFile() : null
}

function sendProgress(payload) {
  if (mainWindow !== null && !mainWindow.isDestroyed()) mainWindow.webContents.send('store:progress', payload)
}

function buildState() {
  const recorded = currentInstalls()

  return {
    settings: currentSettings(),
    coreVersion: core.platforms.coreVersion(),
    sevenZip: sevenZip(),
    programsBase: programsBase(),
    // The family's own programs are not recorded anywhere: "installed" is the presence of a
    // checkout's package.json, read fresh, so a folder removed behind this store's back reads as
    // missing on the next refresh instead of claiming an install that is gone.
    programs: PROGRAMS.programs.map((program) => ({
      id: program.id,
      name: program.name,
      description: program.description,
      repo: program.repo,
      folder: program.folder,
      directory: store.programDirectory(program, programsBase()),
      installed: store.programIsInstalled(program, programsBase()),
      version: store.programVersion(program, programsBase()),
      needsModules: program.needsModules === true,
      appData: program.appData ?? null,
    })),
    entries: CATALOG.entries.map((entry) => {
      const install = recorded[entry.id] ?? null
      return {
        id: entry.id,
        name: entry.name,
        kind: entry.kind,
        source: entry.package
          ? `github packages: ${entry.package}`
          : entry.url
            ? 'pinned url'
            : `github: ${entry.repo}`,
        version: entry.version ?? null,
        bios: entry.bios === true,
        note: entry.note ?? null,
        install: install === null ? null : { ...install, present: store.installIsPresent(install) },
      }
    }),
  }
}

function registerHandlers() {
  ipcMain.handle('store:state', () => buildState())

  ipcMain.handle('store:pick-root', async (_event, kind) => {
    const labels = { install: 'emulators folder', bios: 'BIOS folder', roms: 'games folder' }
    const keys = { install: 'installRoot', bios: 'biosRoot', roms: 'romsRoot' }
    if (!Object.prototype.hasOwnProperty.call(keys, kind)) throw new Error(`Unknown folder "${kind}".`)

    const result = await dialog.showOpenDialog(mainWindow, {
      title: `Choose the ${labels[kind]}`,
      defaultPath: currentSettings()[keys[kind]],
      properties: ['openDirectory', 'createDirectory'],
    })

    if (result.canceled || result.filePaths.length === 0) return buildState()

    // The games and emulators folders are shared with the rest of NetStar Shell, so a choice here is the
    // same choice Settings → Advanced makes; only the BIOS folder is this store's own.
    if (kind === 'install') paths.write({ emulatorsRoot: result.filePaths[0] })
    else if (kind === 'roms') paths.write({ romsRoot: result.filePaths[0] })
    else saveSettings({ biosRoot: result.filePaths[0] })
    return buildState()
  })

  ipcMain.handle('store:set-token', (_event, token) => {
    // One store for the family's keys, not a second copy here: Settings → API edits the same file,
    // and the rest of the store's fields are sent back untouched.
    const keys = core.apiKeys.get({ appDataDir: app.getPath('appData') })
    keys.github.token = String(token ?? '').trim()
    core.apiKeys.set(keys, { appDataDir: app.getPath('appData') })
    return buildState()
  })

  ipcMain.handle('store:install', async (_event, id) => {
    const entry = CATALOG.entries.find((candidate) => candidate.id === id)
    if (entry === undefined) throw new Error(`No catalog entry "${id}".`)

    const { installRoot, githubToken } = currentSettings()
    // A packaged entry is a zip in the catalog's packages repo, so it resolves to that file.
    const packaged = typeof entry.package === 'string' && entry.package.length > 0
    const resolved = packaged
      ? store.packageEntry(entry, { packages: CATALOG.packages, githubToken: githubToken || null })
      : await store.resolveEntry(entry, { githubToken: githubToken || null })

    sendProgress({ id, phase: 'starting', assetName: resolved.assetName, version: resolved.version, received: 0, total: resolved.size ?? 0 })

    const record = await store.installEntry(entry, {
      installRoot,
      downloadsDir: downloadsDirectory(),
      packages: CATALOG.packages,
      githubToken: githubToken || null,
      sevenZip: sevenZip(),
      // phase defaults to the download; a catalog entry that also fetches cores reports that as its
      // own phase so the window can say what the second wait is.
      onProgress: (received, total, phase = 'downloading') => sendProgress({ id, phase, received, total }),
    })

    currentInstalls()[id] = record
    saveInstalls()
    sendProgress({ id, phase: 'done', received: 0, total: 0 })
    return buildState()
  })

  ipcMain.handle('store:remove', async (_event, id) => {
    const record = currentInstalls()[id]
    if (record === undefined) return buildState()

    if (typeof record.directory === 'string') await fsp.rm(record.directory, { recursive: true, force: true })
    delete currentInstalls()[id]
    saveInstalls()
    return buildState()
  })

  ipcMain.handle('store:install-program', async (_event, id) => {
    const program = PROGRAMS.programs.find((candidate) => candidate.id === id)
    if (program === undefined) throw new Error(`No NetStar Shell program "${id}".`)

    await store.cloneProgram(program, {
      base: programsBase(),
      onProgress: (payload) => sendProgress({ id, program: true, ...payload }),
      onLine: (line) => sendProgress({ id, program: true, phase: 'log', line, received: 0, total: 0 }),
    })

    return buildState()
  })

  ipcMain.handle('store:remove-program', async (_event, id) => {
    const program = PROGRAMS.programs.find((candidate) => candidate.id === id)
    if (program === undefined) throw new Error(`No NetStar Shell program "${id}".`)

    // The checkout goes to the Recycle Bin rather than being deleted: a program is a git checkout
    // that may hold someone's work, and this is the one action in this store that throws files away.
    await trash(store.programDirectory(program, programsBase()))
    // So does what the program kept for itself. Escapes installs every wallpaper into its own app
    // data, which removing the checkout never touched: the folder went and the wallpapers it had
    // installed stayed behind, on disk and on the desktop.
    await trash(programData(program))

    return buildState()
  })

  /** The core's BIOS wiring for an emulator this store installed. Idempotent, like Setup's pass. */
  ipcMain.handle('store:wire', (_event, id) => {
    const entry = CATALOG.entries.find((candidate) => candidate.id === id)
    const record = currentInstalls()[id]
    if (entry === undefined || record === undefined) throw new Error(`"${id}" is not installed.`)

    const emulatorId = entry.coreId ?? entry.id
    const found = core.wiring.detectEmulators({ overrides: { [emulatorId]: record.exePath } })
    const emulator = found.find((candidate) => candidate.id === emulatorId)
    if (emulator === undefined) throw new Error(`The core does not know an emulator called "${emulatorId}".`)

    const { biosRoot, romsRoot } = currentSettings()
    // wireAll covers the controller as well: the pad it wires for is read from the launcher's feed, so
    // an install that finishes here comes out with its pad already working.
    const [result] = core.wiring.wireAll({ biosRoot, romsRoot, emulators: [emulator] })
    if (result === undefined || result.error !== undefined) throw new Error(result ? result.error : 'Wiring returned nothing.')
    const changes = result.changes

    return {
      emulator: emulator.name,
      changes,
      changed: changes.filter((change) => change.changed).length,
    }
  })
}

function createWindow({ show = true } = {}) {
  mainWindow = new BrowserWindow({
    // Sized for the TV it is opened from, not for a desk: wide enough that a catalogue row and its
    // buttons fit without wrapping, and tall enough to show a panel and a half at once.
    width: 1280,
    height: 860,
    minWidth: 980,
    minHeight: 660,
    show,
    backgroundColor: '#0a0a0a',
    // The window wears the glyph its tile wears, so the bar, Alt-Tab and the taskbar agree.
    icon: path.join(__dirname, 'assets', 'icon.png'),
    title: 'NetStar Store',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  mainWindow.removeMenu()
  mainWindow.loadFile(path.join(__dirname, 'index.html'))
  mainWindow.on('closed', () => {
    mainWindow = null
  })

  return mainWindow
}

registerHandlers()

/** --smoke: load the real window hidden, read back what it rendered, report and quit. */
function runSmoke() {
  const errors = []
  const window = createWindow({ show: false })

  window.webContents.on('console-message', (...args) => {
    const details = args[0] && typeof args[0] === 'object' && 'message' in args[0] ? args[0] : null
    const level = details ? details.level : args[1]
    const message = details ? details.message : args[2]
    if (level === 'error' || level === 3) errors.push(String(message))
  })

  window.webContents.on('render-process-gone', (_event, details) => {
    errors.push(`renderer gone: ${details.reason}`)
  })

  window.webContents.once('did-finish-load', async () => {
    await new Promise((resolve) => setTimeout(resolve, 600))

    let rendered = null
    try {
      rendered = await window.webContents.executeJavaScript(
        `({
          rows: document.querySelectorAll('.entry').length,
          programs: document.querySelectorAll('.entry.program').length,
          installable: document.querySelectorAll('.entry button.primary:not(:disabled)').length,
          coreLine: document.getElementById('core-line').textContent,
          installRoot: document.getElementById('install-root').textContent,
          sevenZip: document.getElementById('sevenzip-line').textContent,
        })`,
      )
    } catch (error) {
      errors.push(`executeJavaScript: ${error.message}`)
    }

    const state = buildState()
    process.stdout.write(
      `${JSON.stringify({
        ok: errors.length === 0,
        coreVersion: state.coreVersion,
        catalog: state.entries.map((entry) => `${entry.id}:${entry.install === null ? 'not-installed' : entry.install.version}`),
        sevenZip: state.sevenZip,
        programs: state.programs.map((program) => `${program.id}:${program.installed ? 'installed' : 'missing'}`),
        rendered,
        errors,
      })}\n`,
    )

    app.quit()
  })
}

app.whenReady().then(() => {
  if (SMOKE) {
    runSmoke()
    return
  }

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  app.quit()
})

// The launcher's own preferences: its palette, its typeface, and the view it is set to. These
// programs are built and shipped on their own, so they read the shell's settings file rather than
// sharing a module with it: no coupling, and the window still opens in the right colour and the
// right layout when it is started on its own.
const SHELL_DEFAULTS = { accent: '#38bdf8', viewStyle: 'auto' }

function shellPrefs() {
  try {
    const file = path.join(app.getPath('appData'), 'netstar-shell', 'settings.json')
    return { ...SHELL_DEFAULTS, ...JSON.parse(fs.readFileSync(file, 'utf8')) }
  } catch {
    return { ...SHELL_DEFAULTS }
  }
}

ipcMain.handle('shell:prefs', () => shellPrefs())
// Kept for the accent poll the window already ran before the whole palette arrived.
ipcMain.handle('theme:accent', () => {
  const accent = String(shellPrefs().accent || '')
  return /^#[0-9a-f]{6}$/i.test(accent) ? accent.toLowerCase() : '#38bdf8'
})
