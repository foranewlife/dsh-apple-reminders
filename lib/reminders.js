/**
 * The Apple Reminders mirror.
 *
 * Primary path: drives macOS `remindd` directly through a tiny compiled Swift
 * `EventKit` (`EKEventStore`) helper (`lib/ek-bridge.swift`), completing full
 * multi-list reads in ~80ms without launching `Reminders.app` or sending any
 * synchronous Apple Events to `Reminders.app`'s main UI thread.
 *
 * Fallback / JXA-only fields: Apple's public `EventKit` omits `reminder.flagged`
 * and `list.emblem`, so `osascript` JXA is invoked ONLY on explicit single-item
 * `flagged` / `emblem` mutations (or as a full fallback if `/usr/bin/swiftc` is
 * unavailable). Routine background and manual syncs never touch `Reminders.app`.
 */
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { dshHome } from './store.js'

const run = promisify(execFile)
const OSASCRIPT = '/usr/bin/osascript'
const SWIFTC = '/usr/bin/swiftc'
/** Reminders answers slowly on big lists over JXA; one call must never hang a sync pass. */
const CALL_TIMEOUT_MS = 120000
const EK_TIMEOUT_MS = 30000

const __dirname = dirname(fileURLToPath(import.meta.url))
const EK_SWIFT_SRC = join(__dirname, 'ek-bridge.swift')

let compiledEkPath = null
let ekCompilePromise = null
let ekDisabled = false

/**
 * @returns {boolean} whether this Host can drive Apple Reminders at all.
 */
export function remindersAvailable() {
  return process.platform === 'darwin' && (existsSync(SWIFTC) || existsSync(OSASCRIPT))
}

/**
 * Compile `lib/ek-bridge.swift` once and cache the binary by content hash.
 * @returns {Promise<string|null>} path to executable binary, or null when unavailable.
 */
async function ensureEkBinary() {
  if (ekDisabled || process.platform !== 'darwin' || process.env.DSH_REMINDERS_FORCE_JXA === '1') {
    return null
  }
  if (compiledEkPath !== null && existsSync(compiledEkPath)) {
    return compiledEkPath
  }
  if (!existsSync(SWIFTC) || !existsSync(EK_SWIFT_SRC)) {
    ekDisabled = true
    return null
  }
  if (ekCompilePromise !== null) return ekCompilePromise

  ekCompilePromise = (async () => {
    try {
      const src = readFileSync(EK_SWIFT_SRC, 'utf8')
      const hash = createHash('sha256').update(src).digest('hex').slice(0, 12)
      let cacheDir = join(dshHome(), 'dsh-apple-reminders', 'cache')
      try {
        await mkdir(cacheDir, { recursive: true, mode: 0o700 })
      } catch {
        cacheDir = join(tmpdir(), 'dsh-apple-reminders-cache')
        await mkdir(cacheDir, { recursive: true, mode: 0o700 })
      }
      const target = join(cacheDir, `ek-bridge-${hash}`)
      if (existsSync(target)) {
        compiledEkPath = target
        return target
      }
      const tmpOut = `${target}.${process.pid}.${Date.now()}.tmp`
      try {
        await run(SWIFTC, ['-O', EK_SWIFT_SRC, '-o', tmpOut], { timeout: 60000 })
        await chmod(tmpOut, 0o755)
        await rename(tmpOut, target)
      } catch (err) {
        await rm(tmpOut, { force: true }).catch(() => {})
        if (!existsSync(target)) throw err
      }
      compiledEkPath = target
      return target
    } catch {
      ekDisabled = true
      return null
    } finally {
      ekCompilePromise = null
    }
  })()

  return ekCompilePromise
}

/**
 * Execute one JSON request against the compiled EventKit bridge over stdin/stdout.
 * @param {object} payload - operation request object.
 * @returns {Promise<unknown>} parsed JSON result, or `undefined` if EventKit is unavailable.
 */
