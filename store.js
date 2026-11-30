'use strict'

// The install pipeline, in plain Node so it can be exercised without Electron.
//
// Nothing here asks winget, a package feed or another NetShell app for anything: an entry is a
// plain URL, or a GitHub release plus an asset pattern, and the result is files on disk under the
// install root this app owns. The catalog is data (catalog.json), never code.
//
//   resolveEntry(entry)                    -> { url, version, assetName, size }
//   packageEntry(entry, packagesDir)       -> { file, version, assetName, size }
//   downloadTo(url, file, onProgress)      -> bytes written
//   extractArchive(file, dest, { sevenZip }) -> void
//   installEntry(entry, options)           -> { version, exePath, directory }

const fsp = require('node:fs/promises')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

const GITHUB_API = 'https://api.github.com'

/** An asset name is for display and for picking an extension; a data: URL has neither. */
function shorten(name, fallback) {
  return name.length > 0 && name.length <= 120 && /^[a-z0-9][a-z0-9._+-]*$/i.test(name) ? name : fallback
}

/** A GitHub release's asset matching the entry's pattern, or a pinned url. No winget involved. */
async function resolveEntry(entry, { githubToken = null, fetchImpl = fetch } = {}) {
  if (typeof entry.url === 'string' && entry.url.length > 0) {
    const name = shorten(decodeURIComponent(new URL(entry.url).pathname.split('/').pop() || ''), entry.id)
    return { url: entry.url, version: entry.version || 'pinned', assetName: name, size: null }
  }

  if (typeof entry.repo !== 'string' || entry.repo.length === 0) {
    throw new Error(`${entry.id}: the catalog entry has neither a url nor a repo.`)
  }

  const headers = { accept: 'application/vnd.github+json' }
  if (typeof githubToken === 'string' && githubToken.length > 0) headers.authorization = `Bearer ${githubToken}`

  const response = await fetchImpl(`${GITHUB_API}/repos/${entry.repo}/releases/latest`, { headers })
  if (!response.ok) {
    throw new Error(`${entry.id}: GitHub answered ${response.status} for ${entry.repo}/releases/latest.`)
  }

  const release = await response.json()
  const assets = Array.isArray(release.assets) ? release.assets : []
  const pattern = new RegExp(entry.asset ?? '.')
  const asset = assets.find((candidate) => pattern.test(candidate.name))

  if (asset === undefined) {
    const names = assets.slice(0, 8).map((candidate) => candidate.name).join(', ')
    throw new Error(`${entry.id}: no asset in ${release.tag_name} matches ${entry.asset}. Saw: ${names}`)
  }

  return { url: asset.browser_download_url, version: release.tag_name, assetName: asset.name, size: asset.size }
}

/**
 * A zip kept in a GitHub repo's packages folder, rather than on the publisher's own release page.
 *
 * Some emulators have no Windows download the store can use (xemu publishes source builds), so the
 * archive is hosted in the catalog's repo the way GridShell hosted Dolphin: one folder of zips,
 * named by the entry's `package`. A private repo needs the GitHub token; a public one is fetched
 * straight from the raw host.
 */
function packageEntry(entry, { packages = {}, githubToken = null } = {}) {
  const file = String(entry.package ?? '')
  if (file.length === 0) throw new Error(`${entry.id}: the catalog entry names no package.`)

  const repo = typeof packages.repo === 'string' ? packages.repo.trim() : ''
  if (repo.length === 0) throw new Error(`${entry.id}: the catalog names no packages repo for ${file}.`)

  const ref = typeof packages.ref === 'string' && packages.ref.length > 0 ? packages.ref : 'main'
  const folder = String(packages.path || 'packages').replace(/^\/+|\/+$/g, '')
  const route = `${folder}/${file}`
  const label = `${repo}/${route}`
  const version = entry.version || 'GitHub package'

  if (typeof githubToken === 'string' && githubToken.length > 0) {
    return {
      url: `${GITHUB_API}/repos/${repo}/contents/${route}?ref=${encodeURIComponent(ref)}`,
      headers: { accept: 'application/vnd.github.raw', authorization: `Bearer ${githubToken}` },
      version,
      assetName: file,
      size: null,
      label,
    }
  }

  return {
    url: `https://raw.githubusercontent.com/${repo}/${ref}/${route}`,
    headers: {},
    version,
    assetName: file,
    size: null,
    label,
  }
}

