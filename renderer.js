'use strict'

const api = window.netshellStore

const elements = {
  coreLine: document.getElementById('core-line'),
  installRoot: document.getElementById('install-root'),
  biosRoot: document.getElementById('bios-root'),
  romsRoot: document.getElementById('roms-root'),
  sevenZip: document.getElementById('sevenzip-line'),
  categories: document.getElementById('categories'),
  catalogPanel: document.getElementById('catalog-panel'),
  programsPanel: document.getElementById('programs-panel'),
  entries: document.getElementById('entries'),
  programs: document.getElementById('programs'),
  programsBase: document.getElementById('programs-base'),
  log: document.getElementById('log'),
  token: document.getElementById('token'),
}

let state = null
const progress = new Map()

// The category pressed above the lists. Every row belongs to exactly one, so the page shows one
// sort of thing at a time: there is no "All" to fall back to, and the folder settings above the
// pills stay where they are because they are not an entry.
let category = 'emulator'

function log(message, tone = 'plain') {
  const item = document.createElement('li')
  item.className = tone
  const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  item.innerHTML = '<span class="time"></span><span></span>'
  item.firstElementChild.textContent = time
  item.lastElementChild.textContent = message
  elements.log.prepend(item)
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

function progressLine(entry) {
  const job = progress.get(entry.id)
  if (job === undefined) return null

  const wrapper = document.createElement('div')
  wrapper.className = 'progress'

  const bar = document.createElement('div')
  bar.className = 'bar-fill'
  const fraction = job.total > 0 ? Math.min(job.received / job.total, 1) : 0
  bar.style.width = `${Math.round(fraction * 100)}%`

  const track = document.createElement('div')
  track.className = 'bar-track'
  track.append(bar)

  const label = document.createElement('span')
  label.className = 'hint'
  const steps = {
    starting: 'Resolving',
    cloning: 'Cloning the program',
    modules: 'Building its modules',
    // A publisher's installer that Windows considers an administrator's runs behind its own
    // permission prompt, so the row says why it is waiting instead of looking stuck at 100%.
    installing: 'Installing — Windows may ask for permission',
  }
  const bytes =
    job.total > 0 ? `${formatBytes(job.received)} of ${formatBytes(job.total)}` : formatBytes(job.received)
  label.textContent =
    steps[job.phase] !== undefined
      ? steps[job.phase]
      : job.phase === 'cores'
        ? `All cores: ${bytes}`
        : bytes

  wrapper.append(track, label)
  return wrapper
}

function entryRow(entry) {
  const item = document.createElement('li')
  item.className = 'entry'

  const name = document.createElement('div')
  name.className = 'name'
  name.textContent = entry.name

  const kind = document.createElement('span')
  kind.className = `badge ${entry.kind}`
  kind.textContent = entry.kind

  const source = document.createElement('div')
  source.className = 'detail'
  source.textContent = entry.install === null
    ? entry.source
    : `${entry.install.version} · ${entry.install.present ? entry.install.exePath : 'missing from disk'}${
        entry.install.cores > 0 ? ` · ${entry.install.cores} cores` : ''
      }`

  const actions = document.createElement('div')
  actions.className = 'row-actions'

  const busy = progress.has(entry.id)

  const install = document.createElement('button')
  install.className = 'primary'
  install.textContent = entry.install === null ? 'Install' : 'Reinstall'
  install.disabled = busy
  install.addEventListener('click', async () => {
    install.disabled = true
    log(`Installing ${entry.name}…`)
    try {
      state = await api.install(entry.id)
      log(`${entry.name} installed.`, 'good')
      render()
    } catch (error) {
      log(`${entry.name}: ${error.message}`, 'bad')
    } finally {
      install.disabled = false
    }
  })
  actions.append(install)

  if (entry.install !== null && entry.install.present) {
    if (entry.bios) {
      const wire = document.createElement('button')
      wire.className = 'ghost'
      wire.textContent = 'Wire BIOS'
      wire.addEventListener('click', async () => {
        wire.disabled = true
        try {
          const result = await api.wire(entry.id)
          log(`${result.emulator}: ${result.changes.length} files, ${result.changed} updated.`, result.changed > 0 ? 'good' : 'plain')
        } catch (error) {
          log(`${entry.name} wiring: ${error.message}`, 'bad')
        } finally {
          wire.disabled = false
        }
      })
      actions.append(wire)
    }

    const remove = document.createElement('button')
    remove.className = 'ghost'
    remove.textContent = 'Remove'
    remove.addEventListener('click', async () => {
      remove.disabled = true
      try {
        state = await api.remove(entry.id)
        log(`${entry.name} removed from ${entry.install.directory}.`)
        render()
      } catch (error) {
        log(`${entry.name}: ${error.message}`, 'bad')
      } finally {
        remove.disabled = false
      }
    })
    actions.append(remove)
  }

  item.append(name, kind, source, actions)

  const bar = progressLine(entry)
  if (bar !== null) item.append(bar)
  return item
}

// A program in the family, as opposed to an emulator: it is a checkout beside the launcher, so
// its row says where it landed rather than which version was unpacked into the emulators folder.
function programRow(program) {
  const item = document.createElement('li')
  item.className = 'entry program'

  const name = document.createElement('div')
  name.className = 'name'
  name.textContent = program.name

  const kind = document.createElement('span')
  kind.className = 'badge program'
  kind.textContent = 'app'

  const detail = document.createElement('div')
  detail.className = 'detail'
  detail.textContent = program.installed
    ? `${program.version ?? 'installed'} · ${program.directory}`
    : program.description

  const actions = document.createElement('div')
  actions.className = 'row-actions'

  const busy = progress.has(program.id)

  const install = document.createElement('button')
  install.className = 'primary'
  install.textContent = program.installed ? 'Reinstall' : 'Install'
  install.disabled = busy
  install.addEventListener('click', async () => {
    install.disabled = true
    log(`Installing ${program.name}…`)
    try {
      state = await api.installProgram(program.id)
      log(`${program.name} installed. It appears on the launcher's rail when the launcher is back in front.`, 'good')
      render()
    } catch (error) {
      log(`${program.name}: ${error.message}`, 'bad')
    } finally {
      install.disabled = false
    }
  })
  actions.append(install)

  if (program.installed) {
    const remove = document.createElement('button')
    remove.className = 'ghost'
    remove.textContent = 'Remove'
    remove.addEventListener('click', async () => {
      remove.disabled = true
      try {
        state = await api.removeProgram(program.id)
        log(
          `${program.name} removed from ${program.directory}.` +
            (program.appData ? ` The files it kept in its own app-data folder went with it.` : '') +
            ' It is in the Recycle Bin.',
        )
        render()
      } catch (error) {
        log(`${program.name}: ${error.message}`, 'bad')
      } finally {
        remove.disabled = false
      }
    })
    actions.append(remove)
  }

  item.append(name, kind, detail, actions)

  const bar = progressLine(program)
  if (bar !== null) item.append(bar)
  return item
}

function render() {
  const { settings, entries, programs, programsBase, coreVersion, sevenZip } = state

  elements.coreLine.textContent = `Core ${coreVersion} · ${entries.length} catalog entries`
  elements.installRoot.textContent = settings.installRoot
  elements.biosRoot.textContent = settings.biosRoot
  elements.romsRoot.textContent = settings.romsRoot
  elements.sevenZip.textContent = sevenZip === null
    ? '7zr.exe: not installed — .7z builds need the 7-Zip entry before they can be unpacked'
    : `7zr.exe: ${sevenZip}`

  const shown = {
    programs: category === 'program' ? programs : [],
    entries: entries.filter((entry) => entry.kind === category),
  }

  const counts = {
    program: programs.length,
    emulator: entries.filter((entry) => entry.kind === 'emulator').length,
    tool: entries.filter((entry) => entry.kind === 'tool').length,
  }
  for (const button of elements.categories.querySelectorAll('.category')) {
    button.setAttribute('aria-pressed', String(button.dataset.category === category))
    button.querySelector('.count').textContent = String(counts[button.dataset.category] ?? 0)
  }

  // A panel with nothing in the pressed category goes away rather than standing there empty.
  elements.catalogPanel.hidden = shown.entries.length === 0
  elements.programsPanel.hidden = shown.programs.length === 0

  elements.entries.replaceChildren()
  for (const entry of shown.entries) elements.entries.append(entryRow(entry))

  elements.programsBase.textContent = `Programs folder: ${programsBase}`
  elements.programs.replaceChildren()
  for (const program of shown.programs) elements.programs.append(programRow(program))
}

async function refresh() {
  try {
    state = await api.state()
    render()
  } catch (error) {
    log(`Refresh failed: ${error.message}`, 'bad')
  }
}

api.onProgress((payload) => {
  // A clone narrates its own steps; those lines belong in the activity log, not on a progress bar.
  if (payload.phase === 'log') {
    log(payload.line)
    return
  }

  progress.set(payload.id, payload)
  if (state !== null) render()
  if (payload.phase === 'done') {
    progress.delete(payload.id)
    if (payload.program !== true) log(`${payload.id} unpacked.`, 'good')
  }
})

document.getElementById('rescan').addEventListener('click', refresh)

// Clicking a category only narrows what is on screen; the rows, their buttons and the order they are
// reached in stay exactly as they were.
for (const button of elements.categories.querySelectorAll('.category')) {
  button.addEventListener('click', () => {
    category = button.dataset.category
    if (state !== null) render()
  })
}

for (const button of document.querySelectorAll('[data-pick]')) {
  button.addEventListener('click', async () => {
    state = await api.pickRoot(button.dataset.pick)
    render()
  })
}

document.getElementById('token-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  state = await api.setToken(elements.token.value)
  elements.token.value = ''
  log(state.settings.githubToken ? 'GitHub token saved.' : 'GitHub token cleared.')
})