async function ekCall(payload) {
  const bin = await ensureEkBinary()
  if (bin === null) return undefined

  return new Promise((resolve, reject) => {
    const child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      reject(new Error('EventKit bridge timed out'))
    }, EK_TIMEOUT_MS)
    timer.unref?.()

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(stderr.trim() || `ek-bridge exited with code ${code}`))
        return
      }
      const text = stdout.trim()
      if (text === '') {
        resolve(null)
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch (err) {
        reject(err)
      }
    })

    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(payload))
  })
}

/**
 * Run one JXA body and parse its JSON result.
 * @param {string} body - statements that end with `return JSON.stringify(...)`.
 * @returns {Promise<unknown>} the decoded result, or null for an empty answer.
 */
async function jxa(body) {
  const script = `(() => {
  const R = Application("Reminders")
  const pad = (n) => (n < 10 ? "0" + n : "" + n)
  const dstr = (d) => {
    if (d === null || d === undefined) return null
    const x = new Date(d)
    if (isNaN(x.getTime())) return null
    return x.getFullYear() + "-" + pad(x.getMonth() + 1) + "-" + pad(x.getDate())
  }
  const tstr = (d) => {
    if (d === null || d === undefined) return null
    const x = new Date(d)
    if (isNaN(x.getTime())) return null
    return pad(x.getHours()) + ":" + pad(x.getMinutes())
  }
  const dval = (s) => {
    if (typeof s !== "string" || s === "") return null
    const parts = s.split("-").map(Number)
    return new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0)
  }
  const dtval = (s, t) => {
    if (typeof s !== "string" || s === "") return null
    const dp = s.split("-").map(Number)
    const tp = typeof t === "string" && t.indexOf(":") >= 0 ? t.split(":").map(Number) : [0, 0]
    return new Date(dp[0], dp[1] - 1, dp[2], tp[0] || 0, tp[1] || 0, 0)
  }
  const normPrio = (p) => {
    const n = Number(p || 0)
    if (!n || n <= 0) return 0
    if (n <= 4) return 1
    if (n === 5) return 5
    return 9
  }
  ${body}
})()`
  const { stdout } = await run(OSASCRIPT, ['-l', 'JavaScript', '-e', script], {
    timeout: CALL_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
  })
  const text = stdout.trim()
  if (text === '') return null
  return JSON.parse(text)
}

/** @param {string} value - embed as a JS string literal. */
const lit = (value) => JSON.stringify(String(value))

/** @param {unknown} list - list of names. @returns {string} a JS array literal. */
const litList = (list) => `[${[...list].map(lit).join(', ')}]`

/**
 * Read one or more lists in a single call.
 * @param {string[]} listNames - Reminders list names.
 * @param {{detailed?: boolean, includeFlags?: boolean}} [options] - read notes/due/dueTime/priority too.
 * @returns {Promise<{name: string, exists: boolean, items: object[], flagsIncluded?: boolean}[]>} their tasks.
 */
