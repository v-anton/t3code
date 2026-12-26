package expo.modules.t3nativecontrols

import android.content.Context
import android.os.Build
import android.text.Spannable
import android.view.KeyEvent
import android.view.View
import android.view.Window
import android.view.accessibility.AccessibilityNodeInfo
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.InputMethodManager
import android.widget.TextView
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

class T3KeyboardCommandsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3KeyboardCommands")

    View(T3KeyboardCommandsView::class) {
      Prop("enabledCommands") { view: T3KeyboardCommandsView, commands: List<String> ->
        view.enabledCommands = commands.toSet()
      }
      Prop("needsYouChords") { view: T3KeyboardCommandsView, chords: List<KeyChord> ->
        view.needsYouChords = chords
      }
      Events("onCommand")
    }
  }
}

/** A chord from the environment's keybindings, with the key named as in [keyName], lowercase. */
class KeyChord : Record {
  @Field val key: String = ""

  @Field val meta: Boolean = false

  @Field val ctrl: Boolean = false

  @Field val shift: Boolean = false

  @Field val alt: Boolean = false

  /** A chord that would take a key from typing never matches. */
  fun matches(event: KeyEvent): Boolean =
    (ctrl || alt || meta || event.keyCode in KeyEvent.KEYCODE_F1..KeyEvent.KEYCODE_F12) &&
      event.isCtrlPressed == ctrl &&
      event.isAltPressed == alt &&
      event.isMetaPressed == meta &&
      event.isShiftPressed == shift &&
      keyName(event)?.lowercase() == key
}

class T3KeyboardCommandsView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext) {
  private val onCommand by EventDispatcher()
  var enabledCommands = emptySet<String>()
    set(value) {
      field = value
      // Android gives a view the focus at the first key press, and Enter then presses it. While
      // the Needs you page has the keys that is this view, which nothing presses.
      val queue = value.contains("needsYouKey")
      if (queue == isFocusable) return
      isFocusable = queue
      isFocusableInTouchMode = queue
      if (queue && rootView.findFocus() == null) requestFocus()
    }
  var needsYouChords = emptyList<KeyChord>()
  private val jumpModifier = JumpModifierTracker { held ->
    if (held && !enabledCommands.contains("thread.jump.1")) return@JumpModifierTracker false
    onCommand(mapOf("command" to if (held) "threadJumpHold" else "threadJumpRelease"))
    true
  }

  private var keyCapture: KeyCaptureCallback? = null

  init {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) defaultFocusHighlightEnabled = false
  }

  // Its focus is for keys alone. A screen reader would read all it holds as one item.
  override fun onInitializeAccessibilityNodeInfo(info: AccessibilityNodeInfo) {
    super.onInitializeAccessibilityNodeInfo(info)
    info.isFocusable = false
  }

  // Keys reach views only along the focus path, and often nothing is focused, so capture them
  // where the activity's window receives them.
  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    installKeyCapture()
  }

  override fun onDetachedFromWindow() {
    keyCapture?.let { capture ->
      capture.detach()
      val window = appContext.currentActivity?.window
      if (window?.callback === capture) window.callback = capture.base
    }
    keyCapture = null
    super.onDetachedFromWindow()
  }

  // The activity can still be unknown at attach, and other code may swap the window callback, so
  // this runs again whenever the window gains focus.
  private fun installKeyCapture() {
    val window = appContext.currentActivity?.window
    val current = window?.callback
    if (window == null || current == null || current === keyCapture) return
    keyCapture?.detach()
    keyCapture = KeyCaptureCallback(current, ::handleKeyEvent).also { window.callback = it }
  }

  private fun handleKeyEvent(event: KeyEvent): Boolean {
    jumpModifier.onKeyEvent(event)
    val command = commandFor(event)?.takeIf { enabledCommands.contains(it) }
    val chord = event.action == KeyEvent.ACTION_DOWN && needsYouChords.any { it.matches(event) }
    val focused = appContext.currentActivity?.window?.currentFocus
    val press =
      if (enabledCommands.contains("needsYouKey")) queuePress(event, targetOf(focused)) else null
    val payload = when {
      command != null -> mapOf("command" to command)
      chord -> mapOf("command" to "needsYou")
      press != null -> mapOf("command" to "needsYouKey", "press" to press)
      else -> return false
    }
    // Escape and Enter belong to the text that is still being composed.
    val composing = press != null && composes(focused)
    // A chord that is held down opens the page once.
    val held = chord && event.repeatCount != 0
    if (!composing && !held) {
      val target = press?.get("target")
      if (target == "control" || (target == "text" && press["key"] == "Escape")) takeFocus()
      onCommand(payload)
    }
    return true
  }

  /** React Native ends typing only in text fields of its own, and the secret field is not one. */
  private fun takeFocus() {
    requestFocus()
    val inputMethods =
      context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
    inputMethods?.hideSoftInputFromWindow(windowToken, 0)
  }

  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    super.onWindowFocusChanged(hasWindowFocus)
    if (hasWindowFocus) installKeyCapture()
    // A release while another window has focus never arrives.
    if (!hasWindowFocus) jumpModifier.release()
  }

  private fun commandFor(event: KeyEvent): String? {
    if (event.action != KeyEvent.ACTION_DOWN || event.repeatCount != 0 || !event.isCtrlPressed) {
      return null
    }
    return when {
      event.keyCode == KeyEvent.KEYCODE_C && event.isShiftPressed && !event.isAltPressed ->
        "copyThreadReference"
      event.keyCode == KeyEvent.KEYCODE_H && event.isShiftPressed && !event.isAltPressed ->
        "cycleHost"
      event.keyCode in KeyEvent.KEYCODE_1..KeyEvent.KEYCODE_9 &&
        !event.isShiftPressed && !event.isAltPressed ->
        "thread.jump.${event.keyCode - KeyEvent.KEYCODE_1 + 1}"
      else -> null
    }
  }
}