refresh()

// --- The family accent ---------------------------------------------------------------------------
// One colour, six shades, read from NetShell's Settings → Theme. Polled rather than pushed, because
// this program has no channel back to the shell: cheap, and it picks a change up within a few
// seconds without a restart.

const ACCENT_FALLBACK = '#f2f2f2'

function shadeParts(hex) {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ''))
  return match ? [parseInt(match[1], 16), parseInt(match[2], 16), parseInt(match[3], 16)] : null
}

function toHex(channels) {
  return '#' + channels.map((value) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0')).join('')
}

function mixTo(target, amount) {
  const channels = shadeParts(currentAccent) || [242, 242, 242]
  const towards = target === 'white' ? 255 : 0
  return toHex(channels.map((value) => value + (towards - value) * amount))
}

let currentAccent = ACCENT_FALLBACK

function applyAccent(accent) {
  const channels = shadeParts(accent)
  if (!channels) return
  currentAccent = accent
  const root = document.documentElement.style
  const luminance = (0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]) / 255
  root.setProperty('--accent', accent)
  root.setProperty('--accent-ink', luminance > 0.55 ? '#0a0a0a' : '#f5f5f5')
  root.setProperty('--shade-100', mixTo('white', 0.82))
  root.setProperty('--shade-200', mixTo('white', 0.62))
  root.setProperty('--shade-300', mixTo('white', 0.36))
  root.setProperty('--shade-400', accent)
  root.setProperty('--shade-500', mixTo('black', 0.3))
  root.setProperty('--shade-600', mixTo('black', 0.55))
}

async function syncShellAccent() {
  const bridge = window.netshellStore
  if (!bridge || typeof bridge.accent !== 'function') return
  try {
    const accent = await bridge.accent()
    if (accent && accent !== currentAccent) applyAccent(accent)
  } catch {
    // the window keeps the accent it already has
  }
}

syncShellAccent()
setInterval(syncShellAccent, 4000)
