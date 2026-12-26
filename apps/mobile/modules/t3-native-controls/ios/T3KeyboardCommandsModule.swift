import ExpoModulesCore
import UIKit

public final class T3KeyboardCommandsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3KeyboardCommands")

    View(T3KeyboardCommandsView.self) {
      Prop("enabledCommands") { (view: T3KeyboardCommandsView, commands: [String]) in
        view.setEnabledCommands(commands)
      }
      Prop("needsYouChords") { (view: T3KeyboardCommandsView, chords: [T3KeyChord]) in
        view.setNeedsYouChords(chords)
      }
      Events("onCommand")
    }
  }
}

/// A chord from the environment's keybindings, with the key named as in `KeyboardEvent.key`,
/// lowercase.
struct T3KeyChord: Record {
  @Field var key = ""
  @Field var meta = false
  @Field var ctrl = false
  @Field var shift = false
  @Field var alt = false

  private static let namedInputs = [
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
  private static let functionInputs = [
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

public final class T3KeyboardCommandsView: ExpoView {
  let onCommand = EventDispatcher()
  private var enabledCommands = Set<String>()
  private var needsYouChords: [T3KeyChord] = []
  private var lastSendPress: Int?
  private let shortcutInputView = UIView(frame: .zero)
  private var jumpModifierMonitor: T3JumpModifierMonitor?
  private var jumpModifierReported = false

  public override var canBecomeFirstResponder: Bool { true }

  // This responder handles hardware shortcuts, so reclaiming it must not show a software keyboard.
  public override var inputView: UIView? { shortcutInputView }

  public override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(openCommandPalette) || action == #selector(paletteNext) || action == #selector(palettePrevious) || action == #selector(paletteDismiss),
       let input = window?.t3FirstResponder as? UITextInput,
       input.markedTextRange != nil {
      return false
    }
    if [#selector(openNeedsYou), #selector(moveInQueue(_:)), #selector(sendInQueue), #selector(leaveTextField)].contains(action) {
      let input = window?.t3FirstResponder as? UITextInput
      if isCovered || input?.markedTextRange != nil { return false }
      if action == #selector(moveInQueue(_:)) { return input == nil }
      if action == #selector(leaveTextField) { return input != nil }
    }
    return super.canPerformAction(action, withSender: sender)
  }

  public override var keyCommands: [UIKeyCommand]? {
    let isPad = UIDevice.current.userInterfaceIdiom == .pad
    var commands = [
      enabledCommand("newTask", input: "n", modifiers: .command, action: #selector(newTask), title: "New Task"),
      enabledCommand("focusSearch", input: "f", modifiers: .command, action: #selector(focusSearch), title: "Find"),
      isPad
        ? enabledCommand("commandPalette", input: "k", modifiers: .command, action: #selector(openCommandPalette), title: "Command Palette")
        : enabledCommand("focusSearch", input: "k", modifiers: .command, action: #selector(focusSearch), title: "Focus Search"),
      enabledCommand("paletteNext", input: UIKeyCommand.inputDownArrow, modifiers: [], action: #selector(paletteNext), title: "Next Result"),
      enabledCommand("palettePrevious", input: UIKeyCommand.inputUpArrow, modifiers: [], action: #selector(palettePrevious), title: "Previous Result"),
      enabledCommand("paletteDismiss", input: UIKeyCommand.inputEscape, modifiers: [], action: #selector(paletteDismiss), title: "Close Command Palette"),
      enabledCommand("back", input: "[", modifiers: .command, action: #selector(goBack), title: "Back"),
      enabledCommand("files", input: "f", modifiers: [.command, .shift], action: #selector(openFiles), title: "Open Files"),
      enabledCommand("terminal", input: "t", modifiers: [.command, .shift], action: #selector(openTerminal), title: "Open Terminal"),
      enabledCommand("review", input: "r", modifiers: [.command, .shift], action: #selector(openReview), title: "Open Review"),
      enabledCommand(
        "copyThreadReference",
        input: "c",
        modifiers: [.command, .shift],
        action: #selector(copyThreadReference),
        title: "Copy PR Link or Thread"
      ),
      enabledCommand("toggleSidebar", input: "\\", modifiers: .command, action: #selector(handleToggleSidebar), title: "Toggle Sidebar"),
      enabledCommand("cycleHost", input: "h", modifiers: [.command, .shift], action: #selector(cycleHost), title: "Next Machine"),
    ].compactMap { $0 }
    if isPad {
      commands += (1...9).compactMap { index in
        enabledCommand(
          "thread.jump.\(index)",
          input: String(index),
          modifiers: .command,
          action: #selector(jumpToThread(_:)),
          title: "Go to Thread \(index)"
        )
      }
    }
    if enabledCommands.contains("needsYouKey") {
      commands += [
        command(UIKeyCommand.inputDownArrow, modifiers: [], action: #selector(moveInQueue(_:)), title: "Next Request"),
        command(UIKeyCommand.inputUpArrow, modifiers: [], action: #selector(moveInQueue(_:)), title: "Previous Request"),
        command("\r", modifiers: .command, action: #selector(sendInQueue), title: "Send Answer"),
        command(UIKeyCommand.inputEscape, modifiers: [], action: #selector(leaveTextField), title: "Leave Text Field"),
      ]
    }
    for chord in needsYouChords {
      guard let input = chord.input,
        !commands.contains(where: { $0.input == input && $0.modifierFlags == chord.modifiers })
      else { continue }
      commands.append(
        command(input, modifiers: chord.modifiers, action: #selector(openNeedsYou), title: "Needs You")
      )
    }
    return commands
  }

  func setEnabledCommands(_ commands: [String]) {
    enabledCommands = Set(commands)
    renewKeyCommands()
  }

  func setNeedsYouChords(_ chords: [T3KeyChord]) {
    needsYouChords = chords
    renewKeyCommands()
  }

  private func renewKeyCommands() {
    if isFirstResponder {
      resignFirstResponder()
    }
    reclaimFirstResponderIfAvailable()
  }

  private func enabledCommand(
    _ identifier: String,
    input: String,
    modifiers: UIKeyModifierFlags,
    action: Selector,
    title: String
  ) -> UIKeyCommand? {
    guard enabledCommands.contains(identifier) else { return nil }
    return command(input, modifiers: modifiers, action: action, title: title)
  }

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    T3JumpModifierMonitor.installSendEventHook
    if UIDevice.current.userInterfaceIdiom == .pad {
      jumpModifierMonitor = T3JumpModifierMonitor { [weak self] held in
        self?.jumpModifierChanged(held)
      }
    }
    inputAssistantItem.leadingBarButtonGroups = []
    inputAssistantItem.trailingBarButtonGroups = []
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(reclaimFirstResponderIfAvailable),
      name: UITextView.textDidEndEditingNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(reclaimFirstResponderIfAvailable),
      name: UITextField.textDidEndEditingNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(reclaimFirstResponderIfAvailable),
      name: UIApplication.didBecomeActiveNotification,
      object: nil
    )
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
  }

  public override func didMoveToWindow() {
    super.didMoveToWindow()
    reclaimFirstResponderIfAvailable()
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    reclaimFirstResponderIfAvailable()
  }

  private func command(
    _ input: String,
    modifiers: UIKeyModifierFlags,
    action: Selector,
    title: String
  ) -> UIKeyCommand {
    let command = UIKeyCommand(input: input, modifierFlags: modifiers, action: action)
    command.discoverabilityTitle = title
    command.wantsPriorityOverSystemBehavior = true
    return command
  }

  @objc private func newTask() { emit("newTask") }
  @objc private func openCommandPalette() { emit("commandPalette") }
  @objc private func paletteNext() { emit("paletteNext") }
  @objc private func palettePrevious() { emit("palettePrevious") }
  @objc private func paletteDismiss() { emit("paletteDismiss") }
  @objc private func jumpToThread(_ sender: UIKeyCommand) {
    guard let input = sender.input else { return }
    emit("thread.jump.\(input)")
  }
  @objc private func focusSearch() { emit("focusSearch") }
  @objc private func goBack() { emit("back") }
  @objc private func openFiles() { emit("files") }
  @objc private func openTerminal() { emit("terminal") }
  @objc private func openReview() { emit("review") }
  @objc private func copyThreadReference() { emit("copyThreadReference") }
  @objc private func handleToggleSidebar() { emit("toggleSidebar") }
  @objc private func cycleHost() { emit("cycleHost") }

  @objc private func openNeedsYou() { emit("needsYou") }

  // The queue's keys. Arrows and what works in a text field are key commands, to come before the
  // focus engine and the field. The rest are presses: those never repeat while a key is held.
  @objc private func moveInQueue(_ sender: UIKeyCommand) {
    emitQueueKey(sender.input == UIKeyCommand.inputDownArrow ? "ArrowDown" : "ArrowUp")
  }
  @objc private func leaveTextField() { emitQueueKey("Escape") }
  @objc private func sendInQueue() {
    // After the press that led here is counted. A command that repeats has no press of its own.
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      let press = T3JumpModifierMonitor.sendPresses
      self.emitQueueKey("Enter", modifier: "mod", repeats: press == self.lastSendPress)
      self.lastSendPress = press
    }
  }

  public override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
    let others = presses.filter { !takeQueuePress($0) }
    if !others.isEmpty { super.pressesBegan(others, with: event) }
  }

  private func takeQueuePress(_ press: UIPress) -> Bool {
    guard enabledCommands.contains("needsYouKey"), !isCovered,
      let name = press.key?.t3QueueKey
    else { return false }
    let target = queueTarget
    if target == "text" || (target == "control" && name == "Enter") { return false }
    emitQueueKey(name)
    return true
  }

  /// A sheet or an alert over the app has the keys, though this view may still be first responder.
  private var isCovered: Bool { window?.rootViewController?.presentedViewController != nil }

  private var queueTarget: String {
    if window?.t3FirstResponder is UITextInput { return "text" }
    return UIFocusSystem.focusSystem(for: self)?.focusedItem == nil ? "queue" : "control"
  }

  private func emitQueueKey(_ key: String, modifier: String = "none", repeats: Bool = false) {
    onCommand([
      "command": "needsYouKey",
      "press": ["key": key, "modifier": modifier, "repeat": repeats, "target": queueTarget],
    ])
  }

  private func jumpModifierChanged(_ held: Bool) {
    if held, !enabledCommands.contains("thread.jump.1") { return }
    if held == jumpModifierReported { return }
    jumpModifierReported = held
    emit(held ? "threadJumpHold" : "threadJumpRelease")
  }

  private func emit(_ command: String) {
    onCommand(["command": command])
  }

  @objc private func reclaimFirstResponderIfAvailable() {
    DispatchQueue.main.async { [weak self] in
      guard let self, self.window?.t3FirstResponder == nil else { return }
      self.becomeFirstResponder()
    }
  }
}

private extension UIKey {
  private static let letters: [UIKeyboardHIDUsage: String] = [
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
      return character.isASCII ? nil : Self.letters[keyCode]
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

/// Reports ⌘ held on its own, and counts the presses of ⌘↩. It reads every key press in
/// `UIApplication.sendEvent`, because a focused text field takes presses before any responder of
/// ours would see them.
final class T3JumpModifierMonitor {
  private static let monitors = NSHashTable<T3JumpModifierMonitor>.weakObjects()
  private static let digitKeys: Set<UIKeyboardHIDUsage> = [
    .keyboard1, .keyboard2, .keyboard3, .keyboard4, .keyboard5, .keyboard6, .keyboard7,
    .keyboard8, .keyboard9,
  ]
  private static let sendKeys: Set<UIKeyboardHIDUsage> = [
    .keyboardReturnOrEnter, .keypadEnter, .keyboardLeftGUI, .keyboardRightGUI,
  ]
  /// How often a key of ⌘↩ went down.
  fileprivate private(set) static var sendPresses = 0
  fileprivate static let installSendEventHook: Void = {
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
    for press in event.allPresses where press.phase == .began {
      if let key = press.key, sendKeys.contains(key.keyCode) { sendPresses += 1 }
    }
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
    t3JumpModifierSendEvent(event)
    if let presses = event as? UIPressesEvent { T3JumpModifierMonitor.observe(presses) }
  }
}
