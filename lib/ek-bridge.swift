import CoreGraphics
import EventKit
import Foundation

// Native EventKit JSON bridge for dsh-apple-reminders.
// Talks directly to `remindd` via EKEventStore (~30-100ms) without launching
// Reminders.app or blocking Reminders.app's main UI thread with Apple Events.

struct BridgeError: Error, CustomStringConvertible {
  let description: String
  init(_ msg: String) { self.description = msg }
}

func stripScheme(_ rawId: String) -> String {
  let prefix = "x-apple-reminder://"
  if rawId.hasPrefix(prefix) {
    return String(rawId.dropFirst(prefix.count))
  }
  return rawId
}

func withScheme(_ uuid: String) -> String {
  if uuid.hasPrefix("x-apple-reminder://") { return uuid }
  return "x-apple-reminder://" + uuid
}

func normPrio(_ p: Int) -> Int {
  if p <= 0 { return 0 }
  if p <= 4 { return 1 }
  if p == 5 { return 5 }
  return 9
}

func cgColorToHex(_ cgColor: CGColor?) -> String {
  guard let raw = cgColor,
        let srgb = CGColorSpace(name: CGColorSpace.sRGB),
        let converted = raw.converted(to: srgb, intent: .defaultIntent, options: nil),
        let comps = converted.components,
        comps.count >= 3
  else {
    return ""
  }
  let r = max(0, min(255, Int(round(comps[0] * 255.0))))
  let g = max(0, min(255, Int(round(comps[1] * 255.0))))
  let b = max(0, min(255, Int(round(comps[2] * 255.0))))
  return String(format: "#%02X%02X%02X", r, g, b)
}

func hexToCGColor(_ raw: String) -> CGColor? {
  var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  if s.hasPrefix("#") { s.removeFirst() }
  if s.count == 3 {
    let chars = Array(s)
    s = String([chars[0], chars[0], chars[1], chars[1], chars[2], chars[2]])
  }
  guard s.count == 6, let val = UInt32(s, radix: 16) else { return nil }
  let r = CGFloat((val >> 16) & 0xFF) / 255.0
  let g = CGFloat((val >> 8) & 0xFF) / 255.0
  let b = CGFloat(val & 0xFF) / 255.0
  return CGColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
}

func parseDueComponents(_ due: String, _ dueTime: String?) -> (DateComponents, Date?)? {
  let dp = due.split(separator: "-").compactMap { Int($0) }
  guard dp.count == 3 else { return nil }
  var comps = DateComponents()
  comps.calendar = Calendar.current
  comps.timeZone = TimeZone.current
  comps.year = dp[0]
  comps.month = dp[1]
  comps.day = dp[2]

  if let t = dueTime, !t.isEmpty, t.contains(":") {
    let tp = t.split(separator: ":").compactMap { Int($0) }
    let h = tp.count > 0 ? tp[0] : 0
    let m = tp.count > 1 ? tp[1] : 0
    comps.hour = h
    comps.minute = m
    comps.second = 0
    let alarmDate = Calendar.current.date(from: comps)
    return (comps, alarmDate)
  }
  return (comps, nil)
}

func extractDueAndTime(_ rem: EKReminder) -> (String?, String?) {
  let cal = Calendar.current
  if let dc = rem.dueDateComponents,
     let y = dc.year, y != NSDateComponentUndefined,
     let mo = dc.month, mo != NSDateComponentUndefined,
     let d = dc.day, d != NSDateComponentUndefined {
    let dueStr = String(format: "%04d-%02d-%02d", y, mo, d)
    if let h = dc.hour, h != NSDateComponentUndefined {
      let m = (dc.minute != nil && dc.minute != NSDateComponentUndefined) ? dc.minute! : 0
      let hasAlarm = !(rem.alarms ?? []).isEmpty
      if h != 0 || m != 0 || hasAlarm {
        return (dueStr, String(format: "%02d:%02d", h, m))
      }
    }
    return (dueStr, nil)
  }

  if let alarmDate = rem.alarms?.compactMap({ $0.absoluteDate }).first {
    let c = cal.dateComponents([.year, .month, .day, .hour, .minute], from: alarmDate)
    if let y = c.year, let mo = c.month, let d = c.day {
      let dueStr = String(format: "%04d-%02d-%02d", y, mo, d)
      let h = c.hour ?? 0
      let m = c.minute ?? 0
      return (dueStr, String(format: "%02d:%02d", h, m))
    }
  }
  return (nil, nil)
}

