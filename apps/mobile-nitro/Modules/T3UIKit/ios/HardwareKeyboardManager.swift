internal import ObjectiveC
internal import NitroModules
public import UIKit

/// Global hardware keyboard command manager for T3 Nitro.
/// `AppDelegate` exposes its `keyCommands` so shortcuts work across every tab, pushed screen,
/// focused text field, and presented sheet without injecting hidden first-responder views.
@MainActor
public final class T3HardwareKeyboardManager {
  public static let shared = T3HardwareKeyboardManager()
  public static let commandSelector = Selector(("handleT3HardwareKeyboardCommand:"))
  private static let needsYou = "needsYou"
  private static let queueKey = "needsYouKey"
  private static let sendKeys: Set<UIKeyboardHIDUsage> = [
    .keyboardReturnOrEnter, .keypadEnter, .keyboardLeftGUI, .keyboardRightGUI,
  ]

  private var enabledCommands = Set<String>()
  private var needsYouChords: [HardwareKeyChord] = []
  private var listener: (any Callback<(String, HardwareKeyPress?), Void>)?
  private var sendPresses = 0
  private var lastSendPress: Int?
  private var cachedCommands: [UIKeyCommand]?
  private var jumpModifierMonitor: T3JumpModifierMonitor?
  private var jumpModifierReported = false

  private init() {}

  func configure(
    enabledCommands: [String], needsYouChords: [HardwareKeyChord],
    onCommand: (any Callback<(String, HardwareKeyPress?), Void>)?
  ) {
    let next = Set(enabledCommands)
    self.listener = onCommand
    if jumpModifierMonitor == nil {
      jumpModifierMonitor = T3JumpModifierMonitor { held in
        MainActor.assumeIsolated { T3HardwareKeyboardManager.shared.jumpModifierChanged(held) }
      }
    }
    if next != self.enabledCommands || needsYouChords != self.needsYouChords {
      self.enabledCommands = next
      self.needsYouChords = needsYouChords
      self.cachedCommands = nil
    }
  }

  public func keyCommands() -> [UIKeyCommand]? {
    guard listener != nil, !enabledCommands.isEmpty else { return nil }
    if let cachedCommands { return cachedCommands }
    var commands: [UIKeyCommand] = []
    let register = { (id: String, input: String, modifiers: UIKeyModifierFlags, title: String) in
      let command = UIKeyCommand(
        title: title,
        image: nil,
        action: Self.commandSelector,
        input: input,
        modifierFlags: modifiers,
        propertyList: id)
      command.discoverabilityTitle = title
      command.wantsPriorityOverSystemBehavior = true
      commands.append(command)
    }
    let add = { (id: String, input: String, modifiers: UIKeyModifierFlags, title: String) in
      if self.enabledCommands.contains(id) { register(id, input, modifiers, title) }
    }

    add("commandPalette", "k", .command, "Command Palette")
    add("newTask", "n", .command, "New Thread")
    add("focusSearch", "f", .command, "Find")
    add("paletteNext", UIKeyCommand.inputDownArrow, [], "Next Result")
    add("palettePrevious", UIKeyCommand.inputUpArrow, [], "Previous Result")
    add("paletteSubmit", "\r", [], "Select Result")
    add("paletteDismiss", UIKeyCommand.inputEscape, [], "Close Command Palette")
    add("back", "[", .command, "Back")
    add("files", "f", [.command, .shift], "Open Files")
    add("terminal", "t", [.command, .shift], "Open Terminal")
    add("review", "r", [.command, .shift], "Open Review")
    add("copyThreadReference", "c", [.command, .shift], "Copy PR Link or Thread")
    add("toggleSidebar", "\\", .command, "Toggle Sidebar")
    add("toggleInspector", "i", [.command, .alternate], "Toggle Inspector")
    add("cycleHost", "h", [.command, .shift], "Next Machine")
    for index in 1...9 {
      add("thread.jump.\(index)", String(index), .command, "Go to Thread \(index)")
    }
    // Key commands come before the focus engine and a text field. `takeQueuePress` has the rest.
    add(Self.queueKey, UIKeyCommand.inputDownArrow, [], "Next Request")
    add(Self.queueKey, UIKeyCommand.inputUpArrow, [], "Previous Request")
    add(Self.queueKey, "\r", .command, "Send Answer")
    add(Self.queueKey, UIKeyCommand.inputEscape, [], "Leave Text Field")
    for chord in needsYouChords {
      guard let input = chord.input,
        !commands.contains(where: { $0.input == input && $0.modifierFlags == chord.modifiers })
      else { continue }
      register(Self.needsYou, input, chord.modifiers, "Needs You")
    }

    cachedCommands = commands
    return commands
  }

