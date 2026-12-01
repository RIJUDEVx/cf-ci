/**
 * Log text as it may be shown on an operator's terminal. A log line is untrusted: it can carry escape sequences that
 * move the cursor, rewrite the title or open links. Those are removed; tabs stay, everything else is dropped.
 */
const TERMINAL_CONTROL = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]|[\u0000-\u0008\u000b-\u001f\u007f]/g

export const plainText = (text: string): string => text.replace(TERMINAL_CONTROL, "")
