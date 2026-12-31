import {
  executeAgentTool,
  listAgentMonitors,
  startAgentMonitor,
  stopAgentMonitor,
} from '@/lib/agentTools'
import { useCoworkConfig } from '@/hooks/useCoworkConfig'
import {
  ASK_TOOL_NAME,
  PLAN_DENIED_MEMORY_OPS,
  PLAN_DENIED_TOOLS,
  TASK_TOOL_NAME,
  TODO_TOOL_NAME,
} from '@/lib/coworkTools'
import {
  MONITOR_TOOL_NAME,
  monitorSpecFromArgs,
  type MonitorLane,
} from '@/lib/coworkMonitor'
import type { TorSeenUrls } from '@/lib/torSeenUrls'
import type { PendingToolCall, ToolOutcome } from '@/lib/coworkRunner'
import { WEB_TOOL_NAMES, executeWebTool } from '@/lib/webSearchTool'
import { TOR_TOOL_NAMES, executeTorTool } from '@/lib/torSearchTool'
import { useTorSearchConfig } from '@/hooks/useTorSearchConfig'
import {
  EXECUTE_PLAN_LABEL,
  EXIT_PLAN_LABEL,
  KEEP_PLANNING_LABEL,
  PLAN_REVIEW_QUESTION_ID,
} from '@/lib/coworkPrompt'

const ALLOW_ONCE = 'Allow once'

export type DispatchContext = {
  sessionId: string
  readOnlyFolder: string | null
  planMode: boolean
  /** Request-owned failure history. Omitted by children, which cannot plan. */
  failedReadPaths?: Set<string>
  /** Mirrors the advertised set. Refused when off, so a call to a tool that was
   * never advertised cannot reach the network the user switched off. */
  webSearch: boolean
  /** Mirrors the advertised Tor set. */
  torSearch?: boolean
  /** Session-scoped Tor Taint Guard ref shared across parent and subagents. */
  torTainted?: { current: boolean }
  /** Addresses the session has seen over Tor or from the user, shared the same
   * way: the only ones `tor_fetch` opens once tainted. */
  torSeen?: TorSeenUrls
  /** Applies one `todo` operation and persists the result. */
  onTodo: (input: unknown) => Promise<ToolOutcome>
  /** Suspends until the user answers, or the run is aborted. */
  onAsk: (toolCallId: string, input: unknown) => Promise<ToolOutcome>
  /** Runs a nested subagent to completion. */
  onTask: (toolCallId: string, input: unknown) => Promise<ToolOutcome>
  /** The session's monitor lane; `null` for a subagent's dispatch, which
   * refuses the tool (a child has no turn of its own for a match to start). */
  monitors: MonitorLane | null
}

const MAX_TARGET = 2000

/** What a guarded call would do, for the question: a yes to a bare tool name is
 * a yes to anything. One line and bounded, since the model wrote it. */
function taintedCallTarget(call: PendingToolCall): string {
  const input =
    call.input && typeof call.input === 'object'
      ? (call.input as Record<string, unknown>)
      : {}
  // The one argument that says it all for a tool we know; everything for any
  // other (a note, a skill, a file), where the rest is what would be kept.
  const key = ['command', 'url', 'query'].find(
    (k) => typeof input[k] === 'string' && input[k].trim() !== ''
  )
  const known =
    call.toolName === 'shell' || leavesOverNormalNetwork(call.toolName)
  const value =
    known && key ? String(input[key]) : JSON.stringify(input)
  if (value === '{}') return ''
  const line = value
    .replace(/\s+/g, ' ')
    // Invisible and direction-changing characters, which would make it read as
    // something else.
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim()
  return line.length > MAX_TARGET
    ? `${line.slice(0, MAX_TARGET)}… [${line.length - MAX_TARGET} more characters not shown]`
    : line
}

/** Tools that reach the normal network, and so show the user's real IP.
 * `screenshot` opens a page in a webview, which loads whatever it links. */