/** Streams a URL to a file, reporting bytes so the window can show progress. */
async function downloadTo(url, file, { onProgress = () => {}, fetchImpl = fetch, headers = {} } = {}) {
  const response = await fetchImpl(url, { headers })
  if (!response.ok) throw new Error(`${response.status} ${response.statusText} for ${url}`)

  const total = Number(response.headers.get('content-length') || 0)
  await fsp.mkdir(path.dirname(file), { recursive: true })

  if (response.body === null) {
    const buffer = Buffer.from(await response.arrayBuffer())
    await fsp.writeFile(file, buffer)
    onProgress(buffer.length, buffer.length)
    return buffer.length
  }

  const handle = await fsp.open(file, 'w')
  let written = 0
  try {
    for await (const chunk of response.body) {
      await handle.write(chunk)
      written += chunk.length
      onProgress(written, total)
    }
  } finally {
    await handle.close()
  }

  return written
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', windowsHide: true, ...options })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${path.basename(command)} exited ${code}`))
    })
  })
}

/**
 * Unpacks an archive into a destination.
 *
 *   zip  PowerShell's Expand-Archive, which every supported Windows has
 *   7z   the standalone 7zr.exe the store fetched first; paths go through the environment so a
 *        directory with spaces or quotes never lands in a PowerShell or command line
 *   exe  7-Zip's self-extracting builds, which take -y and -o
 */
async function extractArchive(file, destination, { sevenZip = null } = {}) {
  await fsp.mkdir(destination, { recursive: true })
  const extension = path.extname(file).toLowerCase()

  if (extension === '.zip') {
    await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Expand-Archive -LiteralPath $env:NETSHELL_ARCHIVE -DestinationPath $env:NETSHELL_DEST -Force',
    ], { env: { ...process.env, NETSHELL_ARCHIVE: file, NETSHELL_DEST: destination } })
    return
  }

  if (extension === '.7z') {
    if (sevenZip === null) throw new Error('A .7z build needs 7zr.exe; install the 7-Zip entry first.')
    await run(sevenZip, ['x', file, `-o${destination}`, '-y', '-bso0', '-bsp0'])
    return
  }

  if (extension === '.exe') {
    // 7-Zip's own SFX installers extract silently to -o without touching the registry.
    await run(file, ['-y', `-o${destination}`, '-bso0', '-bsp0'])
    return
  }

  throw new Error(`${extension || 'That file'} is not an archive the store can unpack.`)
}

/** The executable an entry promises, found up to three folders deep (builds nest a folder). */
async function findExecutable(directory, wanted = null) {
  const queue = [{ dir: directory, depth: 0 }]
  const executables = []

  while (queue.length > 0) {
    const { dir, depth } = queue.shift()
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth < 3) queue.push({ dir: full, depth: depth + 1 })
        continue
      }
      if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.exe') continue

      if (wanted !== null && entry.name.toLowerCase() === wanted.toLowerCase()) return full
      executables.push(full)
    }
  }

  return wanted === null ? (executables[0] ?? null) : null
}

/**
 * The folder under a freshly unpacked archive that holds cores: the shallowest one with a
 * `*_libretro.dll` in it, or a `cores` folder when the pack is named that way.
 */
async function findCoreFolder(directory, depth = 0) {
  let entries = []
  try {
    entries = await fsp.readdir(directory, { withFileTypes: true })
  } catch {
    return null
  }

  if (entries.some((entry) => entry.isFile() && /_libretro\.dll$/i.test(entry.name))) return directory
  if (depth >= 3) return null

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const found = await findCoreFolder(path.join(directory, entry.name), depth + 1)
    if (found !== null) return found
  }
  return null
}