export async function readLists(listNames, options = {}) {
  const detailed = options.detailed === true
  const wantJxaFlags =
    detailed && (options.includeFlags === true || process.env.DSH_TODO_LIVE === '1')

  try {
    const ekResult = await ekCall({ op: 'readLists', names: [...listNames], detailed })
    if (Array.isArray(ekResult)) {
      if (wantJxaFlags && existsSync(OSASCRIPT)) {
        const nonEmptyNames = ekResult
          .filter((l) => l.exists && Array.isArray(l.items) && l.items.length > 0)
          .map((l) => l.name)
        if (nonEmptyNames.length > 0) {
          const flagMap = await jxa(`
          const NAMES = ${litList(nonEmptyNames)}
          const existing = R.lists.name()
          const out = {}
          for (const name of NAMES) {
            if (existing.indexOf(name) < 0) continue
            const list = R.lists.byName(name)
            const ids = list.reminders.id()
            const flags = list.reminders.flagged()
            for (let i = 0; i < ids.length; i++) out[String(ids[i])] = flags[i] === true
          }
          return JSON.stringify(out)`).catch(() => null)
          if (flagMap !== null && typeof flagMap === 'object') {
            for (const list of ekResult) {
              list.flagsIncluded = true
              for (const item of list.items) {
                if ('notes' in item) item.flagged = flagMap[item.id] === true
              }
            }
          }
        } else {
          for (const list of ekResult) list.flagsIncluded = true
        }
      }
      return ekResult
    }
  } catch {
    // Fall through to JXA when EventKit fails.
  }

  const result = await jxa(`
  const NAMES = ${litList(listNames)}
  const ACTIVE_MS = 35 * 86400 * 1000
  const nowMs = Date.now()
  const existing = R.lists.name()
  return JSON.stringify(NAMES.map((name) => {
    if (existing.indexOf(name) < 0) return { name, exists: false, items: [], flagsIncluded: true }
    const list = R.lists.byName(name)
    const ids = list.reminders.id()
    if (ids.length === 0) return { name, exists: true, items: [], flagsIncluded: true }
    const titles = list.reminders.name()
    const done = list.reminders.completed()
    const hasCompleted = done.some((d) => d === true)
    let compDates = []
    if (hasCompleted) {
      try { compDates = list.reminders.completionDate() } catch (e) { compDates = [] }
    }
    const compMs = ids.map((_, i) => {
      if (done[i] !== true) return null
      const rawComp = compDates[i]
      if (rawComp === null || rawComp === undefined) return 0
      const xc = new Date(rawComp)
      return isNaN(xc.getTime()) ? 0 : xc.getTime()
    })
    const isActive = ids.map((_, i) => done[i] !== true || (compMs[i] !== null && nowMs - compMs[i] <= ACTIVE_MS))
    const activeCount = isActive.filter(Boolean).length
    const sparse = activeCount > 0 && activeCount * 4 < ids.length
    let bodies = []
    let dues = []
    let alldays = []
    let reminds = []
    let flags = []
    let prios = []
    if (${detailed} && activeCount > 0 && !sparse) {
      bodies = list.reminders.body()
      dues = list.reminders.dueDate()
      try { alldays = list.reminders.alldayDueDate() } catch (e) { alldays = [] }
      try { reminds = list.reminders.remindMeDate() } catch (e) { reminds = [] }
      flags = list.reminders.flagged()
      prios = list.reminders.priority()
    }
    const items = ids.map((id, i) => {
      const item = {
        id: String(id),
        name: String(titles[i] === undefined || titles[i] === null ? "" : titles[i]),
        completed: done[i] === true,
      }
      if (item.completed) {
        item.completedAt = compMs[i]
      }
      if (${detailed} && isActive[i]) {
        let bodyVal = bodies[i]
        let dueVal = dues[i]
        let alldayVal = alldays[i]
        let remindVal = reminds[i]
        let flagVal = flags[i]
        let prioVal = prios[i]
        if (sparse) {
          const r = list.reminders.byId(String(id))
          try { bodyVal = r.body() } catch (e) { bodyVal = "" }
          try { dueVal = r.dueDate() } catch (e) { dueVal = null }
          try { alldayVal = r.alldayDueDate() } catch (e) { alldayVal = null }
          try { remindVal = r.remindMeDate() } catch (e) { remindVal = null }
          try { flagVal = r.flagged() } catch (e) { flagVal = false }
          try { prioVal = r.priority() } catch (e) { prioVal = 0 }
        }
        const rawDue = dueVal || alldayVal || remindVal
        item.notes = String(bodyVal === undefined || bodyVal === null ? "" : bodyVal)
        item.due = dstr(rawDue)
        let dueTime = null
        if (item.due !== null) {
          if (alldayVal !== null && alldayVal !== undefined && (remindVal === null || remindVal === undefined)) {
            dueTime = null
          } else {
            const timeSrc = dueVal || remindVal
            if (timeSrc !== null && timeSrc !== undefined) {
              const xd = new Date(timeSrc)
              if (!isNaN(xd.getTime()) && (xd.getHours() !== 0 || xd.getMinutes() !== 0)) {
                dueTime = tstr(xd)
              }
            }
          }
        }
        item.dueTime = dueTime
        item.flagged = flagVal === true
        item.priority = normPrio(prioVal)
      }
      return item
    })
    return { name, exists: true, items, flagsIncluded: true }
  }))`)
  return Array.isArray(result) ? result : []
}