func defaultReminderSource(_ store: EKEventStore) throws -> EKSource {
  if let defCal = store.defaultCalendarForNewReminders() {
    return defCal.source
  }
  if let existing = store.calendars(for: .reminder).first {
    return existing.source
  }
  if let cloudOrLocal = store.sources.first(where: { $0.sourceType == .calDAV || $0.sourceType == .local }) {
    return cloudOrLocal
  }
  if let anySource = store.sources.first {
    return anySource
  }
  throw BridgeError("No EventKit reminder source available")
}

func findCalendar(_ store: EKEventStore, name: String) -> EKCalendar? {
  return store.calendars(for: .reminder).first(where: { $0.title == name })
}

func ensureCalendar(_ store: EKEventStore, name: String, colorHex: String? = nil) throws -> EKCalendar {
  if let existing = findCalendar(store, name: name) {
    if let hex = colorHex, !hex.isEmpty, let cg = hexToCGColor(hex) {
      existing.cgColor = cg
      try store.saveCalendar(existing, commit: true)
    }
    return existing
  }
  let cal = EKCalendar(for: .reminder, eventStore: store)
  cal.title = name
  cal.source = try defaultReminderSource(store)
  if let hex = colorHex, !hex.isEmpty, let cg = hexToCGColor(hex) {
    cal.cgColor = cg
  }
  try store.saveCalendar(cal, commit: true)
  return cal
}

func applyPatch(_ rem: EKReminder, patch: [String: Any]) {
  if let text = patch["text"] as? String {
    rem.title = text
  }
  if let done = patch["done"] as? Bool {
    rem.isCompleted = done
    if !done {
      rem.completionDate = nil
    } else if rem.completionDate == nil {
      rem.completionDate = Date()
    }
  }
  if let notes = patch["notes"] as? String {
    rem.notes = notes.isEmpty ? nil : notes
  }

  let hasDueKey = patch.keys.contains("due")
  let hasDueTimeKey = patch.keys.contains("dueTime")

  if hasDueKey {
    if patch["due"] is NSNull {
      rem.dueDateComponents = nil
      rem.alarms = nil
    } else if let dueStr = patch["due"] as? String {
      if dueStr.isEmpty {
        rem.dueDateComponents = nil
        rem.alarms = nil
      } else {
        let timeStr = patch["dueTime"] as? String
        if let (comps, alarmDate) = parseDueComponents(dueStr, timeStr) {
          rem.dueDateComponents = comps
          if let ad = alarmDate {
            rem.alarms = [EKAlarm(absoluteDate: ad)]
          } else {
            rem.alarms = nil
          }
        }
      }
    }
  } else if hasDueTimeKey {
    let (existingDue, _) = extractDueAndTime(rem)
    if let curDue = existingDue {
      let timeStr = patch["dueTime"] as? String
      if let (comps, alarmDate) = parseDueComponents(curDue, timeStr) {
        rem.dueDateComponents = comps
        if let ad = alarmDate {
          rem.alarms = [EKAlarm(absoluteDate: ad)]
        } else {
          rem.alarms = nil
        }
      }
    }
  }

  if let prio = patch["priority"] as? Int {
    rem.priority = prio
  } else if let prioNum = patch["priority"] as? NSNumber {
    rem.priority = prioNum.intValue
  }
}

