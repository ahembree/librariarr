/**
 * The slice of the AI Analysis conversation sent with each question.
 *
 * Client-safe and pure (unit-tested). `aiChatSchema` in src/lib/validation.ts
 * refuses more than `MAX_CHAT_MESSAGES` turns or a turn over
 * `MAX_CHAT_CONTENT` characters, so a page that sends the whole conversation
 * has every question past the limit fail with a bare "Validation failed"
 * until it is reloaded. The limits are repeated here rather than imported so
 * the page does not pull zod into its bundle; keep them in step.
 */

/** `aiChatSchema`'s `messages.max(…)`. */
export const MAX_CHAT_MESSAGES = 40;
/** `aiChatMessageSchema`'s `content.max(…)`. */
export const MAX_CHAT_CONTENT = 8000;

interface ChatTurn {
  role: "user" | "assistant";
  content: string;
  /** A failed answer: the page shows its text as an error, never as a reply. */
  error?: boolean;
}

/**
 * The turns without the failed exchanges: an error turn and the question it
 * answered. Sent on, the error text ("Request timed out") would reach the model
 * as its own previous answer, and the question as one it had left unanswered.
 */
function withoutFailedExchanges(history: readonly ChatTurn[]): ChatTurn[] {
  const kept: ChatTurn[] = [];
  for (const turn of history) {
    if (turn.error) {
      if (kept.at(-1)?.role === "user") kept.pop();
      continue;
    }
    kept.push(turn);
  }
  return kept;
}

/**
 * The most recent turns that fit the route's limits, starting on a user turn
 * (the native Anthropic API refuses a conversation that opens with the
 * assistant), each cut to the content limit and none empty. Failed exchanges
 * are left out (`withoutFailedExchanges`).
 */
export function chatHistoryForRequest(history: readonly ChatTurn[]): ChatTurn[] {
  const recent = withoutFailedExchanges(history).slice(-MAX_CHAT_MESSAGES);
  const firstUser = recent.findIndex((turn) => turn.role === "user");
  if (firstUser === -1) return [];
  return recent
    .slice(firstUser)
    .map((turn) => ({ role: turn.role, content: turn.content.slice(0, MAX_CHAT_CONTENT) }))
    .filter((turn) => turn.content.trim().length > 0);
}