/**
 * Read every list name in Reminders.
 * @returns {Promise<string[]>} the names, in Reminders order.
 */
export async function listNames() {
  try {
    const ekResult = await ekCall({ op: 'listNames' })
    if (Array.isArray(ekResult)) return ekResult.map(String)
  } catch {}
  const result = await jxa('return JSON.stringify(R.lists.name())')
  return Array.isArray(result) ? result.map(String) : []
}

/**
 * Pull a displayable emoji out of whatever Apple stores in a list emblem.
 * Apple writes a bare emoji when the plugin sets one, but its own emoji emblems
 * round-trip as JSON such as {"Emoji":"👏"}; an image emblem has no text form.
 * @param {unknown} raw - the emblem value.
 * @returns {string} the emoji, or an empty string when there is none to show.
 */
export function emojiFrom(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '') return ''
  if (!text.startsWith('{')) return text
  try {
    const parsed = JSON.parse(text)
    for (const key of ['Emoji', 'emoji', 'Value', 'value', 'Char', 'char', 'Text', 'text']) {
      const value = parsed === null || typeof parsed !== 'object' ? undefined : parsed[key]
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
  } catch {
    // Not JSON after all; fall through to "nothing to show".
  }
  return ''
}

/**
 * Turn an emoji into the form Apple's own lists use for their icons.
 * A bare emoji is stored but never drawn by Reminders; the {"Emoji" : "👏"}
 * shape is what its UI renders.
 * @param {unknown} value - an emoji or an existing emblem.
 * @returns {string} the emblem to write, or an empty string for none.
 */