/**
 * RetroArch on its own can start nothing: the buildbot publishes the emulator without a single core
 * and every core beside it as one archive. An entry that names `cores` gets that archive too, unpacked
 * into the `cores` folder next to retroarch.exe — where RetroArch looks — so an install is playable
 * instead of waiting for a platform to be tried and its core fetched one at a time.
 */
async function installCores(entry, directory, { exePath = null, downloadsDir = os.tmpdir(), sevenZip = null, onProgress = () => {}, fetchImpl = fetch, headers = {} } = {}) {
  const extension = path.extname(new URL(entry.cores).pathname) || '.7z'
  const archiveFile = path.join(downloadsDir, `${entry.id}-cores${extension}`)

  await downloadTo(entry.cores, archiveFile, {
    onProgress: (received, total) => onProgress(received, total, 'cores'),
    fetchImpl,
    headers,
  })

  const staging = await fsp.mkdtemp(path.join(os.tmpdir(), `netshell-cores-${entry.id}-`))
  try {
    await extractArchive(archiveFile, staging, { sevenZip })
    const source = await findCoreFolder(staging)
    if (source === null) throw new Error(`${entry.id}: the cores archive held no *_libretro.dll.`)

    const destination = path.join(exePath === null ? directory : path.dirname(exePath), 'cores')
    await fsp.mkdir(destination, { recursive: true })
    let copied = 0
    for (const name of await fsp.readdir(source)) {
      if (!/\.dll$/i.test(name)) continue
      await fsp.copyFile(path.join(source, name), path.join(destination, name))
      copied += 1
    }
    return copied
  } finally {
    await fsp.rm(staging, { recursive: true, force: true })
    await fsp.rm(archiveFile, { force: true })
  }
}

/**
 * Starts a file the way Explorer does, with the permission its manifest asks for, and waits.
 *
 * Windows refuses to CreateProcess a requireAdministrator program from an ordinary process — spawn
 * answers EACCES, which is error 740, "this app needs elevation". ShellExecute's runas verb is how
 * such an installer is meant to start: Windows asks once, the install runs with the rights it asked
 * for, and waiting is possible through Start-Process. The command line goes through the environment
 * rather than through PowerShell's arguments, so a folder with spaces or quotes reaches the
 * installer exactly as written: NSIS reads /D=<folder> out of its raw command line and must not see
 * the switch quoted.
 */
function runElevated(file, commandLine) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    'try {',
    '  $p = Start-Process -FilePath $env:NETSHELL_INSTALLER -ArgumentList $env:NETSHELL_INSTALLER_ARGS -Verb RunAs -Wait -PassThru',
    '  exit $p.ExitCode',
    '} catch {',
    '  [Console]::Error.WriteLine($_.Exception.Message)',
    '  exit 1',
    '}',
  ].join('\n')

  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', script], {
      windowsHide: true,
      // stderr is kept: a declined prompt and a failing installer both explain themselves there.
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, NETSHELL_INSTALLER: file, NETSHELL_INSTALLER_ARGS: commandLine },
    })

    let errors = ''
    child.stderr.on('data', (chunk) => {
      errors += chunk.toString()
      if (errors.length > 2000) errors = errors.slice(-2000)
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) {
        resolve()
        return
      }
      const lines = errors.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      const detail = lines[lines.length - 1] || ''
      if (/canceled by the user/i.test(detail)) {
        reject(new Error('the permission prompt was declined, so nothing was installed'))
        return
      }
      reject(new Error(detail.length > 0 ? detail : `the installer exited ${code}`))
    })
  })
}

/**
 * Installs an entry whose publisher ships an installer instead of an archive.
 *
 * Kodi has no Windows archive at all: its only download is an NSIS installer, and 7zr.exe can only
 * unpack .7z, so the file is run the way its publisher intends. The entry's own switches come from
 * the catalog (`installer: "/S"`) and the folder is handed over as NSIS's /D=<dir>, which installs
 * there without asking. /D has to be the last thing on the command line and must not be quoted — a
 * path with spaces is fine — so the arguments go through windowsVerbatimArguments rather than
 * spawn's usual quoting.
 *
 * It is tried unelevated first and only re-run through the permission prompt when Windows refuses
 * to start it: an installer that needs no rights installs without interrupting anyone.
 */
