# AgentPWA interface guidelines

**[日本語版はこちら](ui-guidelines.ja.md)** · [Documentation](README.md)

## Decide what to show

Ask **whether missing the information would change the user’s next decision or action**. In lists, keep names legible and avoid squeezing them to make room for status text.

| What the user needs | How to show it | Examples |
|---|---|---|
| Awareness without action | An icon or color marker with an accessible name. Avoid repeating it in text. | Compaction in progress or complete, pinned item |
| Details on demand | A hover hint and a way to find the same information by touch or keyboard in the session or details | Compaction time and trigger, working directory |
| Information needed to decide or respond | Visible text with the essential parts intact. Color and hover alone are insufficient. | Compaction failure, action and target in an approval, question text, irreversible consequences |

In the left session list, show compaction in progress and failure. Remove the marker on success. Keep the success marker in phone lists and in the conversation. Where known, show token counts before and after compaction and the percentage saved on the divider. Expand it for details and the summary. Give markers screen reader labels.

Before adding permanent text, check that it meets the decision criterion. Test long names with multiple markers at narrow widths. Essential text must remain visible and extra details accessible without hover.

## Compact flat design

See [todoViews.css](../packages/web/src/components/todo/todoViews.css) and [TodoControls.tsx](../packages/web/src/components/todo/TodoControls.tsx) for Todo and parts list examples. Apply the same principles to other lists and viewers.

- **Search and input**. Use [SearchField](../packages/web/src/components/ListControls.tsx) with a transparent icon and input background and an underline for list searches. Forms and composers use `--field-bg` and `--field-rule`.
- **Action labels**. Omit redundant text next to obvious controls such as **+**. Keep the action name accessible to screen readers and on hover. Retain text that identifies the target group or the action being confirmed.
- **Order**. Put the current item and switcher first. Follow with view tabs, search, filters and display settings. Put grouping and column selection for the same data in the settings on the right.
- **Surfaces**. Separate ordinary buttons, tabs and cards with background, spacing and font weight. Omit borders and shadows. Use one thin horizontal rule between table rows. Lighten active surfaces one step. Preserve distinctions among confirmation, errors and destructive actions.
- **Multiline input**. Use [Textarea](../packages/web/src/components/Textarea.tsx) with the list scrollbar. Set `autoGrow` to size it to the content and define minimum and maximum heights in CSS.
- **Feedback**. Use blue and an underline for selection, directional arrows for sort order and filled icons for active filters. Use a subtle hover background, a 2 px keyboard focus outline for panes and buttons, and a caret in text and search fields. Give icon buttons accessible names and hints.
- **Density**. Desktop targets are 34 px headers, 30 px column headers, 28 px rows and 12–13 px body text. In narrow panes, use two lines for name and details. Open details from the entire row. Measure the pane itself. Remove redundant descriptions, spacing and boxes before truncating text or shrinking touch targets.
- **Hierarchy**. Indent 8 px per level as in the session list. Blend the project color into the background. Use 2 px at 68% for the first trunk and 1 px at 57% below it. Stop at the center of the last visible child. Count visible siblings after expansion, search and inclusion of related records.
- **Consistency**. Give each column one sort control cycling through ascending, descending and off, and one filter. Keep common and advanced conditions together and editable from the column. Apply display choices immediately. Preserve existing save behavior for data edits and creation.

## Status and notifications

Use `statusView` from `lib/format.ts` in sessions, lists and linked Todo sessions. Avoid deriving labels from rank. Yellow means pending approval, purple a question, blue unread and green working. Distinguish starting, stopped, idle and read later. Archived status takes precedence.

- Use ranks 1–3 for **対応待ち** (needs attention), including approvals, questions and unread completions. Use the same set for badges and navigation.
- **許可・質問** (approvals and questions) covers unresolved cards, including questions marked for later.
- For AI operations use **許可** (allow) and **拒否** (deny). For device and user access use **許可** (allow) and **取り消す** (revoke).
- Use **キャンセル** (cancel) to abandon edits, **オフにする** (turn off) to disable notifications and **非表示にする** / **再表示する** (hide / show again) for projects.

## Editing and confirmation

- Distinguish settings that apply immediately from forms confirmed with Save or Add. Put Cancel on the left and confirmation on the right.
- Save existing Todo items per field. Use LongInput for long text in tables, details and questions. Save on blur or Ctrl/⌘+Enter and cancel with Esc. Submit all fields together with Create only for new records.
- Keep local drafts per session and first instructions per project and AI. Preserve them after failed sends.
- Warn before irreversible effects such as stopping work. Toast action labels must describe exactly what can be undone.

## Screens and input devices

- Use `useDialog` for modals. Move focus inside and trap Tab. Handle Esc in order of active text composition, current edit and frontmost screen. Restore focus on close.
- Use `styles.css` variables for colors, type, spacing and control heights. Small, standard and large sizes are 28, 36 and 44 px. Give primary touch targets 44 px without overlap.
- Make the same actions reachable from desktop and tablet panes and full-screen phone views. Provide alternatives to hover and reveal detailed settings instructions on demand.
- Test long text, empty search results, unread items, stacked dialogs and keyboard navigation at phone, tablet and desktop widths.