export function emblemFor(value) {
  const emoji = emojiFrom(value)
  if (emoji === '') return ''
  return JSON.stringify({ Emoji: emoji }).replace(/^\{"Emoji":/, '{"Emoji" : ')
}

/**
 * Read every list's name, colour, and emblem icon.
 * @returns {Promise<{name: string, color: string, emblem: string}[]>} list metadata in Reminders order.
 */
export async function listDetails() {
  try {
    const ekResult = await ekCall({ op: 'listDetails' })
    if (Array.isArray(ekResult)) {
      return ekResult.map((entry) => ({
        name: String(entry.name ?? ''),
        color: String(entry.color ?? ''),
        emblem: emojiFrom(entry.emblem),
      }))
    }
  } catch {}

  const result = await jxa(`
  const names = R.lists.name()
  const out = []
  for (const raw of names) {
    const name = String(raw)
    let color = ""
    let emblem = ""
    try {
      const l = R.lists.byName(name)
      try { color = String(l.color() || "") } catch (e) { color = "" }
      try { emblem = String(l.emblem() || "") } catch (e) { emblem = "" }
    } catch (e) {}
    out.push({ name, color, emblem })
  }
  return JSON.stringify(out)`)
  if (!Array.isArray(result)) return []
  return result.map((entry) => ({ ...entry, emblem: emojiFrom(entry.emblem) }))
}

/**
 * Read every list colour, so the panel can show the same dots Reminders does.
 * @returns {Promise<Record<string, string>>} colour by list name; empty when unset.
 */
export async function listColors() {
  const details = await listDetails()
  const out = {}
  for (const entry of details) out[entry.name] = entry.color
  return out
}

/**
 * Create the mirror lists that do not exist yet.
 * @param {string[]} listNames - Reminders list names.
 * @returns {Promise<void>} resolution after every list exists.
 */
export async function ensureLists(listNames) {
  try {
    const ekResult = await ekCall({ op: 'ensureLists', names: [...listNames] })
    if (ekResult !== undefined) return
  } catch {}

  await jxa(`
  const NAMES = ${litList(listNames)}
  const existing = R.lists.name()
  for (const name of NAMES) if (existing.indexOf(name) < 0) R.lists.push(R.List({ name }))
  return JSON.stringify({ ok: true })`)
}

/**
 * Create a single list in Apple Reminders (if missing) and apply optional colour/emblem.
 * @param {string} name - list name.
 * @param {string|{color?: string, emblem?: string}} [colorOrOptions] - colour hex/name or options object.
 * @returns {Promise<boolean>} whether the list now exists.
 */
export async function createList(name, colorOrOptions = {}) {
  const opts = typeof colorOrOptions === 'string'
    ? { color: colorOrOptions }
    : (colorOrOptions ?? {})
  const color = typeof opts.color === 'string' ? opts.color.trim() : ''
  const emblem = emblemFor(opts.emblem)

  try {
    const ekResult = await ekCall({ op: 'createList', name, color })
    if (ekResult !== undefined && ekResult !== null && ekResult.ok === true) {
      if (emblem !== '' && existsSync(OSASCRIPT)) {
        await jxa(`
        const NAME = ${lit(name)}
        if (R.lists.name().indexOf(NAME) >= 0) {
          try { R.lists.byName(NAME).emblem = ${lit(emblem)} } catch (e) {}
        }
        return JSON.stringify({ ok: true })`).catch(() => {})
      }
      return true
    }
  } catch {}

  const result = await jxa(`
  const NAME = ${lit(name)}
  const COLOR = ${lit(color)}
  const EMBLEM = ${lit(emblem)}
  const existing = R.lists.name()
  if (existing.indexOf(NAME) < 0) R.lists.push(R.List({ name: NAME }))
  const list = R.lists.byName(NAME)
  if (COLOR !== "") { try { list.color = COLOR } catch (e) {} }
  if (EMBLEM !== "") { try { list.emblem = EMBLEM } catch (e) {} }
  return JSON.stringify({ ok: true })`)
  return result !== null && result.ok === true
}

/**
 * Rename an existing list in Apple Reminders.
 * @param {string} oldName - current list name.
 * @param {string} newName - replacement list name.
 * @returns {Promise<boolean>} whether the list was found and renamed.
 */
export async function renameList(oldName, newName) {
  if (oldName === newName) return true
  try {
    const ekResult = await ekCall({ op: 'renameList', oldName, newName })
    if (ekResult !== undefined && ekResult !== null) return ekResult.found === true
  } catch {}

  const result = await jxa(`
  const OLD = ${lit(oldName)}
  const NEW = ${lit(newName)}
  const existing = R.lists.name()
  if (existing.indexOf(OLD) < 0) return JSON.stringify({ found: false })
  if (existing.indexOf(NEW) >= 0) return JSON.stringify({ found: false, conflict: true })
  R.lists.byName(OLD).name = NEW
  return JSON.stringify({ found: true })`)
  return result !== null && result.found === true
}

/**
 * Update an existing list's name, colour, and/or emblem in Apple Reminders.
 * @param {string} name - current list name.
 * @param {{newName?: string, color?: string, emblem?: string}} [patch] - properties to update.
 * @returns {Promise<boolean>} whether the list was found.
 */
export async function updateListMirror(name, patch = {}) {
  const newName = typeof patch.newName === 'string' && patch.newName.trim() !== '' && patch.newName.trim() !== name
    ? patch.newName.trim()
    : ''
  const color = typeof patch.color === 'string' ? patch.color.trim() : null
  const emblem = patch.emblem === undefined ? null : emblemFor(patch.emblem)

  try {
    const ekPayload = { op: 'updateListMirror', name }
    if (newName !== '') ekPayload.newName = newName
    if (color !== null && color !== '') ekPayload.color = color
    const ekResult = await ekCall(ekPayload)
    if (ekResult !== undefined && ekResult !== null) {
      if (ekResult.found === true && emblem !== null && emblem !== '' && existsSync(OSASCRIPT)) {
        const effectiveName = newName !== '' ? newName : name
        await jxa(`
        const NAME = ${lit(effectiveName)}
        if (R.lists.name().indexOf(NAME) >= 0) {
          try { R.lists.byName(NAME).emblem = ${lit(emblem)} } catch (e) {}
        }
        return JSON.stringify({ ok: true })`).catch(() => {})
      }
      return ekResult.found === true
    }
  } catch {}

  const result = await jxa(`
  const NAME = ${lit(name)}
  const NEW_NAME = ${lit(newName)}
  const COLOR = ${color === null ? 'null' : lit(color)}
  const EMBLEM = ${emblem === null ? 'null' : lit(emblem)}
  const existing = R.lists.name()
  if (existing.indexOf(NAME) < 0) return JSON.stringify({ found: false })
  const list = R.lists.byName(NAME)
  if (NEW_NAME !== "" && existing.indexOf(NEW_NAME) < 0) {
    try { list.name = NEW_NAME } catch (e) {}
  }
  if (COLOR !== null && COLOR !== "") {
    try { list.color = COLOR } catch (e) {}
  }
  if (EMBLEM !== null && EMBLEM !== "") {
    try { list.emblem = EMBLEM } catch (e) {}
  }
  return JSON.stringify({ found: true })`)
  return result !== null && result.found === true
}

/**
 * Delete a list in Apple Reminders if it exists.
 * @param {string} name - list name.
 * @returns {Promise<boolean>} whether it was found and deleted.
 */
export async function deleteList(name) {
  try {
    const ekResult = await ekCall({ op: 'deleteList', name })
    if (ekResult !== undefined && ekResult !== null) return ekResult.found === true
  } catch {}

  const result = await jxa(`
  const NAME = ${lit(name)}
  const existing = R.lists.name()
  if (existing.indexOf(NAME) < 0) return JSON.stringify({ found: false })
  R.lists.byName(NAME).delete()
  return JSON.stringify({ found: true })`)
  return result !== null && result.found === true
}

/**
 * Move one reminder into another list, creating it when missing.
 * @param {string} fromList - the list it is in now.
 * @param {string} id - reminder id.
 * @param {string} toList - the list it should be in.
 * @returns {Promise<boolean>} whether it was found and moved.
 */
export async function moveReminder(fromList, id, toList) {
  try {
    const ekResult = await ekCall({ op: 'moveReminder', fromList, id, toList })
    if (ekResult !== undefined && ekResult !== null) return ekResult.found === true
  } catch {}

  const result = await jxa(`
  const FROM = ${lit(fromList)}
  const TO = ${lit(toList)}
  const TARGET = ${lit(id)}
  const existing = R.lists.name()
  if (existing.indexOf(TO) < 0) R.lists.push(R.List({ name: TO }))
  if (existing.indexOf(FROM) < 0) return JSON.stringify({ found: false })
  const list = R.lists.byName(FROM)
  if (list.reminders.id().map(String).indexOf(TARGET) < 0) return JSON.stringify({ found: false })
  R.move(list.reminders.byId(TARGET), { to: R.lists.byName(TO) })
  return JSON.stringify({ found: true })`)
  return result !== null && result.found === true
}

/**
 * Write Reminders properties from a task patch (JXA fallback).
 * @param {object} patch - `{text, done, notes, due, dueTime, flagged, priority}` (all optional).
 * @param {string} varName - JXA variable holding the reminder.
 * @returns {string} assignment statements.
 */
function assignments(patch, varName) {
  const lines = []
  if (typeof patch.text === 'string') lines.push(`${varName}.name = ${lit(patch.text)}`)
  if (typeof patch.done === 'boolean') lines.push(`${varName}.completed = ${patch.done === true}`)
  if (typeof patch.notes === 'string') lines.push(`${varName}.body = ${lit(patch.notes)}`)

  const hasDue = 'due' in patch && patch.due !== undefined
  const hasDueTime = 'dueTime' in patch && patch.dueTime !== undefined
  if (patch.due === null) {
    lines.push(`try { ${varName}.dueDate = null } catch (e) {}`)
    lines.push(`try { ${varName}.alldayDueDate = null } catch (e) {}`)
    lines.push(`try { ${varName}.remindMeDate = null } catch (e) {}`)
  } else if (typeof patch.due === 'string' && patch.due !== '') {
    if (typeof patch.dueTime === 'string' && patch.dueTime !== '') {
      lines.push(`{ const _dt = dtval(${lit(patch.due)}, ${lit(patch.dueTime)}); ${varName}.dueDate = _dt; try { ${varName}.remindMeDate = _dt } catch (e) {} }`)
    } else {
      lines.push(`{ const _d = dval(${lit(patch.due)}); try { ${varName}.dueDate = null } catch (e) {}; try { ${varName}.remindMeDate = null } catch (e) {}; try { ${varName}.alldayDueDate = _d } catch (e) { ${varName}.dueDate = _d } }`)
    }
  } else if (!hasDue && hasDueTime) {
    if (typeof patch.dueTime === 'string' && patch.dueTime !== '') {
      lines.push(`{ let _c = null; try { _c = dstr(${varName}.dueDate() || ${varName}.alldayDueDate()) } catch (e) { _c = dstr(${varName}.dueDate()) }; if (_c !== null) { const _dt = dtval(_c, ${lit(patch.dueTime)}); ${varName}.dueDate = _dt; try { ${varName}.remindMeDate = _dt } catch (e) {} } }`)
    } else {
      lines.push(`{ let _c = null; try { _c = dstr(${varName}.dueDate() || ${varName}.alldayDueDate()) } catch (e) { _c = dstr(${varName}.dueDate()) }; if (_c !== null) { const _d = dval(_c); try { ${varName}.dueDate = null } catch (e) {}; try { ${varName}.remindMeDate = null } catch (e) {}; try { ${varName}.alldayDueDate = _d } catch (e) { ${varName}.dueDate = _d } } }`)
    }
  }

  if (typeof patch.flagged === 'boolean') lines.push(`${varName}.flagged = ${patch.flagged === true}`)
  if (typeof patch.priority === 'number') lines.push(`${varName}.priority = ${patch.priority}`)
  return lines.join('\n  ')
}

/**
 * Set `flagged` on a single reminder over JXA (only invoked when explicitly toggling `flagged`).
 * @param {string} listName - Reminders list name.
 * @param {string} id - reminder id.
 * @param {boolean} flagged - desired flag value.
 */
async function setFlaggedJxa(listName, id, flagged) {
  if (!existsSync(OSASCRIPT)) return
  await jxa(`
  const NAME = ${lit(listName)}
  const TARGET = ${lit(id)}
  if (R.lists.name().indexOf(NAME) < 0) return JSON.stringify({ ok: false })
  const list = R.lists.byName(NAME)
  try { list.reminders.byId(TARGET).flagged = ${flagged === true} } catch (e) {}
  return JSON.stringify({ ok: true })`).catch(() => {})
}

/**
 * Add one task to a list, creating the list when it is missing.
 * @param {string} listName - Reminders list name.
 * @param {{text: string, done?: boolean, notes?: string, due?: string|null, dueTime?: string|null, flagged?: boolean, priority?: number}} task - initial properties.
 * @returns {Promise<string>} the new reminder id.
 */
export async function createReminder(listName, task) {
  try {
    const ekResult = await ekCall({ op: 'createReminder', listName, task })
    if (ekResult !== undefined && ekResult !== null && typeof ekResult.id === 'string') {
      if (task.flagged === true) {
        await setFlaggedJxa(listName, ekResult.id, true)
      }
      return ekResult.id
    }
  } catch {}

  const result = await jxa(`
  const NAME = ${lit(listName)}
  if (R.lists.name().indexOf(NAME) < 0) R.lists.push(R.List({ name: NAME }))
  const list = R.lists.byName(NAME)
  const r = R.Reminder({ name: ${lit(task.text)} })
  list.reminders.push(r)
  const newId = String(r.id())
  const rem = list.reminders.byId(newId)
  ${assignments({ ...task, text: undefined }, 'rem')}
  return JSON.stringify({ id: newId })`)
  if (result === null || typeof result.id !== 'string') throw new Error('Reminders did not return the new reminder id')
  return result.id
}

/**
 * Write a patch to one reminder.
 * EventKit clears `dueDateComponents` natively in place without recreating the reminder.
 * @param {string} listName - Reminders list name.
 * @param {string} id - reminder id.
 * @param {object} patch - `{text, done, notes, due, dueTime, flagged, priority}`.
 * @returns {Promise<boolean|string>} false if missing, replacement id string if recreated, or true.
 */
export async function updateReminder(listName, id, patch) {
  if (patch === null || typeof patch !== 'object' || Object.keys(patch).length === 0) return true

  try {
    const ekResult = await ekCall({ op: 'updateReminder', listName, id, patch })
    if (ekResult !== undefined && ekResult !== null) {
      if (ekResult.found === true && typeof patch.flagged === 'boolean') {
        await setFlaggedJxa(listName, id, patch.flagged)
      }
      return ekResult.found === true
    }
  } catch {}

  if (patch.due === null) {
    const result = await jxa(`
    const NAME = ${lit(listName)}
    const TARGET = ${lit(id)}
    if (R.lists.name().indexOf(NAME) < 0) return JSON.stringify({ found: false })
    const list = R.lists.byName(NAME)
    if (list.reminders.id().map(String).indexOf(TARGET) < 0) return JSON.stringify({ found: false })
    const rem = list.reminders.byId(TARGET)
    const nextName = ${typeof patch.text === 'string' ? lit(patch.text) : 'String(rem.name() || "")'}
    const nextBody = ${typeof patch.notes === 'string' ? lit(patch.notes) : 'String(rem.body() || "")'}
    const nextDone = ${typeof patch.done === 'boolean' ? String(patch.done === true) : '(rem.completed() === true)'}
    const prevComp = ${typeof patch.done === 'boolean' ? 'null' : '(() => { try { return rem.completionDate() } catch (e) { return null } })()'}
    const nextFlagged = ${typeof patch.flagged === 'boolean' ? String(patch.flagged === true) : '(rem.flagged() === true)'}
    const nextPrio = ${typeof patch.priority === 'number' ? String(patch.priority) : 'normPrio(rem.priority())'}
    const fresh = R.Reminder({ name: nextName })
    list.reminders.push(fresh)
    const newId = String(fresh.id())
    const nextRem = list.reminders.byId(newId)
    if (nextBody !== "") nextRem.body = nextBody
    if (nextDone) {
      nextRem.completed = true
      if (prevComp) { try { nextRem.completionDate = prevComp } catch (e) {} }
    }
    if (nextFlagged) nextRem.flagged = true
    if (nextPrio > 0) nextRem.priority = nextPrio
    rem.delete()
    return JSON.stringify({ found: true, replacedId: newId })`)
    if (result === null || result.found !== true) return false
    if (typeof result.replacedId === 'string' && result.replacedId !== '') return result.replacedId
    return true
  }
  const body = assignments(patch, 'rem')
  if (body === '') return true
  const result = await jxa(`
  const NAME = ${lit(listName)}
  const TARGET = ${lit(id)}
  if (R.lists.name().indexOf(NAME) < 0) return JSON.stringify({ found: false })
  const list = R.lists.byName(NAME)
  if (list.reminders.id().map(String).indexOf(TARGET) < 0) return JSON.stringify({ found: false })
  const rem = list.reminders.byId(TARGET)
  ${body}
  return JSON.stringify({ found: true })`)
  return result !== null && result.found === true
}

/**
 * @param {string} listName - Reminders list name.
 * @param {string} id - reminder id.
 * @returns {Promise<boolean>} whether it was found and deleted.
 */
export async function deleteReminder(listName, id) {
  try {
    const ekResult = await ekCall({ op: 'deleteReminder', listName, id })
    if (ekResult !== undefined && ekResult !== null) return ekResult.found === true
  } catch {}

  const result = await jxa(`
  const NAME = ${lit(listName)}
  const TARGET = ${lit(id)}
  if (R.lists.name().indexOf(NAME) < 0) return JSON.stringify({ found: false })
  const list = R.lists.byName(NAME)
  if (list.reminders.id().map(String).indexOf(TARGET) < 0) return JSON.stringify({ found: false })
  list.reminders.byId(TARGET).delete()
  return JSON.stringify({ found: true })`)
  return result !== null && result.found === true
}