const leavesOverNormalNetwork = (toolName: string): boolean =>
  WEB_TOOL_NAMES.has(toolName) || toolName === 'screenshot'

/** Whether Tor Taint Guard asks before this call, once the session is tainted. */
function isGuardedWhenTainted(call: PendingToolCall): boolean {
  return (
    PLAN_DENIED_TOOLS.has(call.toolName) ||
    // Over the normal network: an address a Tor page chose would see the
    // user's real IP.
    leavesOverNormalNetwork(call.toolName) ||
    // A note outlives the session, and a page's instructions with it.
    (call.toolName === 'memory' &&
      !['view', 'search'].includes(memoryOp(call.input)))
  )
}

/** Ask the user for explicit per-call approval when Tor Taint Guard is active. */
async function confirmTaintedCall(
  call: PendingToolCall,
  ctx: DispatchContext
): Promise<boolean> {
  const target = taintedCallTarget(call)
  const outcome = await ctx.onAsk(`tor-taint-${call.toolCallId}`, {
    questions: [
      {
        id: 'tor_taint_confirm',
        question:
          `Tor Taint Guard: allow \`${call.toolName}\` after reading untrusted Tor content?` +
          (leavesOverNormalNetwork(call.toolName)
            ? ' It uses the normal network, so a site it loads sees your real IP.'
            : '') +
          (target ? `\n\n${target}` : ''),
        options: [
          { label: ALLOW_ONCE, description: `Run ${call.toolName} for this call only` },
          { label: 'Deny', description: 'Block this call' },
        ],
      },
    ],
  })
  if (outcome.isError) return false
  // Only the option itself, picked: not the words turning up in a typed reply.
  try {
    const answers: unknown = JSON.parse(outcome.output)
    return (
      Array.isArray(answers) &&
      answers.length === 1 &&
      !answers[0]?.custom_input &&
      Array.isArray(answers[0]?.selected) &&
      answers[0].selected.length === 1 &&
      answers[0].selected[0] === ALLOW_ONCE
    )
  } catch {
    return false
  }
}

/**
 * Refusal text for a tool plan mode withholds.
 *
 * Withholding alone is not authoritative — a model can emit a call to a tool
 * that was never advertised, and the SDK still surfaces it — so the dispatcher
 * refuses by name too. The wording tells the model what to do instead, or it
 * simply retries.
 */
function planRefusal(toolName: string): ToolOutcome {
  return {
    output:
      `The \`${toolName}\` tool is disabled in plan mode, which is read-only. ` +
      'Finish investigating, stage the plan with the `todo` tool, then call ' +
      '`ask` for plan review.',
    isError: true,
  }
}

/** Refusal text for a `memory` op that changes the store in plan mode. */
function planMemoryRefusal(op: string): ToolOutcome {
  return {
    output:
      `The \`memory\` op \`${op}\` is disabled in plan mode, which is read-only. ` +
      'Only `view` and `search` work; stage the memory change in the plan.',
    isError: true,
  }
}

// A model may try to create a missing file through `read` when write is
// withheld. Keep the filesystem error, but explain the approval path at the
// failure itself so the next step can recover instead of repeating the read.
const PLAN_READ_FAILURE_GUIDANCE =
  'Plan mode is enabled: file creation and editing are disabled. ' +
  'The read tool only reads existing files; it cannot create a missing output file. ' +
  'Do not retry the same failed read or try to write through a read-only tool. ' +
  'If this is a file you intend to create, stage its creation with todo ' +
  `(or keep the existing plan), then call ask with question id ${PLAN_REVIEW_QUESTION_ID} ` +
  `and options ${EXECUTE_PLAN_LABEL}, ${KEEP_PLANNING_LABEL}, ${EXIT_PLAN_LABEL}. ` +
  'Wait for approval before implementation.'