  public func canPerform(sender: Any?) -> Bool {
    guard listener != nil, let command = sender as? UIKeyCommand,
      let id = command.propertyList as? String
    else { return false }
    guard id == Self.needsYou || enabledCommands.contains(id) else { return false }
    if id == Self.needsYou || id == Self.queueKey {
      let input = activeFirstResponder() as? UITextInput
      // The palette is a sheet too, and the chord works from it.
      let isCovered = isCovered && !(id == Self.needsYou && enabledCommands.contains("paletteDismiss"))
      if isCovered || input?.markedTextRange != nil { return false }
      if id == Self.needsYou || command.modifierFlags == .command { return true }
      return (command.input == UIKeyCommand.inputEscape) == (input != nil)
    }
    if id == "commandPalette" || id == "paletteNext" || id == "palettePrevious"
      || id == "paletteSubmit" || id == "paletteDismiss",
      let input = activeFirstResponder() as? UITextInput,
      input.markedTextRange != nil
    {
      return false
    }
    return true
  }

  public func handle(_ command: UIKeyCommand) {
    guard let id = command.propertyList as? String else { return }
    guard id == Self.needsYou || enabledCommands.contains(id) else { return }
    if id == Self.queueKey { return handleQueueCommand(command) }
    listener?.callAndForget(id, nil)
  }

  private func handleQueueCommand(_ command: UIKeyCommand) {
    switch command.input {
    case UIKeyCommand.inputDownArrow: reportQueueKey("ArrowDown")
    case UIKeyCommand.inputUpArrow: reportQueueKey("ArrowUp")
    case UIKeyCommand.inputEscape: reportQueueKey("Escape")
    default:
      // After the press that led here is counted. A command that repeats has no press of its own.
      DispatchQueue.main.async {
        let press = self.sendPresses
        self.reportQueueKey("Enter", withMod: true, repeated: press == self.lastSendPress)
        self.lastSendPress = press
      }
    }
  }

  /// Reads presses before UIKit hands them on, while a text field that Escape leaves has the focus.
  fileprivate func read(_ event: UIPressesEvent) {
    for press in event.allPresses where press.phase == .began {
      guard let key = press.key else { continue }
      if Self.sendKeys.contains(key.keyCode) { sendPresses += 1 }
      takeQueuePress(key)
    }
  }

  private func takeQueuePress(_ key: UIKey) {
    guard enabledCommands.contains(Self.queueKey), !isCovered, let name = key.t3QueueKey else {
      return
    }
    let target = queueTarget
    if target == "text" || (target == "control" && name == "Enter") { return }
    reportQueueKey(name)
  }

  private func reportQueueKey(_ key: String, withMod: Bool = false, repeated: Bool = false) {
    listener?.callAndForget(
      Self.queueKey,
      HardwareKeyPress(key: key, withMod: withMod, repeated: repeated, target: queueTarget))
  }

  private var queueTarget: String {
    if activeFirstResponder() is UITextInput { return "text" }
    guard let keyWindow, let focus = UIFocusSystem.focusSystem(for: keyWindow) else { return "queue" }
    return focus.focusedItem == nil ? "queue" : "control"
  }

  /// A sheet or an alert over the app has the keys.
  private var isCovered: Bool { keyWindow?.rootViewController?.presentedViewController != nil }

  private func jumpModifierChanged(_ held: Bool) {
    if held, !enabledCommands.contains("thread.jump.1") { return }
    if held == jumpModifierReported { return }
    jumpModifierReported = held
    listener?.callAndForget(held ? "threadJumpHold" : "threadJumpRelease", nil)
  }

  private var keyWindow: UIWindow? {
    UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap(\.windows)
      .first(where: \.isKeyWindow)
  }

  private func activeFirstResponder() -> UIResponder? {
    keyWindow?.t3FirstResponder
  }
}

private extension HardwareKeyChord {
  static let namedInputs = [
    "arrowup": UIKeyCommand.inputUpArrow,
    "arrowdown": UIKeyCommand.inputDownArrow,
    "arrowleft": UIKeyCommand.inputLeftArrow,
    "arrowright": UIKeyCommand.inputRightArrow,
    "escape": UIKeyCommand.inputEscape,
    "enter": "\r",
    "tab": "\t",
    "backspace": "\u{8}",
    "delete": UIKeyCommand.inputDelete,
    "home": UIKeyCommand.inputHome,
    "end": UIKeyCommand.inputEnd,
    "pageup": UIKeyCommand.inputPageUp,
    "pagedown": UIKeyCommand.inputPageDown,
  ]
  static let functionInputs = [
    "f1": UIKeyCommand.f1, "f2": UIKeyCommand.f2, "f3": UIKeyCommand.f3, "f4": UIKeyCommand.f4,
    "f5": UIKeyCommand.f5, "f6": UIKeyCommand.f6, "f7": UIKeyCommand.f7, "f8": UIKeyCommand.f8,
    "f9": UIKeyCommand.f9, "f10": UIKeyCommand.f10, "f11": UIKeyCommand.f11,
    "f12": UIKeyCommand.f12,
  ]