async function installWithInstaller(entry, file, directory, { onProgress = () => {} } = {}) {
  const switches = String(entry.installer).trim().split(/\s+/).filter(Boolean)
  await fsp.mkdir(directory, { recursive: true })
  onProgress(0, 0, 'installing')

  try {
    await run(file, [...switches, `/D=${directory}`], { windowsVerbatimArguments: true })
  } catch (error) {
    // EACCES/EPERM here is the manifest, not a bad download: 740 arrives as EACCES from CreateProcess.
    if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error
    await runElevated(file, [...switches, `/D=${directory}`].join(' '))
  }

  const exePath = await findExecutable(directory, entry.exe ?? null)
  if (exePath === null) {
    throw new Error(
      `${entry.id}: the installer finished but left no ${entry.exe ?? 'executable'} in ${directory}` +
        ' — it may have installed somewhere of its own.',
    )
  }
  return exePath
}

/**
 * Fetches a catalog entry and unpacks it under installRoot/<id>. extraction is a separate step the
 * caller can skip (a tool such as 7zr.exe is a single file), which keeps this usable for both.
 */
async function installEntry(entry, { installRoot, downloadsDir, packages = {}, sevenZip = null, onProgress = () => {}, fetchImpl = fetch, githubToken = null } = {}) {
  // An entry with a `package` is a zip in the catalog's GitHub packages folder; every other entry
  // is a release asset or a pinned url on the publisher's own site.
  const packaged = typeof entry.package === 'string' && entry.package.length > 0
  const resolved = packaged
    ? packageEntry(entry, { packages, githubToken })
    : await resolveEntry(entry, { githubToken, fetchImpl })

  // The local file is named from the entry, not from the URL: an asset name is attacker- and
  // server-controlled, and a data: or query-heavy URL has no usable name at all. The extension is
  // what extractArchive reads, so it comes from the catalog's archive field first.
  const extension = entry.archive ? `.${entry.archive}` : (path.extname(resolved.assetName) || '.bin')
  const archiveFile = path.join(downloadsDir, `${entry.id}${extension}`)

  try {
    await downloadTo(resolved.url, archiveFile, { onProgress, fetchImpl, headers: resolved.headers })
  } catch (error) {
    if (!packaged) throw error
    throw new Error(`${entry.id}: could not fetch ${resolved.label} (${error.message}). A private repo needs the GitHub token.`)
  }

  const directory = path.join(installRoot, entry.id)
  await fsp.rm(directory, { recursive: true, force: true })

  let exePath = null
  let cores = 0
  if (typeof entry.installer === 'string' && entry.installer.length > 0) {
    // The download installs itself: there is no archive to unpack, only a folder to hand over.
    exePath = await installWithInstaller(entry, archiveFile, directory, { onProgress })
  } else if (entry.kind === 'tool' && path.extname(resolved.assetName).toLowerCase() === '.exe') {
    // A bare executable is the tool: keep it as-is instead of running it as an installer.
    await fsp.mkdir(directory, { recursive: true })
    exePath = path.join(directory, resolved.assetName)
    await fsp.copyFile(archiveFile, exePath)
  } else {
    await extractArchive(archiveFile, directory, { sevenZip })
    exePath = await findExecutable(directory, entry.exe ?? null)
    if (typeof entry.cores === 'string' && entry.cores.length > 0) {
      cores = await installCores(entry, directory, {
        exePath,
        downloadsDir,
        sevenZip,
        onProgress,
        fetchImpl,
        headers: resolved.headers,
      })
    }
  }

  await fsp.rm(archiveFile, { force: true })

  return {
    id: entry.id,
    version: resolved.version,
    assetName: resolved.assetName,
    directory,
    exePath,
    // How many cores came with it, so the row can say a RetroArch install is actually playable.
    cores,
    installedAt: new Date().toISOString(),
  }
}