/** Where a press lands: in a text field, on a control it would press, or on neither. */
private fun targetOf(focused: View?): String = when {
  focused == null -> "queue"
  focused.onCheckIsTextEditor() -> "text"
  focused.isClickable && !focused.isInTouchMode -> "control"
  else -> "queue"
}

private fun composes(focused: View?): Boolean {
  val text = (focused as? TextView)?.text as? Spannable
  return text != null && BaseInputConnection.getComposingSpanStart(text) != -1
}

private val QUEUE_KEYS =
  setOf("ArrowUp", "ArrowDown", "Enter", "Escape", "a", "d", "j", "k") + ('1'..'9').map { "$it" }

/** The press the Needs you page gets, or null for one that is not for its keys. */
private fun queuePress(event: KeyEvent, target: String): Map<String, Any>? {
  // Some layouts type the digits with Shift.
  val name =
    if (event.isShiftPressed) {
      event.unicodeChar.toChar().takeIf { it in '1'..'9' }?.toString()
    } else {
      keyName(event)
    }
  val key = name?.takeIf { event.action == KeyEvent.ACTION_DOWN && it in QUEUE_KEYS }
  val sends = key == "Enter" && event.isCtrlPressed
  val plain = !event.isCtrlPressed && when (target) {
    "text" -> key == "Escape"
    "control" -> key != "Enter"
    else -> true
  }
  val taken = !event.isAltPressed && !event.isMetaPressed && (sends || plain)
  if (key == null || !taken) return null
  return mapOf(
    "key" to key,
    "modifier" to if (sends) "mod" else "none",
    "repeat" to (event.repeatCount != 0),
    "target" to target
  )
}

private val NAMED_KEYS = mapOf(
  KeyEvent.KEYCODE_DPAD_UP to "ArrowUp",
  KeyEvent.KEYCODE_DPAD_DOWN to "ArrowDown",
  KeyEvent.KEYCODE_DPAD_LEFT to "ArrowLeft",
  KeyEvent.KEYCODE_DPAD_RIGHT to "ArrowRight",
  KeyEvent.KEYCODE_ENTER to "Enter",
  KeyEvent.KEYCODE_NUMPAD_ENTER to "Enter",
  KeyEvent.KEYCODE_ESCAPE to "Escape",
  KeyEvent.KEYCODE_TAB to "Tab",
  KeyEvent.KEYCODE_SPACE to " ",
  KeyEvent.KEYCODE_DEL to "Backspace",
  KeyEvent.KEYCODE_FORWARD_DEL to "Delete",
  KeyEvent.KEYCODE_MOVE_HOME to "Home",
  KeyEvent.KEYCODE_MOVE_END to "End",
  KeyEvent.KEYCODE_PAGE_UP to "PageUp",
  KeyEvent.KEYCODE_PAGE_DOWN to "PageDown"
)

/** The key as `KeyboardEvent.key` names it on the web, with letters lowercase. */
private fun keyName(event: KeyEvent): String? {
  val code = event.keyCode
  val label = event.displayLabel.lowercaseChar()
  return NAMED_KEYS[code] ?: when {
    code in KeyEvent.KEYCODE_F1..KeyEvent.KEYCODE_F12 -> "F${code - KeyEvent.KEYCODE_F1 + 1}"
    // A keyboard of another script has the letter where a Latin one does.
    code in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z && label !in 'a'..'z' ->
      ('a' + (code - KeyEvent.KEYCODE_A)).toString()
    label.code == 0 -> null
    else -> label.toString()
  }
}

/**
 * Tracks Ctrl held on its own, for the thread jump hints. [report] returns whether it reported a
 * hold, so a release is only reported after one.
 */
class JumpModifierTracker(private val report: (held: Boolean) -> Boolean) {
  private var reported = false

  fun onKeyEvent(event: KeyEvent) {
    val down = event.action == KeyEvent.ACTION_DOWN
    val ctrlKey = isCtrlKey(event.keyCode)
    val ctrlAlone = isCtrlAlone(event, ctrlKey)
    when {
      down && ctrlKey && ctrlAlone -> {
        if (!reported) reported = report(true)
      }
      // A digit keeps the hints for the next jump; any other key makes this another shortcut.
      down && ctrlAlone && event.keyCode in KeyEvent.KEYCODE_1..KeyEvent.KEYCODE_9 -> {}
      down || ctrlKey -> release()
    }
  }

  private fun isCtrlKey(keyCode: Int) =
    keyCode == KeyEvent.KEYCODE_CTRL_LEFT || keyCode == KeyEvent.KEYCODE_CTRL_RIGHT

  // The Ctrl key's own press may not carry the Ctrl meta state yet.
  private fun isCtrlAlone(event: KeyEvent, ctrlKey: Boolean) =
    (event.isCtrlPressed || ctrlKey) &&
      !event.isShiftPressed &&
      !event.isAltPressed &&
      !event.isMetaPressed

  fun release() {
    if (!reported) return
    reported = false
    report(false)
  }
}

/** Hands each key to [onKey] first, then to the window callback it wraps. */
class KeyCaptureCallback(
  val base: Window.Callback,
  onKey: (KeyEvent) -> Boolean
) : Window.Callback by base {
  private var onKey: ((KeyEvent) -> Boolean)? = onKey

  // Another callback may have wrapped this one, so a detached view stops capturing in place.
  fun detach() {
    onKey = null
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean =
    onKey?.invoke(event) == true || base.dispatchKeyEvent(event)
}
