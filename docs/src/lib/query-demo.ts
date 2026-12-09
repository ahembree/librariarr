/**
 * The landing page's Query builder demo: three conditions, their AND/OR
 * connectors and on/off switches, the Logic Preview they produce, and a
 * sample item tested against them.
 *
 * The preview follows the app's own (src/components/builder/
 * pseudocode-generator.ts and pseudocode-panel.tsx): the same line text
 * (`WHERE (`, operator symbols, `> ago 365 days`), the same left-to-right
 * evaluation parentheses when AND and OR are mixed, disabled conditions
 * struck through and skipped, and matched lines and groups coloured as the
 * rule editor's Test Media colours them.
 *
 * Shared by the page's server render (the initial state) and its script
 * (every change after), so the two always draw the same preview.
 */

export type Connector = "AND" | "OR";

export interface DemoRule {
  /** The Logic Preview line, as the app writes it. */
  text: string;
  field: string;
  operator: string;
  value: string;
  test: (item: DemoItem) => boolean;
}

export interface DemoItem {
  id: string;
  title: string;
  detail: string;
  playCount: number;
  addedDaysAgo: number;
  resolution: string;
}

export interface DemoState {
  /** Connector of rules 1 and 2 (rule 0 has none). */
  connectors: Connector[];
  enabled: boolean[];
  /** The sample item tested, or null for none. */
  itemId: string | null;
}

export const DEMO_RULES: DemoRule[] = [
  {
    text: "Play Count = 0",
    field: "Play Count",
    operator: "Equals",
    value: "0",
    test: (item) => item.playCount === 0,
  },
  {
    text: "Date Added > ago 365 days",
    field: "Date Added",
    operator: "More Than X Days Ago",
    value: "365",
    test: (item) => item.addedDaysAgo > 365,
  },
  {
    text: 'Resolution = "720P"',
    field: "Resolution",
    operator: "Equals",
    value: "720P",
    test: (item) => item.resolution === "720P",
  },
];

export const DEMO_ITEMS: DemoItem[] = [
  {
    id: "ocean",
    title: "The Ancient Ocean",
    detail: "0 plays · added 2 years ago · 720P",
    playCount: 0,
    addedDaysAgo: 730,
    resolution: "720P",
  },
  {
    id: "apex",
    title: "Apex Horizon",
    detail: "3 plays · added 3 years ago · 720P",
    playCount: 3,
    addedDaysAgo: 1100,
    resolution: "720P",
  },
  {
    id: "surface",
    title: "Below the Surface",
    detail: "0 plays · added 4 months ago · 4K",
    playCount: 0,
    addedDaysAgo: 120,
    resolution: "4K",
  },
];

export const INITIAL_DEMO_STATE: DemoState = {
  connectors: ["AND", "AND"],
  enabled: [true, true, true],
  itemId: "ocean",
};

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Evaluates the group the way the engine does: enabled conditions only,
 * combined left to right, each by its own connector. Returns the overall
 * result and the running result after each enabled condition.
 */
export function evaluateDemo(state: DemoState, item: DemoItem) {
  const running: (boolean | null)[] = DEMO_RULES.map(() => null);
  let result: boolean | null = null;
  DEMO_RULES.forEach((rule, i) => {
    if (!state.enabled[i]) {
      running[i] = result;
      return;
    }
    const pass = rule.test(item);
    if (result === null) result = pass;
    else if (i > 0 && state.connectors[i - 1] === "OR") result = result || pass;
    else result = result && pass;
    running[i] = result;
  });
  // An empty group matches everything, as in the app.
  return { matches: result ?? true, running };
}

/** The Logic Preview's inner HTML for a state. */
export function renderDemoPreview(state: DemoState): string {
  const item = DEMO_ITEMS.find((i) => i.id === state.itemId) ?? null;
  const evaluation = item ? evaluateDemo(state, item) : null;

  // As the generator: every condition is listed (disabled ones struck
  // through), and mixed connectors add evaluation parentheses that close
  // after items 1 .. n-2.
  const connectors = DEMO_RULES.slice(1).map((_, i) => state.connectors[i]);
  const mixed = new Set(connectors).size > 1;
  const evalCount = mixed ? DEMO_RULES.length - 2 : 0;

  const line = (cls: string, depth: number, text: string) =>
    `<div class="qd-line ${cls}" style="--depth: ${depth}">${escapeHtml(text)}</div>`;

  // Evaluation ranges open together at the top, outermost first; range p
  // closes after item n-2-p, so the innermost closes first.
  let body = "";
  for (let p = 0; p < evalCount; p++) {
    const running = evaluation?.running[DEMO_RULES.length - 2 - p];
    const tone = !evaluation ? "" : running ? " qd-eval-pass" : " qd-eval-fail";
    body += `<div class="qd-eval${tone}">` + line("qd-paren", 1, "(");
  }
  DEMO_RULES.forEach((rule, i) => {
    if (i > 0) {
      body += line(`qd-connector${state.enabled[i] ? "" : " qd-off"}`, 1, state.connectors[i - 1]);
    }
    const off = !state.enabled[i];
    const matched = !off && item ? rule.test(item) : false;
    body += line(`qd-rule${off ? " qd-off" : ""}${matched ? " qd-hit" : ""}`, 1, rule.text);
    if (mixed && i >= 1 && i <= DEMO_RULES.length - 2) {
      body += line("qd-paren", 1, ")") + "</div>";
    }
  });

  const groupTone = !evaluation ? "" : evaluation.matches ? " qd-group-pass" : " qd-group-fail";
  return (
    `<div class="qd-group${groupTone}">` +
    line("qd-paren qd-head", 0, "WHERE (") +
    body +
    line("qd-paren qd-head", 0, ")") +
    "</div>"
  );
}

/** The result line under the preview. */
export function renderDemoResult(state: DemoState): string {
  const item = DEMO_ITEMS.find((i) => i.id === state.itemId);
  if (!item) return "";
  const { matches } = evaluateDemo(state, item);
  return matches
    ? `<span class="qd-result qd-result-pass">Matches</span> ${escapeHtml(item.title)} would be in the results`
    : `<span class="qd-result qd-result-fail">No match</span> ${escapeHtml(item.title)} would be left out`;
}