  var modifiers: UIKeyModifierFlags {
    var flags: UIKeyModifierFlags = []
    if meta { flags.insert(.command) }
    if ctrl { flags.insert(.control) }
    if shift { flags.insert(.shift) }
    if alt { flags.insert(.alternate) }
    return flags
  }

  /// Nil for a key UIKit cannot register, and for a chord that would take a key from typing.
  var input: String? {
    if let function = Self.functionInputs[key] { return function }
    guard meta || ctrl || alt else { return nil }
    return Self.namedInputs[key] ?? (key.count == 1 ? key : nil)
  }
}

private extension UIKey {
  static let queueLetters: [UIKeyboardHIDUsage: String] = [
    .keyboardA: "a", .keyboardD: "d", .keyboardJ: "j", .keyboardK: "k",
  ]

  /// The name of a key the queue takes as a press, as in `KeyboardEvent.key`. Shift only types a
  /// digit, which some layouts need it for.
  var t3QueueKey: String? {
    let held = modifierFlags.subtracting([.alphaShift, .numericPad])
    if held == .shift {
      return characters.count == 1 && "123456789".contains(characters) ? characters : nil
    }
    guard held.isEmpty else { return nil }
    switch keyCode {
    case .keyboardEscape: return "Escape"
    case .keyboardReturnOrEnter, .keypadEnter: return "Enter"
    default:
      let typed = charactersIgnoringModifiers.lowercased()
      guard let character = typed.first, typed.count == 1 else { return nil }
      if "adjk123456789".contains(character) { return typed }
      // A keyboard of another script has the letter where a Latin one does.
      return character.isASCII ? nil : Self.queueLetters[keyCode]
    }
  }
}

private extension UIView {
  var t3FirstResponder: UIResponder? {
    if isFirstResponder { return self }
    for subview in subviews {
      if let responder = subview.t3FirstResponder { return responder }
    }
    return nil
  }
}

/// Reports ⌘ held on its own. It reads every key press in `UIApplication.sendEvent`, because a
/// focused text field takes presses before any responder of ours would see them.
final class T3JumpModifierMonitor {
  private static let monitors = NSHashTable<T3JumpModifierMonitor>.weakObjects()
  private static let digitKeys: Set<UIKeyboardHIDUsage> = [
    .keyboard1, .keyboard2, .keyboard3, .keyboard4, .keyboard5, .keyboard6, .keyboard7,
    .keyboard8, .keyboard9,
  ]
  private static let installSendEventHook: Void = {
    guard
      let original = class_getInstanceMethod(
        UIApplication.self, #selector(UIApplication.sendEvent(_:))),
      let hook = class_getInstanceMethod(
        UIApplication.self, #selector(UIApplication.t3JumpModifierSendEvent(_:)))
    else { return }
    method_exchangeImplementations(original, hook)
  }()

  private let onChange: (Bool) -> Void
  private var held = false
  private var observer: NSObjectProtocol?

  init(onChange: @escaping (Bool) -> Void) {
    self.onChange = onChange
    _ = T3JumpModifierMonitor.installSendEventHook
    T3JumpModifierMonitor.monitors.add(self)
    // A release while another app is in front never arrives.
    observer = NotificationCenter.default.addObserver(
      forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
    ) { [weak self] _ in
      self?.set(false)
    }
  }

  deinit {
    if let observer { NotificationCenter.default.removeObserver(observer) }
  }

  fileprivate static func observe(_ event: UIPressesEvent) {
    for monitor in monitors.allObjects { monitor.observe(event) }
  }

  private func observe(_ event: UIPressesEvent) {
    for press in event.allPresses {
      guard let key = press.key else { continue }
      let isCommand = key.keyCode == .keyboardLeftGUI || key.keyCode == .keyboardRightGUI
      switch press.phase {
      case .began:
        if isCommand {
          set(key.modifierFlags.subtracting([.command, .alphaShift, .numericPad]).isEmpty)
        } else if !T3JumpModifierMonitor.digitKeys.contains(key.keyCode) {
          // Any key but a digit makes this another shortcut; a digit keeps the hints up.
          set(false)
        }
      case .ended, .cancelled:
        if isCommand { set(false) }
      default:
        break
      }
    }
  }

  private func set(_ next: Bool) {
    guard held != next else { return }
    held = next
    onChange(next)
  }
}

extension UIApplication {
  /// Swapped with `sendEvent(_:)`, so this call runs the original.
  @objc fileprivate func t3JumpModifierSendEvent(_ event: UIEvent) {
    let presses = event as? UIPressesEvent
    if let presses { T3HardwareKeyboardManager.shared.read(presses) }
    t3JumpModifierSendEvent(event)
    if let presses { T3JumpModifierMonitor.observe(presses) }
  }
}