func run() throws -> Any {
  let stdinData = FileHandle.standardInput.readDataToEndOfFile()
  guard !stdinData.isEmpty,
        let req = try JSONSerialization.jsonObject(with: stdinData) as? [String: Any],
        let op = req["op"] as? String
  else {
    throw BridgeError("Invalid JSON request on stdin")
  }

  let store = EKEventStore()
  let authSem = DispatchSemaphore(value: 0)
  var granted = false
  var authErr: Error?
  store.requestFullAccessToReminders { g, err in
    granted = g
    authErr = err
    authSem.signal()
  }
  _ = authSem.wait(timeout: .now() + 10)
  guard granted else {
    throw BridgeError("Reminders EventKit access not granted: \(authErr?.localizedDescription ?? "denied")")
  }

  switch op {
  case "listNames":
    return store.calendars(for: .reminder).map { $0.title }

  case "listDetails":
    return store.calendars(for: .reminder).map { cal -> [String: Any] in
      return [
        "name": cal.title,
        "color": cgColorToHex(cal.cgColor),
        "emblem": "",
      ]
    }

  case "ensureLists":
    let names = (req["names"] as? [String]) ?? []
    let existing = Set(store.calendars(for: .reminder).map { $0.title })
    var created = false
    for name in names where !name.isEmpty && !existing.contains(name) {
      let cal = EKCalendar(for: .reminder, eventStore: store)
      cal.title = name
      cal.source = try defaultReminderSource(store)
      try store.saveCalendar(cal, commit: false)
      created = true
    }
    if created {
      try store.commit()
    }
    return ["ok": true]

  case "createList":
    guard let name = req["name"] as? String, !name.isEmpty else {
      throw BridgeError("Missing list name")
    }
    let color = req["color"] as? String
    _ = try ensureCalendar(store, name: name, colorHex: color)
    return ["ok": true]

  case "renameList":
    guard let oldName = req["oldName"] as? String,
          let newName = req["newName"] as? String
    else {
      return ["found": false]
    }
    if oldName == newName { return ["found": true] }
    guard let cal = findCalendar(store, name: oldName) else {
      return ["found": false]
    }
    if findCalendar(store, name: newName) != nil {
      return ["found": false, "conflict": true]
    }
    cal.title = newName
    try store.saveCalendar(cal, commit: true)
    return ["found": true]

  case "updateListMirror":
    guard let name = req["name"] as? String,
          let cal = findCalendar(store, name: name)
    else {
      return ["found": false]
    }
    var changed = false
    if let newName = req["newName"] as? String,
       !newName.isEmpty,
       newName != name,
       findCalendar(store, name: newName) == nil {
      cal.title = newName
      changed = true
    }
    if let color = req["color"] as? String, !color.isEmpty, let cg = hexToCGColor(color) {
      cal.cgColor = cg
      changed = true
    }
    if changed {
      try store.saveCalendar(cal, commit: true)
    }
    return ["found": true]

  case "deleteList":
    guard let name = req["name"] as? String,
          let cal = findCalendar(store, name: name)
    else {
      return ["found": false]
    }
    try store.removeCalendar(cal, commit: true)
    return ["found": true]

  case "readLists":
    let names = (req["names"] as? [String]) ?? []
    let detailed = (req["detailed"] as? Bool) == true
    let allCals = store.calendars(for: .reminder)
    var calByName: [String: EKCalendar] = [:]
    for c in allCals where calByName[c.title] == nil {
      calByName[c.title] = c
    }
    let targetCals = names.compactMap { calByName[$0] }
    var byCalId: [String: [EKReminder]] = [:]
    if !targetCals.isEmpty {
      let fetchSem = DispatchSemaphore(value: 0)
      var fetched: [EKReminder] = []
      let pred = store.predicateForReminders(in: targetCals)
      store.fetchReminders(matching: pred) { rems in
        fetched = rems ?? []
        fetchSem.signal()
      }
      _ = fetchSem.wait(timeout: .now() + 20)
      for r in fetched {
        byCalId[r.calendar.calendarIdentifier, default: []].append(r)
      }
    }

    let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
    let activeWindowMs: Int64 = 35 * 86400 * 1000

    return names.map { name -> [String: Any] in
      guard let cal = calByName[name] else {
        return ["name": name, "exists": false, "items": [], "flagsIncluded": false]
      }
      let rems = byCalId[cal.calendarIdentifier] ?? []
      let items: [[String: Any]] = rems.map { r in
        let isDone = r.isCompleted
        var compMs: Int64 = 0
        if isDone, let cd = r.completionDate {
          compMs = Int64(cd.timeIntervalSince1970 * 1000.0)
        }
        var obj: [String: Any] = [
          "id": withScheme(r.calendarItemIdentifier),
          "name": r.title ?? "",
          "completed": isDone,
        ]
        if isDone {
          obj["completedAt"] = compMs
        }
        let isActive = !isDone || (nowMs - compMs <= activeWindowMs)
        if detailed && isActive {
          let (dueStr, dueTimeStr) = extractDueAndTime(r)
          obj["notes"] = r.notes ?? ""
          obj["due"] = dueStr as Any? ?? NSNull()
          obj["dueTime"] = dueTimeStr as Any? ?? NSNull()
          obj["priority"] = normPrio(r.priority)
        }
        return obj
      }
      return [
        "name": name,
        "exists": true,
        "items": items,
        "flagsIncluded": false,
      ]
    }

  case "createReminder":
    guard let listName = req["listName"] as? String, !listName.isEmpty,
          let task = req["task"] as? [String: Any],
          let text = task["text"] as? String
    else {
      throw BridgeError("Missing listName or task.text")
    }
    let cal = try ensureCalendar(store, name: listName)
    let rem = EKReminder(eventStore: store)
    rem.calendar = cal
    rem.title = text
    applyPatch(rem, patch: task)
    try store.save(rem, commit: true)
    return ["id": withScheme(rem.calendarItemIdentifier)]

  case "updateReminder":
    guard let listName = req["listName"] as? String,
          let rawId = req["id"] as? String,
          let patch = req["patch"] as? [String: Any]
    else {
      return ["found": false]
    }
    guard let cal = findCalendar(store, name: listName) else {
      return ["found": false]
    }
    let uuid = stripScheme(rawId)
    guard let rem = store.calendarItem(withIdentifier: uuid) as? EKReminder,
          rem.calendar.calendarIdentifier == cal.calendarIdentifier
    else {
      return ["found": false]
    }
    applyPatch(rem, patch: patch)
    try store.save(rem, commit: true)
    return ["found": true]

  case "moveReminder":
    guard let fromList = req["fromList"] as? String,
          let toList = req["toList"] as? String,
          let rawId = req["id"] as? String
    else {
      return ["found": false]
    }
    let toCal = try ensureCalendar(store, name: toList)
    guard let fromCal = findCalendar(store, name: fromList) else {
      return ["found": false]
    }
    let uuid = stripScheme(rawId)
    guard let rem = store.calendarItem(withIdentifier: uuid) as? EKReminder,
          rem.calendar.calendarIdentifier == fromCal.calendarIdentifier
    else {
      return ["found": false]
    }
    rem.calendar = toCal
    try store.save(rem, commit: true)
    return ["found": true]

  case "deleteReminder":
    guard let listName = req["listName"] as? String,
          let rawId = req["id"] as? String,
          let cal = findCalendar(store, name: listName)
    else {
      return ["found": false]
    }
    let uuid = stripScheme(rawId)
    guard let rem = store.calendarItem(withIdentifier: uuid) as? EKReminder,
          rem.calendar.calendarIdentifier == cal.calendarIdentifier
    else {
      return ["found": false]
    }
    try store.remove(rem, commit: true)
    return ["found": true]

  default:
    throw BridgeError("Unknown op: \(op)")
  }
}

do {
  let result = try run()
  let outData = try JSONSerialization.data(withJSONObject: result, options: [])
  FileHandle.standardOutput.write(outData)
  FileHandle.standardOutput.write(Data("\n".utf8))
} catch {
  fputs("ek-bridge error: \(error)\n", stderr)
  exit(1)
}