async function toolFailure(
  call: PendingToolCall,
  error: string,
  ctx: DispatchContext
): Promise<ToolOutcome> {
  let output = error
  if (ctx.planMode && call.toolName === 'read') {
    output += `\n\n${PLAN_READ_FAILURE_GUIDANCE}`
    const path = readPath(call.input)
    if (path && ctx.failedReadPaths) {
      if (ctx.failedReadPaths.has(path)) {
        // User review is an enforced pause, not another instruction the model
        // can ignore. Keep planning grants a fresh attempt at this path.
        ctx.failedReadPaths.delete(path)
        const review = await ctx.onAsk(call.toolCallId, {
          questions: [
            {
              id: PLAN_REVIEW_QUESTION_ID,
              question: `Reading "${path}" failed again: ${error}. Review the plan before continuing.`,
              options: [
                { label: EXECUTE_PLAN_LABEL },
                { label: KEEP_PLANNING_LABEL },
                { label: EXIT_PLAN_LABEL },
              ],
            },
          ],
        })
        output += `\n\nPlan review response: ${review.output}`
      } else {
        ctx.failedReadPaths.add(path)
      }
    }
  }
  return { output, isError: true }
}

function memoryOp(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const op = (input as { op?: unknown }).op
  return typeof op === 'string' ? op : ''
}

function readPath(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const path = (input as { path?: unknown }).path
  return typeof path === 'string' ? path : undefined
}

/**
 * One `monitor` op. The watcher runs in Rust; this routes the call and keeps
 * the session's `MonitorLane` in step, so matches queue as pings and the rail
 * tracks each watcher.
 */
async function runMonitorOp(
  input: unknown,
  ctx: DispatchContext
): Promise<ToolOutcome> {
  const monitors = ctx.monitors
  if (!monitors) {
    return {
      output: 'The monitor belongs to the agent that dispatched you.',
      isError: true,
    }
  }
  const args = (input ?? {}) as { op?: unknown; monitor_id?: unknown }
  const op = typeof args.op === 'string' ? args.op : ''
  if (op === 'start') {
    const started = await startAgentMonitor(
      ctx.sessionId,
      input,
      (update) => monitors.update(update),
      ctx.readOnlyFolder,
      useCoworkConfig.getState().networkEnabled,
      // Cowork mounts the attached folder writable (shared-folder mode).
      true
    )
    if (!started.isError)
      monitors.started(started.output, monitorSpecFromArgs(input))
    return { output: started.output, isError: started.isError }
  }
  if (op === 'stop') {
    const monitorId = typeof args.monitor_id === 'string' ? args.monitor_id : ''
    const result = await stopAgentMonitor(ctx.sessionId, monitorId)
    monitors.stopped(monitorId, result)
    return { output: result, isError: result.startsWith('ERROR') }
  }
  if (op === 'list') {
    return { output: await listAgentMonitors(ctx.sessionId) }
  }
  return { output: `ERROR: unknown monitor op '${op}'`, isError: true }
}

/**
 * Route one tool call. Always resolves: a rejection here would abort the run,
 * where the model can usually recover from being told what went wrong.
 */
