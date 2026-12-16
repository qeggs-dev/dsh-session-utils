/**
 * Session Utils concept documentation, exposed both as runtime skills and
 * through the `session_utils_docs` tool. Model-facing text is English.
 *
 * @module @qeggs-dev/dsh-session-utils/concepts
 */

/** Short orientation returned as the `initialPrompt` of `session_utils_docs`. */
export const INITIAL_PROMPT = [
  'Session Utils gives you Git-like tools for DeepSeek Harness Sessions and their subagent trees.',
  'Use session_list or session_info to orient yourself, and state a short description of why you are calling every tool.',
  'Session references accept local Session ids, readable DSH agent names (lead, agent-1, agent-1/worker), legacy parent/child id paths, and the relative local:self, local:parent and local:parent/<sibling> forms.',
  'The concept skills below explain the model. Load one with the skill tool when its concept matters; this prompt and its index are available again from session_utils_docs.'
].join(' ')

/** Separate model-facing concept skills registered by the plugin. */
export const CONCEPT_SKILLS = Object.freeze([
  {
    name: 'session-utils-sessions',
    description: 'What a Session means in Session Utils, how Session tools are grouped, and which defaults apply when session_id is omitted.',
    whenToUse: 'Use before choosing among Session Utils tools or when unsure whether an operation targets a Session, a workspace, or the caller itself.',
    content: [
      '# Session Utils: Sessions',
      '',
      'A DSH Session is a durable conversation with its own Agent identity, workspace, permission mode, metadata, and event log. A top-level Session is the root of its own tree. A subagent is a Session that lives below such a root and can be continued or inspected through its Session.',
      '',
      'Session Utils is a family of tools over that model:',
      '',
      '- Inspect: `session_list`, `session_info`, `session_exists`, `session_active`, `session_last_step`, `session_total_usage`, `session_search`, and `session_subagent_list` read state without changing it.',
      '- Communicate: `session_send`, `session_wait`, `session_stop`, `session_cancel`, `session_jump_wait`, `session_cancel_wait`, `session_cancel_sleep`, and `session_acquiesce_and_continue` address work already in a Session.',
      '- Lifecycle and metadata: `session_create`, `session_set_info`, `session_fork`, `session_export`, `session_import`, `session_archive`, `session_unarchive`, `session_pin`, and `session_move` manage a Session over time.',
      '- Authority: `session_access` changes a Session sandbox permission; `session_approval_pass` handles another Session pending approvals.',
      '',
      'Most tools take `session_id`. Tools documented as omitting it meaning "the caller" use the calling Agent own Session by default; inside a subagent that is the subagent own Session, not the root. Every tool still requires a non-empty `description` stating the purpose.',
      '',
      'Tools act on the requested object and do not switch the user view. To choose the right Session reference, read `session-utils-references`; to navigate a subagent tree, read `session-utils-subagents`; for approval and workspace rules, read `session-utils-approvals`.'
    ].join('\n')
  },
  {
    name: 'session-utils-references',
    description: 'Session reference grammar: ids, readable DSH agent names, namespaces, local:self, local:parent and local:parent/<sibling>.',
    whenToUse: 'Use whenever a session_id or parent_session_id must be formed, especially for the caller itself, a parent, a sibling, or a named subagent.',
    content: [
      '# Session Utils: Session references',
      '',
      'A Session reference is the string given to a Session ID parameter such as `session_id` or `parent_session_id`. The built-in `local` namespace is the default; `<namespace>:<ref>` selects another registered provider. Only local references have the forms below.',
      '',
      '## Caller shortcuts',
      '',
      '- `local:self` (exact literal, surrounding whitespace ignored) expands to the calling Agent Session id. It works in `session_id` and `parent_session_id`, including through the plugin API and built-in local provider. A bare `self` is not this alias.',
      '- `local:parent` resolves to the caller immediate parent Session. It requires a subagent caller. When the caller is already a top-level Session, it fails with an error saying the current Session is already the top-level Session and has no parent.',
      '- `local:parent/<sibling>` resolves a child of that parent: a sibling of the caller (or a descendant below a sibling). `<sibling>` may be a readable DSH agent name/path relative to the parent, or a real Session id. The trailing part must not be empty. `local:parent/` navigation is available only for subagent callers.',
      '',
      '## Readable agent names',
      '',
      'DSH gives each subagent a model-facing name. The root is `lead`; a direct child might be `agent-1`; a descendant full name is the slash-separated path from the root, such as `agent-1/worker`. Names are resolved in the calling Agent own subagent tree. A single token that is not a name stays a Session id, exactly like DSH `resolveName`; an unmatched slash path fails. Session Utils also accepts an optional `lead/` prefix before a descendant path. See `session-utils-subagents`.',
      '',
      '## Legacy id paths',
      '',
      'Explicit id paths remain supported: nested `<root-id>/<child-id>/<grandchild-id>` requires each segment to be the previous one direct child; flattened `<root-id>/<descendant-id>` accepts any descendant below the first id. Both forms are validated against the parent chain. They apply only to local references; a non-local `<namespace>:` reference is handed to that provider with the rest of the reference unchanged.',
      '',
      'When a literal Session id and a readable name could both be considered, readable names are resolved first; an unresolved single token is then treated as a Session id. Use `session_subagent_list` to see both the id (`sessionId`) and readable fields.'
    ].join('\n')
  },
  {
    name: 'session-utils-subagents',
    description: 'The DSH subagent tree model: readable agent names and paths, parent and sibling concepts, listing, spawning, and restrictions.',
    whenToUse: 'Use when working with subagents, interpreting session_subagent_list rows, or deciding how to address a parent, sibling, child, or the tree root.',
    content: [
      '# Session Utils: Subagent trees',
      '',
      'DSH arranges delegated Agents as a tree rooted at a top-level Session. Every cataloged child has a name unique among its creator children. A valid child name is 1 to 32 lower-case letters, digits, or hyphens starting with a letter, and it is not `lead`. Omission picks the first free `agent-N`. The root model-facing name is always `lead`.',
      '',
      'A descendant full readable name is its slash-separated path from the root without a `lead/` prefix: `agent-1`, then `agent-1/worker`, and so on. Sibling-unique segments make full paths unique within one tree. Historical unnamed entries fall back to their Session id. Names are scoped to a tree: the same readable name in another tree is a different Agent.',
      '',
      '`session_subagent_list({ session_id })` lists the direct subagents of a Session. Each row includes `sessionId`, the legacy address `ref` (parent-id/child-id), and, when the DSH catalog can supply it, `path`, `name`, `label`, `mode`, `activity`, `depth`, and `hasChildren`. It lists children of the addressed Session; to inspect a subagent itself use `session_info`.',
      '',
      'Navigate from inside a subagent: `local:parent` is its immediate parent Session, and `local:parent/<sibling>` is a sibling by readable name/path relative to that parent or by Session id. A top-level caller has no parent: `local:parent` reports that the current Session is already the top-level Session. Readable names (for example `agent-2` or `agent-1/worker`) also work directly in Session ID parameters and resolve within the caller tree.',
      '',
      '`session_create({ parent_session_id, text, title? })` spawns a subagent under the parent Session (the parent must be able to host one); plain `session_create` creates a top-level Session instead. Many Session tools accept a subagent only when addressed through a readable name or explicit path, not as a bare id; some operations (waiting for yourself, archiving/moving yourself, plain subagent pinning) still refuse their target for safety. See `session-utils-references` for the full grammar and `session-utils-approvals` for write authority.'
    ].join('\n')
  },
  {
    name: 'session-utils-approvals',
    description: 'Purpose descriptions, approvals, sandbox permission, workspace boundaries, and safe write expectations in Session Utils.',
    whenToUse: 'Use before a Session Utils write, whenever an approval prompt appears, or when deciding whether a call needs authority.',
    content: [
      '# Session Utils: Approvals and authority',
      '',
      'Every Session Utils tool call requires a non-empty `description` of at most 500 characters on one line. It is shown on approval cards and echoed as `purpose` in the result. Say what the call will do and why, without hiding an irreversible or cross-Session effect.',
      '',
      'Read tools default to no approval. Write tools such as create, send, set metadata, fork, archive, pin, move, access, export, import, and workspace mutation ask for approval by default. A caller already at `danger-full-access` is authorized by its session permission instead. The plugin settings page can toggle per-tool approval defaults; explicit approval requests still follow DSH sandbox and approval policy.',
      '',
      'Workspace boundaries apply to writes and cross-workspace reads: a caller normally acts inside its own workspace, and tools that permit a cross-workspace target require an explicit authority or workspace grant where documented. Do not try to bypass a refusal through another tool.',
      '',
      'Session Utils is not silent: commands report whether they changed state (for example `changed`, `reused`, `waitedMs`, or `self`) and failures are errors. Prefer a read to confirm the target and scope before a broad write. No-op operations (an already-set title, an already-unarchived Session) avoid asking for approval when documented.'
    ].join('\n')
  }
])

/** The routing index returned to the model by `session_utils_docs`. */
export function conceptSkillIndex() {
  return CONCEPT_SKILLS.map((skill) => ({
    name: skill.name,
    description: skill.description,
    ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse })
  }))
}
