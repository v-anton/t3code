package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.os.Build
import android.view.KeyEvent
import android.view.View

/**
 * Holds the focus while the Needs you page has the keys. Android gives a view the focus at the
 * first key press, and Enter then presses it.
 */
internal class KeySink(context: Context) : View(context) {
  init {
    isFocusable = true
    isFocusableInTouchMode = true
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) defaultFocusHighlightEnabled = false
  }
}

/** A chord that would take a key from typing never matches. */
internal fun HardwareKeyChord.matches(event: KeyEvent): Boolean =
  (ctrl || alt || meta || event.keyCode in KeyEvent.KEYCODE_F1..KeyEvent.KEYCODE_F12) &&
    event.isCtrlPressed == ctrl &&
    event.isAltPressed == alt &&
    event.isMetaPressed == meta &&
    event.isShiftPressed == shift &&
    keyName(event)?.lowercase() == key

/** The press the Needs you page gets, or null for one that is not for its keys. */
internal fun queuePress(event: KeyEvent, focused: View?): HardwareKeyPress? {
  // Some layouts type the digits with Shift.
  val name =
    if (event.isShiftPressed) {
      event.unicodeChar.toChar().takeIf { it in '1'..'9' }?.toString()
    } else {
      keyName(event)
    }
  val key = name?.takeIf { it in QUEUE_KEYS }
  val target = targetOf(focused)
  val sends = key == "Enter" && event.isCtrlPressed
  val plain = !event.isCtrlPressed && when (target) {
    "text" -> key == "Escape"
    "control" -> key != "Enter"
    else -> true
  }
  val taken = !event.isAltPressed && !event.isMetaPressed && (sends || plain)
  if (key == null || !taken) return null
  return HardwareKeyPress(key, withMod = sends, repeated = event.repeatCount != 0, target = target)
}

/** Where a press lands: in a text field, on a control it would press, or on neither. */
private fun targetOf(focused: View?): String = when {
  focused == null -> "queue"
  focused.onCheckIsTextEditor() -> "text"
  focused.isClickable && !focused.isInTouchMode -> "control"
  else -> "queue"
}

private val QUEUE_KEYS =
  setOf("ArrowUp", "ArrowDown", "Enter", "Escape", "a", "d", "j", "k") + ('1'..'9').map { "$it" }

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
  KeyEvent.KEYCODE_PAGE_DOWN to "PageDown",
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
