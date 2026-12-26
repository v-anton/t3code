import {
  PULL_REQUEST_ENDED_CLOSING,
  WATCHING_CLOSING,
  WATCHING_CLOSING_PLURAL,
} from "./pullRequestWatch.ts";

const KEEP_WORKING =
  "Look into each item and act on it as your task requires. End your turn when you are done, and T3 Code wakes you on the next change.";
const USER_ANSWERS = " The user can answer it in that task's thread.";
export const TASK_CANCEL_STOPS_IT = " (task_cancel stops it)";

/** Each direction to use a T3 tool that T3 writes outside the adapters, and what replaces it. */
const DIRECTIONS: ReadonlyArray<readonly [direction: string | RegExp, instead: string]> = [
  [WATCHING_CLOSING, KEEP_WORKING],
  [WATCHING_CLOSING_PLURAL, KEEP_WORKING],
  [PULL_REQUEST_ENDED_CLOSING, "A merged or closed PR can settle this thread when your turn ends."],
  [" If it is reopened, call watch_pull_request to watch it again.", ""],
  [" Call watch_pull_request to watch it again.", ""],
  [", and call watch_pull_request only if it is still open.", "."],
  [", then call watch_pull_request only if it is still open.", "."],
  [" unless you call watch_pull_request again:", ":"],
  [/ Use task_status with taskId \S+ to read the result\./g, " Its result is not included here."],
  [", so check them with task_status and start again", ", so start again"],
  [TASK_CANCEL_STOPS_IT, ""],
  [
    / Read it with t3_pending_request action read, .+? it was answered or dismissed\./g,
    USER_ANSWERS,
  ],
  [/ Use t3_pending_request with .+? Otherwise ask the user first\./g, USER_ANSWERS],
  [
    " Read that thread with t3_thread_read before you send it again with t3_thread_send: ",
    " It said: ",
  ],
  [/ Read it with t3_thread_read threadId \S+(?: environmentId \S+)?/g, ""],
  [/ Pass environmentId \S+ to act there: .+? to move this conversation there\./g, ""],
  [" Call t3_environment_link again if the user still wants it.", ""],
  [/ Recover history with t3_thread_read, .+? for long items\./g, ""],
  [/Recover an omitted item only when .+? with t3_thread_read\(.+? until null\. /g, ""],
  ["Follow fork/handoff source references in activity. ", ""],
  [/\n\[(?:Reply|Thread) \S+: t3_thread_read\(\{.*?\}\)\]/g, ""],
  [/\n+Use t3_thread_read on thread \S+ to see the main thread's live state\./g, ""],
];

/**
 * T3's own text for an agent without T3 tools. It changes as the prompt is built, since a thread
 * can lose the tools after T3 wrote a notice or stored a handoff. For T3's notices and the context
 * it adds, never for the message a user sends.
 */
export const withoutT3ToolDirections = (text: string): string =>
  DIRECTIONS.reduce((rest, [direction, instead]) => rest.replaceAll(direction, instead), text);