/** Is this recorded install still on disk? A user may uninstall an emulator behind our back. */
function installIsPresent(record) {
  if (record === null || typeof record !== 'object') return false
  if (typeof record.exePath !== 'string' || record.exePath.length === 0) return fs.existsSync(record.directory)
  return fs.existsSync(record.exePath)
}

// --- NetShell programs ---------------------------------------------------------------------------
// A program in the family is a git checkout beside the launcher, started with the launcher's own
// Electron, so installing one is a clone rather than an archive the store unpacks. One that ships a
// native dependency also needs its modules built, which is the only npm this store ever runs.

function programDirectory(program, base) {
  return path.join(base, program.folder)
}

/** A program is installed when its own package.json is there; an empty folder proves nothing. */
function programIsInstalled(program, base) {
  try {
    return fs.statSync(path.join(programDirectory(program, base), 'package.json')).isFile()
  } catch {
    return false
  }
}

function programVersion(program, base) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(programDirectory(program, base), 'package.json'), 'utf8'))
    return typeof manifest.version === 'string' ? manifest.version : null
  } catch {
    return null
  }
}

/** Runs a step of an install with its output streamed a line at a time, for the activity log. */
function runStep(command, args, { cwd = undefined, onLine = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    // The last few lines are the useful part of a failure: npm says what it could not build, not
    // just that it stopped.
    const tail = []
    const feed = (chunk) => {
      for (const line of chunk.toString().split(/[\r\n]+/)) {
        const trimmed = line.trim()
        if (trimmed.length === 0) continue
        tail.push(trimmed.slice(0, 200))
        if (tail.length > 4) tail.shift()
        onLine(trimmed)
      }
    }
    child.stdout.on('data', feed)
    child.stderr.on('data', feed)
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${path.basename(command)} exited ${code}${tail.length > 0 ? `: ${tail.join(' | ')}` : ''}`))
    })
  })
}

/**
 * npm as this store runs it. Windows will not spawn a .cmd directly (EINVAL), so npm goes through
 * the command interpreter, which is what a terminal does with it as well.
 */
function npmInvocation(args) {
  if (process.platform === 'win32') {
    return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'npm', ...args] }
  }
  return { command: 'npm', args }
}

/**
 * Clones a program beside the launcher and, when it needs them, builds its modules.
 *
 * A clone that got that far but could not build its modules is thrown away rather than left behind:
 * the launcher decides a program exists by its package.json, so a half-installed Netscapes would
 * put a tile on the rail that cannot start. A folder that was already there is never touched.
 */
async function cloneProgram(program, { base, onProgress = () => {}, onLine = () => {} }) {
  const directory = programDirectory(program, base)
  if (programIsInstalled(program, base)) {
    throw new Error(`${program.name} is already installed at ${directory}.`)
  }

  onProgress({ phase: 'cloning', received: 0, total: 0 })
  // No --progress: git's per-object lines would flood the activity log with percentages, and the
  // window already says which step it is on.
  await runStep('git', ['clone', '--depth', '1', program.repo, directory], { onLine })

  if (program.needsModules === true) {
    onProgress({ phase: 'modules', received: 0, total: 0 })
    const npm = npmInvocation(['install', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'])
    try {
      await runStep(npm.command, npm.args, { cwd: directory, onLine })
    } catch (error) {
      await fsp.rm(directory, { recursive: true, force: true })
      throw new Error(`${program.name}: cloned, but its modules could not be built (${error.message}).`)
    }
  }

  onProgress({ phase: 'done', received: 0, total: 0 })
  return { id: program.id, directory, version: programVersion(program, base) }
}

module.exports = {
  programDirectory,
  programIsInstalled,
  programVersion,
  cloneProgram,
  GITHUB_API,
  resolveEntry,
  packageEntry,
  downloadTo,
  extractArchive,
  findExecutable,
  findCoreFolder,
  installCores,
  runElevated,
  installWithInstaller,
  installEntry,
  installIsPresent,
}