export async function dispatchCoworkTool(
  call: PendingToolCall,
  ctx: DispatchContext
): Promise<ToolOutcome> {
  const { toolName } = call

  if (ctx.planMode && PLAN_DENIED_TOOLS.has(toolName)) {
    return planRefusal(toolName)
  }
  if (ctx.planMode && toolName === 'memory') {
    const op = memoryOp(call.input)
    if (PLAN_DENIED_MEMORY_OPS.has(op)) return planMemoryRefusal(op)
  }

  try {
    if (toolName === TODO_TOOL_NAME) return await ctx.onTodo(call.input)
    if (toolName === ASK_TOOL_NAME) {
      const answer = await ctx.onAsk(call.toolCallId, call.input)
      if (!answer.isError) ctx.torSeen?.noteAskAnswer(answer.output)
      return answer
    }
    if (toolName === TASK_TOOL_NAME) {
      return await ctx.onTask(call.toolCallId, call.input)
    }
    if (toolName === MONITOR_TOOL_NAME) {
      const op =
        call.input && typeof call.input === 'object'
          ? (call.input as { op?: unknown }).op
          : undefined
      if (
        op === 'start' &&
        ctx.torTainted?.current &&
        useTorSearchConfig.getState().taintGuard
      ) {
        const confirmed = await confirmTaintedCall(call, ctx)
        if (!confirmed) {
          return {
            output: 'Tool execution denied by user (Tor Taint Guard).',
            isError: true,
          }
        }
      }
      return await runMonitorOp(call.input, ctx)
    }

    if (TOR_TOOL_NAMES.has(toolName)) {
      if (!ctx.torSearch) {
        return {
          output:
            `The \`${toolName}\` tool is off: Tor / Deep Web search is disabled in ` +
            'Settings.',
          isError: true,
        }
      }
      // Recorded whatever the guard's setting: it also decides whether what is
      // shown here may load images or open links (`isTorTainted`).
      // The call itself is judged by what was read before it.
      const tainted = ctx.torTainted?.current
      if (ctx.torTainted) ctx.torTainted.current = true
      const tor = await executeTorTool(toolName, call.input ?? {}, {
        seen: ctx.torSeen,
        tainted,
      })
      if (tor.error) return { output: tor.error, isError: true }
      return {
        output:
          typeof tor.content === 'string'
            ? tor.content
            : JSON.stringify(tor.content ?? ''),
      }
    }

    // Tor Taint Guard: once untrusted Tor data has entered this session, these
    // need the user's yes for each call.
    if (
      ctx.torTainted?.current &&
      useTorSearchConfig.getState().taintGuard &&
      isGuardedWhenTainted(call) &&
      !(WEB_TOOL_NAMES.has(toolName) && !ctx.webSearch)
    ) {
      const confirmed = await confirmTaintedCall(call, ctx)
      if (!confirmed) {
        return {
          output: `The \`${toolName}\` tool was denied by user (Tor Taint Guard).`,
          isError: true,
        }
      }
    }

    if (WEB_TOOL_NAMES.has(toolName)) {
      if (!ctx.webSearch) {
        return {
          output:
            `The \`${toolName}\` tool is off: web access is disabled in ` +
            'Settings. Work from what you can read locally.',
          isError: true,
        }
      }
      const web = await executeWebTool(toolName, call.input ?? {})
      if (web.error) return { output: web.error, isError: true }
      return {
        output:
          typeof web.content === 'string'
            ? web.content
            : JSON.stringify(web.content ?? ''),
      }
    }

    // `'thread'`: a Cowork conversation is a thread, and the migration copied
    // its sandbox to threads/<id>, so that is where its files live and what the
    // thread sweep keeps. (Spelled out because `scope` precedes the arguments
    // after it.) The network flag follows Cowork's own
    // setting (on by default), read per call so a toggle in Settings applies to
    // the next command; chat's shell stays network-closed regardless.
    // The attached folder is writable on this surface: Cowork's shared folder
    // takes writes and edits in place, unlike chat's read-only attachment.
    // The attached folder is also the skill-overlay project, so the folder's
    // own skills reach the agent on top of the permanent store (#8879).
    const result = await executeAgentTool(
      toolName,
      call.input,
      ctx.sessionId,
      ctx.readOnlyFolder,
      'thread',
      useCoworkConfig.getState().networkEnabled,
      true,
      ctx.readOnlyFolder
    )
    if (result.error) return await toolFailure(call, result.error, ctx)
    if (toolName === 'read') {
      const path = readPath(call.input)
      if (path) ctx.failedReadPaths?.delete(path)
    }
    return {
      output:
        typeof result.content === 'string'
          ? result.content
          : JSON.stringify(result.content ?? ''),
      diff: result.diff,
      images: result.images,
    }
  } catch (e) {
    return toolFailure(call, e instanceof Error ? e.message : String(e), ctx)
  }
}
