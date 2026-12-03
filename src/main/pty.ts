import type { IpcMain, BrowserWindow, MessagePortMain } from 'electron'
import { app, MessageChannelMain } from 'electron'
import { isForeignSender } from './ipcGuard'
import { acquireProc, configurePtyHostBridge, tryDaemonReattach } from './ptyHost/bridge'

// PTY-host daemon (DESIGN.md 2026-07-12): sessions optionally live in a detached daemon so they
// survive update installs and crashes. The daemon hands back IPty-SHAPED proxies (D4), so all
// the session bookkeeping in this file — park/adopt, lifecycle heuristics, killTree, rings —
// operates on daemon sessions unchanged. The glue (gate, survivor list, acquire, reattach,
// boot + quit-drain wiring) lives in ./ptyHost/bridge (max-lines ratchet).
import { buildSpawnEnv, shellSpawnArgs, syncRecapHook, type RecapEnvProvider } from './ptySpawnEnv'
import { isFlickerFree } from './terminalDisplayConfig'
import { execFile } from 'node:child_process'
import * as pty from 'node-pty'
import { parsePortsFromOutput } from './portDetect'
import { maybeEnsureClaudeHook, forgetBootDirs, clearBootDirs } from './claudeBootDetect'
import {
  MAX_OUTPUT_PAGE,
  pageOutput,
  stripAnsi,
  createRing,
  pushRing,
  readRing,
  readRingSince,
  readRingReplay,
  readRingSinceReplay,
  type OutputPage,
  type OutputRing
} from './ptyOutput'
import { createChunkBatcher, drainBatch, ownedPort } from './ptyDataBatch'
import { readTerminalSnapshotAsync } from './terminalSnapshot'
import { enumerateShells, resolveShell, resolveSpawnCwd } from './ptyShells'
import { getCurrentDir } from './projectStore'
import { createPasteModeTracker } from './ptyPasteMode'
import { attachPortInput, clampSpawnDim } from './ptyResize'
import type { PtyLifecycleEmitter } from './ptyLifecycle'
import * as ptyLC from './ptyLifecycleMonitor'
import * as residue from './ptyExitResidue'
import {
  countProjectSessionsCore,
  projectActivityAtCore,
  projectSessionPidsCore
} from './ptyProjectStats'

// T-F1: the Context Tier-2 summary loop reads a terminal's runtime via getTerminalRuntime (below).
// Type-only import (erased at runtime → no coupling to the LLM stack) so the returned shape is
// guaranteed to match what createSummaryLoop expects.
import type { TerminalRuntime } from './summaryLoop'

// Re-export the exit-residue read surface so terminalIpc's `./pty` import path stays stable after
// the store moved to ./ptyExitResidue (extracted for the max-lines ratchet).
export { takeExitResidue, type ExitResidue } from './ptyExitResidue'

/**
 * Terminal data plane lives on a MessagePort (binary-ish, high-volume PTY
 * output). Control (spawn/kill) is plain IPC. This is the architecture the
 * real Terminal board uses in Phase 2.1 — Phase 0 proves the bridge works.
 *
 * Spawn the SHELL, not the agent: a `launchCommand` (free-text, any agentic
 * CLI) is written as the FIRST PTY line so the agent inherits the user's PATH /
 * profile / auth from the shell. Lifecycle STATE (`spawning` → `running` →
 * `exited` / `spawn-failed`) is pushed back to the renderer over the SAME
 * MessagePort as `{ t: 'state', … }` so the board can render its identity pill.
 */

// attachPortInput (the SINGLE renderer→PTY write guard) lives beside its clamp helpers in
// ptyResize.ts (max-lines doctrine); re-exported so pty.test.ts and this module's import
// sites keep their './pty' path.
export { attachPortInput } from './ptyResize'

export interface SpawnOpts {
  id: string
  shell?: string
  args?: string[]
  cwd?: string
  cols?: number
  rows?: number
  /** Free-text agentic CLI to launch as the first PTY line (e.g. `claude`). */
  launchCommand?: string
  /**
   * Desktop-notifications P3 opt-out: the board's `monitorActivity` flag (schema v10). `false`
   * silences BOTH generic-PTY lifecycle signals for this session — the exit → done/error notify
   * and the idle-at-prompt → needs-input heuristic. Absent ⇒ monitored (opt-out, not opt-in).
   */
  monitorActivity?: boolean
  /**
   * v20 OpenRouter routing intent (maintainer-private, compile-gated __TERMINAL_OPENROUTER__).
   * Structural mirror of ptySpawnEnv's OpenRouterSpawnIntent, forwarded verbatim into
   * buildSpawnEnv; inert unless a gated build wired a key provider (llmIpc). The key itself
   * NEVER crosses this IPC — MAIN resolves it from the encrypted store.
   */
  openRouter?: { enabled: boolean; model?: string }
  /**
   * WS-3: the board's workspace id (absent ⇒ project-level). Only an id: MAIN resolves the root from
   * its OWN workspace mirror and validates `cwd` against it (`ptyShells.resolveSpawnCwd`).
   */
  workspaceId?: string
}

/** Lifecycle state pushed to the renderer over the data plane (2.1). */
export type PtyState = 'spawning' | 'running' | 'exited' | 'spawn-failed'

/** Park a deleted terminal's process this long before reaping it (#15). */
const PARK_TTL_MS = 120_000
/** Cap of each session's replay buffer (#15). */
const RING_CAP_BYTES = 256 * 1024

/**
 * Live + parked session shapes. Declared as the structural surface the core
 * park / adopt / reap / dispose logic operates on, so that logic can be
 * unit-tested against mock procs and ports without the electron/node-pty
 * runtime. The real `pty.IPty` / `MessagePortMain` satisfy these.
 */
interface SessionLike {
  proc: pty.IPty
  port: MessagePortMain
  /**
   * Recent output, boxed (the OutputRing object) so the SAME reference travels into
   * `parked` on park and back into a session on adopt — the single `proc.onData`
   * listener keeps appending to it across the move (closures capture the box, not the
   * map entry). PERF-06: a chunk deque, joined only on read (readRing).
   */
  buf: OutputRing
  /**
   * Last lifecycle state, read by the MCP board registry. A live session is
   * 'running'; it is marked 'exited' in onExit immediately before cleanup() removes
   * it from the map, so listPtySessions in practice reports running boards (the
   * field tracks lifecycle honestly for when that contract widens in Phase 2).
   */
  state: PtyState
  /**
   * T-F1: epoch ms of the last PTY output, set at spawn/adopt and bumped on each
   * onData. Lets the Context Tier-2 summary distinguish an actively-working agent from
   * an idle/parked shell (getTerminalRuntime).
   */
  lastActivityAt: number
  /**
   * Epoch ms the PROCESS was spawned (readiness gate): lets `getTerminalBootInfo` age a session so
   * a dispatch into a still-booting terminal can wait for boot-quiet first. Adopt sets 0 — an
   * adopted proc booted long ago, so the readiness floor passes immediately (never re-waited).
   */
  spawnedAt: number
  /** T-F1: exit code, recorded in onExit (while the session briefly survives before cleanup). */
  exitCode?: number
  /** M9: drain the pending onData micro-batch (ptyDataBatch) synchronously. Called by cleanupCore/
   *  parkCore BEFORE the map delete + port close so a same-tick buffered chunk still reaches the
   *  renderer (the per-chunk post it replaced was synchronous). Idempotent — empty batch no-ops. */
  flushData?: () => void
  /**
   * Desktop-notifications P3: the board's `monitorActivity` opt-out, captured at spawn. Absent ⇒
   * monitored (read as `monitored !== false`). `false` silences this session's generic-PTY exit
   * + idle lifecycle emits. Not threaded through park/adopt — an adopted (undo-of-delete) session
   * defaults to monitored, which is the conservative choice for that rare path.
   */
  monitored?: boolean
  /**
   * Desktop-notifications P3: the idle-at-prompt heuristic has flagged this LIVE session as
   * awaiting input (an `awaiting-input` state was posted + a `needs-input` signal emitted). Set by
   * the idle monitor, cleared on the next PTY output (which re-posts `running`) so a fresh idle
   * period can fire again. Live-session-only; never parked.
   */
  awaitingInput?: boolean
  /**
   * Background sessions: the project dir that OWNS this session, captured from
   * projectStore.getCurrentDir() at spawn time — NOT from opts.cwd (a board's cwd override can
   * point anywhere). `null` = spawned with no project open (e.g. the e2e boot). Board ids are
   * UUIDs but they collide across git-cloned/copied projects, so every cross-session lookup
   * (adopt, parked-buffer reads) must be scoped by this tag, never by bare id.
   */
  projectDir?: string | null
  /**
   * Phase 5 splice (review fix): ring `written` at the moment the renderer SERIALIZED this
   * board's sidecar snapshot, committed by the `terminal:writeSnapshot` handler on a
   * successful write. A background park uses this instead of park-time `written`: the gap
   * between the flush and the park (reapUndoParks/taskkill can take hundreds of ms) would
   * otherwise fall below the watermark AND outside the snapshot, silently dropped from the
   * switch-back replay. Absent (no flush ever landed) = park-time fallback.
   */
  flushWatermark?: number
}

/**
 * Why a session was parked. `'undo'` = board delete awaiting undo (#15) — reaped after
 * PARK_TTL_MS. `'background'` = its project was switched away with "keep running" — NO TTL;
 * reaped only by an explicit project close or app quit.
 */
export type ParkKind = 'undo' | 'background'

interface ParkedLike {
  proc: pty.IPty
  buf: OutputRing
  /** TTL reaper — absent for a `'background'` park (no timer is ever armed). */
  timer?: ReturnType<typeof setTimeout>
  /** Park reason (see {@link ParkKind}). Absent (legacy shape) reads as 'undo'. */
  kind?: ParkKind
  /** Owning project dir, copied from the session's `projectDir` at park time. */
  owningDir?: string | null
  /** Ring `written` at park time (Phase 5 splice): the sidecar snapshot flushed just before
   *  the park covers everything up to here, so a background switch-back replays only the
   *  post-watermark tail (readRingSince) after re-writing the snapshot — full scrollback,
   *  no duplication, no 256KB ceiling. Undo parks ignore it (full-ring replay as ever). */
  watermark?: number
  /** M9: the session's micro-batch drain, carried across park→adopt so the adopted session's
   *  eventual cleanup can still flush a same-tick buffered chunk (see SessionLike.flushData). */
  flushData?: () => void
  /** Busy-aware eviction: epoch ms of the last PTY output — seeded from the live session's
   *  `lastActivityAt` at park time, bumped by the spawn-time onData listener while parked. Lets
   *  the background registry's idle clock see a parked agent that is still streaming. */
  lastActivityAt?: number
}

const sessions = new Map<string, SessionLike>()

/**
 * Bracketed-paste (DECSET 2004) state per live board id — fed by the spawn-time onData listener,
 * reset wherever a new/unknown proc binds an id (spawn, adopt, cleanup). Consumed ONLY through
 * `isBracketedPasteEnabled` (liveness-guarded) by the MCP dispatch gate's paste framing.
 */
const pasteMode = createPasteModeTracker()

/** Deleted-but-undoable sessions, kept alive up to PARK_TTL_MS for adopt-on-undo. */
const parked = new Map<string, ParkedLike>()

// Background-session exit residue (R6) lives in ./ptyExitResidue (extracted for the max-lines
// ratchet, imported as `residue` up top). `takeExitResidue`/`ExitResidue` are re-exported there so
// terminalIpc's `./pty` import stays stable; pty.ts only records + clears it (onExit / dispose).

/**
 * PR-2: resolved spawn cwd per board id, for the read-only gitDiff (getTerminalCwd → gitDiff.ts).
 * Keyed by board id (NOT session lifecycle) so it survives the park/adopt MOVE untouched — the
 * ParkedLike shape carries no cwd, and threading it through the pure park/adopt cores is
 * unnecessary. Set at spawn; cleared wholesale on disposeAllPtys (project switch). A
 * non-terminal / never-spawned id is simply absent (gitDiff then reads no cwd and returns '').
 */
const boardCwds = new Map<string, string>()

/**
 * FIND-009 discipline, one funnel (audit R13/P-8): forget ALL of a board id's keyed side-state
 * on teardown/reap — gitDiff cwd (PR-2), claudeBootDetect ensured-dirs, pending idle check.
 * Each forget no-ops on absence; a respawn re-derives all three from its own output.
 */
function forgetBoardSideState(id: string): void {
  boardCwds.delete(id)
  forgetBootDirs(id)
  idleMonitor?.drop(id)
}

// Injectable env-policy seam (CANVAS_RECAP_BOARD etc.) — type + merge semantics + the
// never-break-a-spawn try/catch live in ptySpawnEnv.ts (buildSpawnEnv).
let recapEnvProvider: RecapEnvProvider | undefined

/** index.ts wires the policy (consent + claude detection) here; pty.ts stays decoupled. */
export function setRecapEnvProvider(fn: RecapEnvProvider | undefined): void {
  recapEnvProvider = fn
}

/**
 * Injectable spawn-time hook for the Agent Orchestration provisioner (PLAN §3, 2026-06-19).
 * Called LAST — just before the launch line is written — so the matching agent CLI's MCP config
 * carries the LIVE loopback endpoint + bearer BEFORE the agent reads it. The endpoint+token rotate
 * each app restart, so re-running this on every spawn is what fixes the stale-config failure
 * ("tool doesn't exist"). The injected provider owns the policy (consent + token mint + which CLI);
 * its write is synchronous so the file is on disk before the agent launches. Like recapEnvProvider,
 * a provider error must NEVER break a spawn — it is called inside a try/catch. NEVER logs the token.
 */
type OrchestrationSyncProvider = (opts: {
  id: string
  launchCommand?: string
  cwd?: string
}) => void
let orchestrationSyncProvider: OrchestrationSyncProvider | undefined

/** index.ts wires the policy (consent + mint + provisioner) here; pty.ts stays decoupled. */
export function setOrchestrationSyncProvider(fn: OrchestrationSyncProvider | undefined): void {
  orchestrationSyncProvider = fn
}

/**
 * Desktop-notifications P3: the generic-PTY lifecycle sink. `pty.ts` calls it on a natural process
 * exit (done/error) and on the idle-at-prompt heuristic (needs-input); index.ts wires it to the
 * single MAIN notifier (`registerLifecycleNotifications().deliver`) so the generic path shares the
 * exact OS-notification + toast + attention delivery the Claude hook path uses. Undefined ⇒ no
 * generic-PTY notifications (e2e / tests / a build with the notifier unwired), which also disables
 * the idle monitor's scan entirely.
 */
let lifecycleEmitter: PtyLifecycleEmitter | undefined
let idleMonitor: ptyLC.IdleMonitor | null = null
/**
 * Wire the generic-PTY lifecycle sink (desktop-notifications P3). Wiring an emitter ALSO starts
 * the idle-at-prompt monitor (ptyLifecycleMonitor, session access injected); `undefined` unwires
 * + stops it. EVENT-DRIVEN since audit R13: the onData pump pokes it per output — no polling
 * interval, zero timers while no session is live. index.ts routes this to the single MAIN notifier.
 */
export function setPtyLifecycleEmitter(fn: PtyLifecycleEmitter | undefined): void {
  lifecycleEmitter = fn
  idleMonitor?.dispose()
  idleMonitor = fn
    ? ptyLC.startIdleMonitor(
        (id) => sessions.get(id),
        () => sessions,
        (id) => boardCwds.get(id),
        fn
      )
    : null
}

/** A freshly minted port pair (real `MessageChannelMain` or a test double). */
interface PortPair {
  port1: MessagePortMain
  port2: MessagePortMain
}
/** Injectable dependencies for the session-lifecycle core (real ones in prod). */
interface SessionDeps {
  killTree: (proc: pty.IPty) => Promise<void>
  newChannel: () => PortPair
  parkTtlMs: number
}

/**
 * Core of `reapParked`: stop the TTL timer and kill the process tree. Pure of
 * module state — operates on the passed `parked` map + injected `killTree`.
 *
 * FIND-009: `onReap` lets the caller forget id-keyed side-state (the module's `boardCwds`) when —
 * and ONLY when — a parked session is actually reaped, so a parked-then-reaped board's cwd entry
 * doesn't leak until the next project switch. Fired before the (async) tree-kill; absent for the
 * `disposeAllPtys` path, which clears that side-state wholesale.
 */
export function reapParkedCore(
  id: string,
  parkedMap: Map<string, ParkedLike>,
  deps: Pick<SessionDeps, 'killTree'>,
  onReap?: (id: string) => void
): Promise<void> {
  const p = parkedMap.get(id)
  if (!p) return Promise.resolve()
  parkedMap.delete(id)
  if (p.timer) clearTimeout(p.timer) // a background park never armed one
  onReap?.(id)
  return deps.killTree(p.proc)
}

/**
 * Core of `park` (#15): move the live session out of `sessions`, close its
 * renderer port, arm a TTL whose expiry reaps the tree, and store it in `parked`.
 * `reap` is the bound reaper invoked when the timer fires.
 *
 * Background sessions: `parkTtlMs === undefined` arms NO timer (the park lives until an
 * explicit project close or quit) — used with `kind: 'background'` by parkProjectSessionsCore.
 * The session's owning project travels into the parked entry so adopt/reads stay project-scoped.
 */
export function parkCore(
  id: string,
  sessionsMap: Map<string, SessionLike>,
  parkedMap: Map<string, ParkedLike>,
  reap: (id: string) => void,
  parkTtlMs?: number,
  kind: ParkKind = 'undo'
): void {
  const s = sessionsMap.get(id)
  if (!s) return
  // M9: drain while the session is still in the map (the flush resolves its target through it).
  drainBatch(s)
  sessionsMap.delete(id)
  try {
    s.port.close()
  } catch {
    /* already closed */
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  if (parkTtlMs !== undefined) {
    timer = setTimeout(() => reap(id), parkTtlMs)
    timer.unref?.()
  }
  parkedMap.set(id, {
    proc: s.proc,
    buf: s.buf,
    timer,
    kind,
    owningDir: s.projectDir ?? null,
    // Phase 5 splice: everything up to the FLUSH watermark is in the sidecar snapshot the
    // switch serialized moments ago; adopt/residue/quit-tail read only what lands after.
    // Review fix: prefer the watermark committed at snapshot-write time over park-time
    // `written` — output that arrived between the flush and this park (reapUndoParks can
    // add hundreds of ms) belongs to the post-snapshot tail, not below the watermark.
    // Undo parks (nothing was flushed at delete) keep the park-time value; it is unused.
    watermark:
      kind === 'background' && s.flushWatermark !== undefined ? s.flushWatermark : s.buf.written,
    flushData: s.flushData, // M9: survives the round-trip for the adopted session's cleanup
    lastActivityAt: s.lastActivityAt // busy-aware eviction: the idle clock crosses the park
  })
}

/**
 * Core of `adopt` (#15): clear the TTL, bind a fresh MessagePort to the
 * still-running proc, move it back into `sessions`, replay scrollback, re-emit
 * `running`, and hand the renderer port off via `transferPort`. Returns the live
 * pid so the e2e can assert process identity. No second spawn — same proc.
 */
export function adoptCore(
  id: string,
  sessionsMap: Map<string, SessionLike>,
  parkedMap: Map<string, ParkedLike>,
  deps: Pick<SessionDeps, 'newChannel' | 'killTree'>,
  transferPort: (port2: MessagePortMain) => void,
  requireOwner?: { dir: string | null },
  /** Phase 5 splice: the sidecar snapshot to replay BEFORE the ring tail on a background
   *  adopt (pre-park scrollback, unbounded by the ring cap). Null/absent ⇒ no preface. */
  preface?: string | null
): { adopted: boolean; pid?: number } {
  const p = parkedMap.get(id)
  if (!p) return { adopted: false }
  // Background sessions (R1): board UUIDs collide across git-cloned/copied projects. When the
  // caller supplies the ACTIVE project dir, a parked entry owned by a DIFFERENT project must
  // never be handed to this renderer — leave it parked untouched (its true owner adopts it on
  // switch-back) and let the caller fall through to the snapshot-restore/spawn path.
  if (requireOwner !== undefined && (p.owningDir ?? null) !== requireOwner.dir) {
    return { adopted: false }
  }
  if (p.timer) clearTimeout(p.timer)
  parkedMap.delete(id)

  // BUG-024: mirror the Bug #13 spawn-path guard — if a LIVE session already holds
  // this id (e.g. duplicate board ids from a hand-edited canvas.json, or an MCP
  // adopt against an already-running board), reap it before the set so the
  // displaced proc is not orphaned outside both maps.
  if (sessionsMap.has(id)) {
    void cleanupCore(id, sessionsMap, deps)
  }

  const { port1, port2 } = deps.newChannel()
  attachPortInput(port1, p.proc)

  // Back into `sessions` with the SAME boxed buffer; the spawn-time onData listener
  // now forwards live output to this new port (it looks up sessions.get(id)).
  sessionsMap.set(id, {
    proc: p.proc,
    port: port1,
    buf: p.buf,
    state: 'running',
    lastActivityAt: Date.now(), // T-F1: adopt = fresh activity (scrollback is about to replay)
    spawnedAt: 0, // adopted proc booted long ago → the readiness floor passes immediately
    projectDir: p.owningDir ?? null, // the tag survives the park→adopt round-trip
    // R4 raced re-park (review [warning]): carry the park watermark back as the session's
    // flush watermark — no new flush happens during an adopt, so the on-disk sidecar
    // boundary is unchanged. Without this, an adopt-then-immediate-re-park (the raced
    // switch-back-and-away) records watermark = live `written`, and the bytes between the
    // snapshot and that point land in neither the preface nor the tail. A later real
    // flush overwrites it; undo parks carry nothing (their watermark is never read).
    flushWatermark: p.kind === 'background' ? p.watermark : undefined,
    flushData: p.flushData // M9: restore the micro-batch drain for this session's cleanup
  })
  transferPort(port2)

  // Replay recorded scrollback, then re-announce running. PERF-06: the deque is joined
  // here (readRing), not on every onData chunk.
  //
  // Phase 5 splice: a BACKGROUND park replays snapshot-preface + post-watermark tail —
  // the sidecar flushed at switch-away already holds everything up to the park, so a
  // full-ring replay on top of it would duplicate the overlap and cap history at the
  // ring's 256KB. Gated on the preface actually EXISTING: a missing sidecar (flush
  // failed / never ran) degrades to the classic full-ring replay rather than showing a
  // bare post-park tail. Undo parks (deleted board; nothing was flushed at delete)
  // always full-ring replay. Port messages are ordered, so the preface lands first.
  const watermark = p.kind === 'background' && preface ? p.watermark : undefined
  // T2·D1: replay through the line-boundary–guarded readers so a wrapped ring never opens the
  // replay mid-CSI in the live terminal (readRingSinceReplay preserves the exact splice boundary
  // the preface joins; readRingReplay trims a torn head on the full-ring undo replay).
  const replay =
    watermark !== undefined ? readRingSinceReplay(p.buf, watermark) : readRingReplay(p.buf)
  if (watermark !== undefined && preface) port1.postMessage({ t: 'data', d: preface })
  if (replay) port1.postMessage({ t: 'data', d: replay })
  // T2·D2: seed the renderer's received-byte counter to THIS ring's `written` axis. After the
  // preface + replay above, the renderer's buffer represents the ring up to `written`, so its NEXT
  // snapshot flush can report an EXACT splice boundary (received-since-here) instead of MAIN
  // guessing from the approximate handler-entry ring count. Ordered after the replay so it
  // OVERWRITES the transient count the renderer accrued while consuming the replayed bytes.
  port1.postMessage({ t: 'sync', written: p.buf.written })
  port1.postMessage({ t: 'state', state: 'running' satisfies PtyState })

  return { adopted: true, pid: p.proc.pid }
}

const sessionDeps: SessionDeps = {
  killTree: (proc) => killTree(proc),
  newChannel: () => new MessageChannelMain(),
  parkTtlMs: PARK_TTL_MS
}

/**
 * Phase 5 splice (review fix): capture/commit the flush watermark for a live session.
 * `peekRingWritten` is read at `terminal:writeSnapshot` handler ENTRY (the closest MAIN-side
 * point to the renderer's serialize moment) and committed via `setFlushWatermark` only when
 * the sidecar write SUCCEEDS — a failed write leaves the previous watermark (matching the
 * stale snapshot still on disk) so the switch-back tail replays from the snapshot that
 * actually exists. Null when the board has no live session (parked/exited — nothing to splice).
 */
export function peekRingWritten(id: string): number | null {
  return sessions.get(id)?.buf.written ?? null
}

export function setFlushWatermark(id: string, written: number): void {
  const s = sessions.get(id)
  if (s) s.flushWatermark = written
}

/** Reap a parked session: stop its TTL timer and kill its process tree. */
function reapParked(id: string): Promise<void> {
  // FIND-009: a parked session never routed through cleanupCore, so its id-keyed side-state
  // would otherwise leak until the next project switch. Forget it as part of the reap.
  return reapParkedCore(id, parked, sessionDeps, forgetBoardSideState)
}

/**
 * Park the live session for `id` instead of killing it (#15): move it out of
 * `sessions` (so the board-unmount's `pty:kill` no-ops), close the renderer port
 * (the proc keeps running and the onData listener keeps recording into `buf`), and
 * start a TTL after which the process tree is reaped if no undo adopts it.
 *
 * Background sessions (R4): the kind is chosen by OWNERSHIP — a session whose owning
 * project is no longer the active one can only be a background session (the raced-adopt
 * re-park path), so it parks with NO TTL; a same-project park keeps the classic
 * delete-undo semantics (TTL reap).
 */
function park(id: string): void {
  const s = sessions.get(id)
  if (!s) return
  const crossProject = (s.projectDir ?? null) !== getCurrentDir()
  parkCore(
    id,
    sessions,
    parked,
    (pid) => void reapParked(pid),
    crossProject ? undefined : sessionDeps.parkTtlMs,
    crossProject ? 'background' : 'undo'
  )
}

/**
 * Adopt a parked session for `id` (#15): clear its TTL, bind a fresh MessagePort
 * to the still-running proc, move it back into `sessions`, replay the recorded
 * output buffer so the re-mounted xterm reconstructs its scrollback, and re-emit
 * `running`. Returns the live pid so the e2e can assert process identity. If no
 * session is parked, returns `{ adopted: false }` and the caller spawns fresh.
 */
function adopt(
  id: string,
  win: BrowserWindow,
  preface?: string | null
): { adopted: boolean; pid?: number } {
  // An adopted proc's bracketed-paste state is UNKNOWN (its output was not observed while
  // parked) — reset to the conservative default; the next `?2004h` repaint re-arms it.
  pasteMode.drop(id)
  // Owner-scoped (R1): only a parked session owned by the ACTIVE project may reattach.
  return adoptCore(
    id,
    sessions,
    parked,
    sessionDeps,
    (port2) => win.webContents.postMessage('pty:port', { id }, [port2]),
    { dir: getCurrentDir() },
    preface
  )
}

/**
 * Phase 5 (quit continuity) + C1 (close-one continuity): append BACKGROUND parks' post-watermark
 * ring tails to their owning project's snapshot sidecar, so output produced while backgrounded
 * survives a teardown the renderer flush can't see (it serializes only the ACTIVE project's mounted
 * xterms). `append` is injected (terminalSnapshot.appendTerminalSnapshot) to keep this module
 * fs-free. `dir` — when given (C1: closing ONE background project via disposeProjectPtys, which does
 * NOT flush tails), flush ONLY that project's parks; omit it (quit) to flush ALL. Run BEFORE the
 * rings die in disposeAllPtys / disposeProjectPtys.
 */
export function persistBackgroundRingTails(
  append: (projectDir: string, boardId: string, text: string) => void,
  dir?: string | null
): void {
  persistBackgroundRingTailsCore(parked, append, dir)
}

/**
 * Board ids currently BACKGROUND-parked (any owning project). Phase 5 consumers:
 * `pruneBoardResults` keeps these ids' results across switches (a resident's verdict must
 * survive until its switch-back), and the recap re-arm loop SKIPS them (an id that is both
 * live and background-parked is the R1 clone collision — tracking the resident's transcript
 * for the active clone's board would cross-wire projects).
 */
export function backgroundParkedBoardIds(): Set<string> {
  const ids = new Set<string>()
  for (const [id, p] of parked) if (p.kind === 'background') ids.add(id)
  return ids
}

/** Pure core (module map injected) so the walk is unit-testable. `dir`, when defined, scopes the
 *  flush to that one project (C1 close-one); undefined flushes every background park (quit). */
export function persistBackgroundRingTailsCore(
  parkedMap: Map<string, ParkedLike>,
  append: (projectDir: string, boardId: string, text: string) => void,
  dir?: string | null
): void {
  for (const [id, p] of parkedMap) {
    if (p.kind !== 'background' || !p.owningDir || (dir !== undefined && p.owningDir !== dir))
      continue
    const tail = readRingSince(p.buf, p.watermark ?? 0)
    if (!tail) continue
    try {
      append(p.owningDir, id, tail)
    } catch {
      /* best-effort — one board's failed append must not block the drain */
    }
  }
}

/**
 * The parked entry for `id` ONLY when the ACTIVE project owns it (R1: board UUIDs collide
 * across cloned projects — a background project's buffered output must never leak into a
 * same-id board of another project via the parked fallbacks below).
 */
function parkedForActiveProject(id: string): ParkedLike | undefined {
  const p = parked.get(id)
  if (!p) return undefined
  return (p.owningDir ?? null) === getCurrentDir() ? p : undefined
}

/**
 * Wire one proc's data plane (spawn-time AND daemon-reattach): record into the ring, forward to
 * whichever port is CURRENTLY live under this id, feed the paste-mode/claude-hook observers, and
 * route the exit through the same lifecycle + cleanup + parked-residue paths. Extracted verbatim
 * from the spawn handler so a daemon session reattached after an app restart (which has no
 * spawn-time closure) gets the IDENTICAL pump. Returns the micro-batch drain hook
 * (SessionLike.flushData / ParkedLike.flushData).
 */
function bindProcPump(id: string, proc: pty.IPty, buf: OutputRing): () => void {
  // M9: batch chunks landing in the same tick into one postMessage (ptyDataBatch.ts) instead of
  // one per chunk. Same lookup-at-fire-time + identity guard as the direct post it replaces.
  const dataBatch = createChunkBatcher(() => ownedPort(sessions.get(id), proc))
  proc.onData((d) => {
    pushRing(buf, d) // PERF-06: amortised O(chunk), no per-chunk O(cap) copy
    // Forward to the current live port (looked up at fire time, so it follows an
    // adopt onto the new port); none while parked → guard the post. Identity
    // guard `live.proc === proc`: a dying OLD proc keeps draining bytes for up to
    // ~1s after kill() (node-pty's flush window), and without this check those
    // late bytes would bleed into a freshly-restarted session under the same id.
    const live = sessions.get(id)
    if (!live || live.proc !== proc) {
      // Busy-aware eviction: a PARKED background session's output is still activity — bump the
      // parked entry (same proc-identity guard) so the registry's idle-TTL clock resets while a
      // backgrounded agent works. Undo parks get the bump too, harmlessly (never read for them).
      const pk = parked.get(id)
      if (pk && pk.proc === proc) pk.lastActivityAt = Date.now()
      return
    }
    live.lastActivityAt = Date.now() // T-F1: output = activity (drives running-vs-idle)
    ptyLC.clearAwaitingInput(live) // P3: fresh output re-arms the idle heuristic (→ running)
    idleMonitor?.poke(id) // R13: arm/refresh this session's quiescence check (O(1), no timer churn)
    // Relay cut-off fix: observe DECSET 2004 toggles so the MCP dispatch gate knows whether
    // the foreground app currently accepts bracketed paste (isBracketedPasteEnabled below).
    // Inside the identity guard — a dying old proc's flush bytes must not skew the new state.
    pasteMode.observe(id, d)
    // Cross-cwd recap capture: a hand-typed `claude` (any cwd the user cd'd to) announces its
    // working dir in the boot banner — ensure the recap hook there (claudeBootDetect.ts).
    maybeEnsureClaudeHook(d, () => readRing(buf), id)
    dataBatch.push(d)
  })
  proc.onExit(({ exitCode }) => {
    dataBatch.flushNow() // M9: any buffered chunk must reach the renderer before state/exit below
    // Post lifecycle to the CURRENT live port (looked up at fire time) the same
    // way onData does — so an ADOPTED session (re-bound to a fresh port by adopt())
    // is told when its process exits. Posting to the captured spawn-time `port1`
    // would hit the port park() already closed, and the adopted renderer would
    // stay stuck in 'running' forever. During a restart/config-respawn the port
    // may already be closed (the new session took over this id), so guard the post.
    try {
      // Identity guard: only the session that still OWNS this exact proc should
      // be told it exited — a stale OLD-proc exit must not post 'exited' to a NEW
      // session that has since respawned under the same id (mirrors isStaleExit).
      const live = sessions.get(id)
      if (live && live.proc === proc) {
        live.state = 'exited'
        live.exitCode = exitCode // T-F1: record the code while the session briefly survives
        live.port.postMessage({ t: 'state', state: 'exited' satisfies PtyState, code: exitCode })
        live.port.postMessage({ t: 'exit', code: exitCode })
        // Desktop-notifications P3: a NATURAL process exit (agent finished / errored). This
        // identity-guarded block is reached ONLY when the live session still owns this proc — it
        // is skipped for an explicit pty:kill / restart / reap (cleanup deletes the session
        // BEFORE onExit fires), so board deletes and restarts never raise a spurious "done".
        ptyLC.emitPtyExit(lifecycleEmitter, id, exitCode, live.monitored, boardCwds.get(id))
      }
    } catch {
      /* port already closed by a newer session */
    }
    // Reference our OWN proc so a late exit from this (old) process cannot tear
    // down a freshly respawned session that now occupies the same id.
    cleanup(id, proc)
    // If this proc was parked and exited on its own, drop it. Fork by park kind (R6): a
    // BACKGROUND park's last words (ring tail + exit code) become consumable residue so the
    // switch-back can say "exited in background (code N)" instead of showing a stale snapshot;
    // an UNDO park (deleted board) keeps today's silent drop.
    const p = parked.get(id)
    if (p && p.proc === proc) {
      if (p.timer) clearTimeout(p.timer)
      parked.delete(id)
      if (p.kind === 'background') {
        residue.recordExitResidue(p.owningDir ?? null, id, {
          // Phase 5 splice: the residue is the POST-PARK tail only — the switch-back
          // restore re-writes the sidecar snapshot first, then appends this, so the
          // user sees pre-park scrollback + exactly what the agent said before dying.
          output: readRingSince(p.buf, p.watermark ?? 0),
          exitCode,
          exitedAt: Date.now()
        })
      }
      // FIND-009: this parked exit bypasses cleanupCore too, so forget the side-state here as well.
      forgetBoardSideState(id)
    }
  })
  return () => dataBatch.flushNow()
}

/**
 * Bug #33 (defense-in-depth): every handler below rejects IPC that did not originate from the
 * main window's main frame via the shared `isForeignSender` (./ipcGuard). ipcMain channels are
 * shared by ALL webContents, including the per-board preview WebContentsViews that load untrusted
 * localhost content; today those views have no preload, so this is not exploitable — but the
 * guard ENFORCES the PTY-isolation invariant rather than leaving it incidental.
 */
export function registerPtyHandlers(ipcMain: IpcMain, getWin: () => BrowserWindow | null): void {
  ipcMain.handle('pty:shells', (e) => (isForeignSender(e, getWin) ? [] : enumerateShells()))

  ipcMain.handle('terminal:detectPorts', (e, id: string) => {
    if (isForeignSender(e, getWin)) return []
    // Read whichever buffer holds this board's output — live session or (owner-scoped) parked.
    const box = sessions.get(id)?.buf ?? parkedForActiveProject(id)?.buf
    return parsePortsFromOutput(box ? readRing(box) : '')
  })

  ipcMain.handle('pty:spawn', (e, opts: SpawnOpts) => {
    // The security guard stays SYNCHRONOUS (fail-fast before any await — and the
    // pty.integration.test contract asserts the throw, not a rejection); only the
    // spawn body below is async (the daemon round-trip in acquireProc).
    if (isForeignSender(e, getWin)) throw new Error('pty:spawn — forbidden sender')
    const win = getWin()
    if (!win) throw new Error('pty:spawn — no window')
    return spawnSessionBody(opts, win)
  })

  type SpawnResult = { id: string; shell: string; pid: number; state: PtyState; error?: string }
  async function spawnSessionBody(opts: SpawnOpts, win: BrowserWindow): Promise<SpawnResult> {
    // Bug #13: a Restart can race the mount's deferred/adopt launch so two pty:spawn
    // calls land under one id. Without this, sessions.set below overwrites the prior
    // entry WITHOUT reaping its proc, dropping that process out of BOTH the sessions
    // and parked maps so neither cleanup() nor disposeAllPtys() ever kills it (an
    // orphaned agent child-tree). Reap any session already occupying this id first,
    // turning the silent overwrite into a safe replace. (cleanup() deletes the entry
    // synchronously, then tree-kills async; the displaced proc's later onExit no-ops
    // via the isStaleExit guard.)
    if (sessions.has(opts.id)) void cleanup(opts.id)

    // M5: validate the persisted shell against the system-discovered list — a
    // corrupt canvas.json must not be able to spawn an arbitrary binary in main.
    const shell = resolveShell(opts.shell, enumerateShells())
    // Default args when the board has none (Git Bash login shell; a dev instance's PowerShell
    // keeps its history in this profile) — see shellSpawnArgs.
    const devHistoryDir = app.isPackaged ? undefined : app.getPath('userData')
    const args = shellSpawnArgs(shell, opts.args, process.platform, devHistoryDir)
    // BUG-023: clamp spawn dims to the same [1, 1000] bounds that isValidResize
    // enforces on the resize path. Without this, a board wider than 1000 cols
    // spawns fine but every subsequent resize (including row-only changes) is
    // silently dropped by the isValidResize gate in attachPortInput, freezing
    // the PTY at its spawn dimensions and causing TUI misrenders.
    const spawnCols = clampSpawnDim(opts.cols ?? 80, 80)
    const spawnRows = clampSpawnDim(opts.rows ?? 24, 24)
    // PR-2: resolve the cwd ONCE so the live process and the gitDiff cwd map agree. WS-3: a
    // workspace board's cwd is MAIN-decided and strict — `cwdError` refuses the spawn (never $HOME).
    const { cwd: spawnCwd, workspace, error: cwdError } = await resolveSpawnCwd(opts)
    // Terminal-copy fix: baseline env (FORCE_HYPERLINK + no-alt-screen for Claude Code)
    // with the recap policy seam spread last — see ptySpawnEnv.ts for the full rationale.
    const env = buildSpawnEnv(recapEnvProvider, {
      id: opts.id,
      launchCommand: opts.launchCommand,
      cwd: opts.cwd,
      openRouter: opts.openRouter,
      flickerFree: isFlickerFree(), // T1d: app-wide setting, read fresh per spawn (no cache)
      workspace // WS-3: CANVAS_WORKSPACE_* for a workspace board only
    })
    let proc: pty.IPty
    try {
      // Daemon-first (DESIGN.md D2/D4): an IPty-shaped proxy from the PTY host when the gate is
      // ON (sessions survive app restarts), the classic in-proc node-pty otherwise — acquireProc
      // owns the choice + the surfaced fallback. Everything below treats them identically.
      if (cwdError) throw new Error(cwdError) // WS-3: reported as spawn-failed, like any spawn error
      proc = await acquireProc(opts, shell, args, spawnCols, spawnRows, spawnCwd, env)
    } catch (err) {
      // No live session was registered, so report the failure straight back.
      const message = err instanceof Error ? err.message : String(err)
      // Desktop-notifications P3: surface a synchronous spawn failure as an error notification
      // (spec table: spawn-failed → error). No session yet, so gate on the raw opt-out.
      ptyLC.emitPtyError(lifecycleEmitter, opts.id, opts.monitorActivity, spawnCwd)
      return { id: opts.id, shell, pid: -1, state: 'spawn-failed' as PtyState, error: message }
    }

    const { port1, port2 } = new MessageChannelMain()

    const buf = createRing(RING_CAP_BYTES)
    // The whole data plane (ring record, identity-guarded forward, paste/claude observers,
    // exit lifecycle + parked residue) lives in bindProcPump — shared verbatim with the
    // daemon-reattach path, which has no spawn-time closure.
    const flushData = bindProcPump(opts.id, proc, buf)

    attachPortInput(port1, proc)

    // A fresh proc is binding this id (first spawn OR respawn-under-same-id): its bracketed-paste
    // state starts unknown ⇒ reset to the conservative default (false = raw dispatch writes).
    pasteMode.drop(opts.id)
    sessions.set(opts.id, {
      proc,
      port: port1,
      buf,
      state: 'running',
      lastActivityAt: Date.now(),
      spawnedAt: Date.now(), // readiness gate: ages the boot window for getTerminalBootInfo
      // Background sessions: tag the OWNING project (the one open at spawn), not opts.cwd —
      // a board's cwd override can point anywhere. null = no project open (e2e boot).
      projectDir: getCurrentDir(),
      // P3: capture the board's monitorActivity opt-out for the generic-PTY lifecycle emits.
      monitored: opts.monitorActivity !== false,
      // M9: let cleanupCore drain the micro-batch before it deletes the entry / closes the port.
      flushData
    })
    boardCwds.set(opts.id, spawnCwd) // PR-2: remember the resolved cwd for the read-only gitDiff
    win.webContents.postMessage('pty:port', { id: opts.id }, [port2])

    // Announce running, then — spawn the SHELL, not the agent — write the
    // launchCommand as the first PTY line so the agent inherits PATH/profile/auth.
    port1.postMessage({ t: 'state', state: 'running' satisfies PtyState })

    // Agent Orchestration (PLAN §3): re-sync the live MCP endpoint into the matching CLI's config
    // BEFORE the agent launches, so a real terminal agent can reach Expanse's MCP and a restart
    // refreshes the rotated endpoint. Policy + token mint live in the injected provider; the write
    // is synchronous (file on disk before the launch line). A failure here must NEVER break the
    // spawn (mirrors the recapEnvProvider guard above).
    try {
      orchestrationSyncProvider?.({
        id: opts.id,
        launchCommand: opts.launchCommand,
        cwd: spawnCwd
      })
    } catch {
      /* provisioning is best-effort — never block the spawn */
    }

    // Cross-cwd recap capture: ensure the recap hook exists where THIS spawn's claude reads it
    // (the resolved cwd), before the launch line. Seam + spawn guard: ptySpawnEnv.syncRecapHook.
    syncRecapHook({ id: opts.id, cwd: spawnCwd })

    const launch = opts.launchCommand?.trim()
    if (launch) proc.write(launch + '\r')

    return { id: opts.id, shell, pid: proc.pid, state: 'running' as PtyState }
  }

  ipcMain.handle('pty:kill', (e, id: string) => {
    if (isForeignSender(e, getWin)) return false
    cleanup(id)
    return true
  })

  // PTY-1: tear down EVERY session — live AND parked — for a project switch. The
  // per-board `pty:kill` loop missed parked sessions (a terminal deleted <PARK_TTL
  // ago, awaiting undo, lives in the `parked` map, not `sessions`), leaking its
  // child tree until the 120s TTL fired. disposeAllPtys() drains both maps now.
  ipcMain.handle('pty:disposeAll', (e) => {
    if (isForeignSender(e, getWin)) return false
    return disposeAllPtys().then(() => true)
  })

  ipcMain.handle('pty:park', (e, id: string) => {
    if (isForeignSender(e, getWin)) return false
    park(id)
    return true
  })

  ipcMain.handle('pty:adopt', async (e, id: string) => {
    if (isForeignSender(e, getWin)) return { adopted: false }
    const win = getWin()
    if (!win) return { adopted: false }
    // Daemon reattach (DESIGN.md): a session that SURVIVED a previous app run (update restart /
    // crash) reattaches through this same adopt flow — synthesized just-in-time as a park so the
    // port-rebind/replay/owner semantics below are byte-identical to a live park. Await the
    // boot-time survivor list first so an early board mount can't race it.
    if (!parked.has(id) && !sessions.has(id)) {
      await tryDaemonReattach(id)
    }
    // Phase 5 splice: for a background park owned by the ACTIVE project, read its sidecar
    // snapshot (flushed at switch-away) to replay as the preface before the ring tail.
    // Read here (async, before the sync adopt) so adoptCore stays pure of fs. If the
    // entry changes while the read is in flight (exit/reap), adopt just settles false.
    const p = parked.get(id)
    const owner = p?.kind === 'background' ? (p.owningDir ?? null) : null
    const preface =
      owner !== null && owner === getCurrentDir()
        ? await readTerminalSnapshotAsync(owner, id).catch(() => null)
        : null
    return adopt(id, win, preface)
  })
}

/**
 * Identity guard for a process's own `onExit` cleanup: a late exit from an OLD
 * process must NOT reap the session if the stored session has since been
 * replaced by a NEW process under the same id. Reference identity only — pure,
 * so it is unit-testable without the electron/node-pty runtime. `exiting` is
 * `undefined` for an explicit `pty:kill`, which always proceeds.
 */
export function isStaleExit<T>(stored: T, exiting: T | undefined): boolean {
  return exiting !== undefined && stored !== exiting
}

/**
 * Tear down the session for `id`. Identity-aware: when `proc` is supplied (a
 * process's own `onExit`), no-op unless the stored session still owns that exact
 * process — this is what stops a stale OLD-process exit from reaping the NEW
 * session that has since respawned under the same id. An explicit `pty:kill`
 * passes no `proc` and always tears down the current session.
 */
/**
 * Core of `cleanup`: identity-aware teardown of one session. Pure of module
 * state — operates on the passed `sessions` map + injected `killTree`. When
 * `proc` is supplied (a process's own `onExit`), no-op unless the stored session
 * still owns that exact process (stale-exit guard).
 */
export function cleanupCore(
  id: string,
  sessionsMap: Map<string, SessionLike>,
  deps: Pick<SessionDeps, 'killTree'>,
  proc?: pty.IPty
): Promise<void> {
  const s = sessionsMap.get(id)
  if (!s) return Promise.resolve()
  if (isStaleExit(s.proc, proc)) return Promise.resolve()
  // M9: drain the pending micro-batch while the session is still in the map and its port is
  // open — otherwise output buffered this tick is dropped on kill/restart/reap.
  drainBatch(s)
  sessionsMap.delete(id)
  // PR-2 (widened by R13/P-8 into the shared side-state forget). Kept across park/adopt
  // (parkCore doesn't route here); a respawn re-seeds AFTER this delete (Bug #13 ordering).
  forgetBoardSideState(id)
  // BUG-022: when the shell/agent exited naturally (state === 'exited') AND this
  // is the process's own onExit callback (proc !== undefined), the root PID is
  // already dead and the OS may recycle it before taskkill resolves — a force-kill
  // against a recycled PID can harm an unrelated process tree. Skip killTree on
  // the natural-exit path only. An explicit pty:kill (proc === undefined, no caller
  // proc pinning) always goes through because it may tear down a still-running proc.
  // Still call node-pty's own kill(): it disposes the ConPTY handle + conout worker
  // deterministically and closes the pseudoconsole (reaping children still attached
  // to it) — without ever addressing the possibly-recycled root PID via taskkill.
  let done: Promise<void>
  if (s.state === 'exited' && proc !== undefined) {
    try {
      s.proc.kill()
    } catch {
      /* already disposed */
    }
    done = Promise.resolve()
  } else {
    done = deps.killTree(s.proc)
  }
  try {
    s.port.close()
  } catch {
    /* port already closed */
  }
  return done
}

function cleanup(id: string, proc?: pty.IPty): Promise<void> {
  // Hygiene: forget the board's bracketed-paste state with its session. cleanupCore call sites
  // that bypass this wrapper (adopt-displace, disposeAll, reap) are covered by the spawn/adopt
  // resets + the liveness guard in isBracketedPasteEnabled — a stale entry can never be read.
  pasteMode.drop(id)
  return cleanupCore(id, sessions, sessionDeps, proc)
}

/**
 * Core of `disposeAllPtys`: drain BOTH maps — reap every parked session and tear
 * down every live one — resolving once each tree-kill has been reaped. Pure of
 * module state for unit testing.
 */
export function disposeAllPtysCore(
  sessionsMap: Map<string, SessionLike>,
  parkedMap: Map<string, ParkedLike>,
  deps: Pick<SessionDeps, 'killTree'>
): Promise<void> {
  const parkedDone = [...parkedMap.keys()].map((id) => reapParkedCore(id, parkedMap, deps))
  const liveDone = [...sessionsMap.keys()].map((id) => cleanupCore(id, sessionsMap, deps))
  return Promise.all([...parkedDone, ...liveDone]).then(() => undefined)
}

/**
 * The OS-specific command for reaping a process's whole tree. Extracted PURE from
 * killTree so the exact argv (Windows) / signal+pgid (POSIX) is unit-testable —
 * agentic CLIs spawn child process trees and a bare kill() leaves orphans (#49).
 */
export type KillTreeCommand =
  | { kind: 'taskkill'; file: 'taskkill'; args: string[] }
  | { kind: 'pgid'; pgid: number; signal: 'SIGKILL' }

export function killTreeCommand(platform: NodeJS.Platform, pid: number): KillTreeCommand {
  if (platform === 'win32') {
    // taskkill /T reaps the descendant tree (proc.kill() only signals the console
    // process list, not deeply re-parented children).
    return { kind: 'taskkill', file: 'taskkill', args: ['/PID', String(pid), '/T', '/F'] }
  }
  // POSIX: the pty session is its own process group; kill the negative pgid.
  return { kind: 'pgid', pgid: -pid, signal: 'SIGKILL' }
}

/**
 * Agentic CLIs spawn child process trees. On Windows a bare kill() leaves
 * orphans, so kill the whole tree with taskkill /T /F. Returns a Promise that
 * resolves when the tree-kill child process has exited (or a short safety timeout
 * elapses) so an abrupt shutdown can AWAIT the reap before `app.exit` instead of
 * racing a fixed timer (#49). The node-pty `kill()` (ConPTY/conout Worker dispose)
 * is synchronous, so it always runs regardless of the taskkill timing.
 */
function killTree(proc: pty.IPty): Promise<void> {
  const cmd = killTreeCommand(process.platform, proc.pid)
  if (cmd.kind === 'taskkill') {
    const reaped = new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        resolve()
      }
      execFile(cmd.file, cmd.args, () => finish())
      // Bounded fallback: never block shutdown indefinitely on a hung taskkill.
      setTimeout(finish, 2000).unref?.()
    })
    // ALSO call node-pty's own kill() so the pseudoconsole handle + conout Worker
    // thread are disposed deterministically at session teardown — taskkill reaps
    // the OS process tree but leaves node-pty's ConPTY/worker until process exit.
    try {
      proc.kill()
    } catch {
      /* ConPTY already torn down */
    }
    return reaped
  } else {
    try {
      process.kill(cmd.pgid, cmd.signal)
    } catch {
      try {
        proc.kill()
      } catch {
        /* already gone */
      }
    }
    return Promise.resolve()
  }
}

/**
 * Tear down every live session. Awaitable (#49): resolves once each session's
 * tree-kill has been reaped (bounded), so an abrupt `app.exit` path can await this
 * before exiting instead of racing a fixed timer and orphaning a child tree.
 */
export function disposeAllPtys(): Promise<void> {
  boardCwds.clear() // PR-2: drop all gitDiff cwd entries on project switch
  clearBootDirs() // R13/P-8: the parked-reap path below runs with no per-id forget
  residue.clearAllExitResidue() // quit/e2e-reset: nothing will ever consume them
  return disposeAllPtysCore(sessions, parked, sessionDeps)
}

/* ── Background project sessions (Phase 1 plumbing) ─────────────────────────────────────────────
 * A project switch may PARK a project's live sessions (keep the procs running, ports closed,
 * output buffering into each ring) instead of killing them, so a switch-back live-reattaches via
 * the existing adopt-first terminal mount. These are the project-scoped siblings of park/
 * disposeAllPtys; nothing calls the park path until the Phase-2 switch pipeline lands. */

/**
 * Core of `parkProjectSessions`: park every LIVE session owned by `dir` as a `'background'`
 * park — NO TTL (reaped only by disposeProjectPtys or quit's disposeAllPtys). Returns how many
 * sessions were parked. The no-op `reap` is never invoked (no timer is armed without a TTL).
 */
export function parkProjectSessionsCore(
  dir: string | null,
  sessionsMap: Map<string, SessionLike>,
  parkedMap: Map<string, ParkedLike>
): number {
  let parkedCount = 0
  for (const [id, s] of [...sessionsMap.entries()]) {
    if ((s.projectDir ?? null) !== dir) continue
    parkCore(id, sessionsMap, parkedMap, () => undefined, undefined, 'background')
    parkedCount++
  }
  return parkedCount
}

/** Park the ACTIVE project's live sessions for a background switch (Phase-2 pipeline entry). */
export function parkProjectSessions(dir: string | null): number {
  return parkProjectSessionsCore(dir, sessions, parked)
}

/**
 * Core of `reapUndoParks` (R5): immediately reap `dir`'s UNDO-parked sessions. Runs at the
 * top of a background switch — the store replace wipes the undo rail (`past: []`), so a
 * deleted board's parked proc can never be adopted again after the switch; without this it
 * would be re-typed into limbo (background parks have no TTL) and leak until project close.
 */
export function reapUndoParksCore(
  dir: string | null,
  parkedMap: Map<string, ParkedLike>,
  deps: Pick<SessionDeps, 'killTree'>,
  onReap?: (id: string) => void
): Promise<void> {
  const done = [...parkedMap.entries()]
    .filter(([, p]) => (p.kind ?? 'undo') === 'undo' && (p.owningDir ?? null) === dir)
    .map(([id]) => reapParkedCore(id, parkedMap, deps, onReap))
  return Promise.all(done).then(() => undefined)
}

/** Reap `dir`'s undo-parked sessions (background-switch preamble — see the core's doc). */
export function reapUndoParks(dir: string | null): Promise<void> {
  return reapUndoParksCore(dir, parked, sessionDeps, forgetBoardSideState)
}

/**
 * Core of `disposeProjectPtys`: the project-scoped sibling of disposeAllPtysCore — reap the
 * parked sessions and tear down the live ones owned by `dir`, leaving every other project's
 * resident sessions untouched (closing project B must never kill backgrounded project A).
 */
export function disposeProjectPtysCore(
  dir: string | null,
  sessionsMap: Map<string, SessionLike>,
  parkedMap: Map<string, ParkedLike>,
  deps: Pick<SessionDeps, 'killTree'>,
  onReap?: (id: string) => void
): Promise<void> {
  const parkedDone = [...parkedMap.entries()]
    .filter(([, p]) => (p.owningDir ?? null) === dir)
    .map(([id]) => reapParkedCore(id, parkedMap, deps, onReap))
  const liveDone = [...sessionsMap.entries()]
    .filter(([, s]) => (s.projectDir ?? null) === dir)
    .map(([id]) => cleanupCore(id, sessionsMap, deps))
  return Promise.all([...parkedDone, ...liveDone]).then(() => undefined)
}

/** Kill every session (live + parked) owned by `dir` — the "Close project" path. */
export function disposeProjectPtys(dir: string | null): Promise<void> {
  residue.clearExitResidueForProject(dir) // a closed project's residue is unreachable — drop it
  // FIND-009 discipline: parked reaps forget their id-keyed side-state per-id (cleanupCore
  // already routes the live ones) — no wholesale clear here, other projects keep theirs.
  return disposeProjectPtysCore(dir, sessions, parked, sessionDeps, forgetBoardSideState)
}

// countProjectSessionsCore moved to ptyProjectStats.ts (busy-aware eviction split — pty.ts is
// at its max-lines ratchet; the read-only stat projections live there, the wrappers stay here).

/** Running-terminal count for `dir` (switch dialog + switcher badges). */
export function countProjectSessions(dir: string | null): { running: number } {
  return countProjectSessionsCore(dir, sessions, parked)
}

/** Most recent PTY output for `dir`, live + parked (the background registry's idle clock). */
export function projectActivityAt(dir: string | null): number {
  return projectActivityAtCore(dir, sessions, parked)
}

/** Root shell PIDs for `dir` (the CPU busy-probe's process-tree roots). */
export function projectSessionPids(dir: string | null): number[] {
  return projectSessionPidsCore(dir, sessions, parked)
}

/**
 * Snapshot of live PTY sessions for the MCP board registry (read-only; control
 * plane only — never the PTY data stream). Parked (deleted-but-undoable) sessions
 * are excluded: they are not live boards. Exited sessions are removed by cleanup()
 * on their onExit, so every listed board is effectively 'running' today.
 */
export function listPtySessions(): Array<{ id: string; status: PtyState }> {
  return [...sessions.entries()].map(([id, s]) => ({ id, status: s.state }))
}

/**
 * 🔒 Pure core of getTerminalRuntime (T-F1). Reads one board's runtime snapshot from the session
 * map. Keyed on `state`/`lastActivityAt`/`exitCode` only (narrowed map type) so it unit-tests with a
 * fake map. An absent id (non-terminal / closed / parked-not-live / already-cleaned-up) → undefined.
 * READ-ONLY, control-plane only — never the PTY data stream, never a write.
 */
export function getTerminalRuntimeCore(
  id: string,
  sessionMap: Map<string, { state: PtyState; lastActivityAt: number; exitCode?: number }>
): TerminalRuntime | undefined {
  const s = sessionMap.get(id)
  if (!s) return undefined
  return { state: s.state, lastActivityAt: s.lastActivityAt, exitCode: s.exitCode }
}

/**
 * MAIN-internal accessor for a terminal board's live runtime (T-F1), injected into the Context
 * Tier-2 summary loop (createSummaryLoop) so a board's prose can reflect running/idle/exited. Returns
 * undefined for any id without a LIVE session — the loop then omits the status line (never throws,
 * never blocks). Read-only; not exposed to the renderer.
 */
export function getTerminalRuntime(id: string): TerminalRuntime | undefined {
  return getTerminalRuntimeCore(id, sessions)
}

/**
 * 🔒 Pure core of getTerminalActivityStaleMs (BUG-007). Ms since the board's last PTY output,
 * computed against the injected `nowMs` clock. An absent id (non-terminal / closed / parked-not-live)
 * → undefined. Keyed on `lastActivityAt` only (narrowed map type) so it unit-tests with a fake map.
 * READ-ONLY, control-plane only — never the PTY data stream, never a write.
 */
export function getTerminalActivityStaleMsCore(
  id: string,
  sessionMap: Map<string, { lastActivityAt: number }>,
  nowMs: number
): number | undefined {
  const s = sessionMap.get(id)
  if (!s) return undefined
  return Math.max(0, nowMs - s.lastActivityAt)
}

/**
 * MAIN-internal activity-staleness predicate (BUG-007): ms since terminal board `id` last produced
 * PTY output. Drives `awaitSettled`'s output-silence settle (C2e) — a live agent shell's coarse
 * status pill stays 'running' for its whole lifetime, so that bucket can't detect a quiescent
 * board; output silence is the real dormancy signal. Returns undefined for any id without a LIVE
 * session (non-terminal / closed / parked). Read-only; never exposed to the renderer.
 */
export function getTerminalActivityStaleMs(id: string): number | undefined {
  return getTerminalActivityStaleMsCore(id, sessions, Date.now())
}

/**
 * MAIN-internal bracketed-paste probe (relay cut-off fix): whether board `id`'s foreground app
 * CURRENTLY has DECSET 2004 on (last toggle observed in its PTY output). The MCP dispatch gate
 * frames its write in `\x1b[200~ … \x1b[201~` only when this is true — an agent TUI then ingests
 * the dispatch as ONE atomic paste (the same framing a human paste gets via xterm `term.paste()`),
 * instead of a long raw keystroke burst it can partially swallow mid-redraw. Liveness-guarded:
 * any id without a LIVE session reports false (tracker entries can linger between cleanupCore
 * call sites that bypass the cleanup wrapper — never let one be read). Read-only; control-plane.
 */
export function isBracketedPasteEnabled(id: string): boolean {
  return sessions.has(id) && pasteMode.isEnabled(id)
}

/**
 * 🔒 Pure core of getTerminalBootInfo (readiness gate). Age of the board's live PROCESS since
 * spawn plus its pid, computed against the injected `nowMs` clock. An absent id (non-terminal /
 * closed / parked-not-live) → undefined. The pid is the session-identity key: a respawn under the
 * same board id yields a new pid, so a readiness latch keyed on it resets naturally (the
 * Windows pid-reuse class is bounded by the boardId+pid pair — reuse would need the SAME board to
 * receive the SAME recycled pid). Keyed on `spawnedAt`+`proc.pid` only (narrowed map type) so it
 * unit-tests with a fake map. READ-ONLY, control-plane only.
 */
export function getTerminalBootInfoCore(
  id: string,
  sessionMap: Map<string, { spawnedAt: number; proc: Pick<pty.IPty, 'pid'> }>,
  nowMs: number
): { ageMs: number; pid: number } | undefined {
  const s = sessionMap.get(id)
  if (!s) return undefined
  return { ageMs: Math.max(0, nowMs - s.spawnedAt), pid: s.proc.pid }
}

/**
 * MAIN-internal boot-age probe (readiness gate): how long board `id`'s live process has existed,
 * plus its pid. Drives `terminalReadiness.awaitTerminalReady` — a dispatch into a freshly-spawned
 * terminal waits for the boot window to quiet down first, and a mature session (age past the
 * backstop) fast-paths without waiting. Returns undefined for any id without a LIVE session.
 * Read-only; never exposed to the renderer.
 */
export function getTerminalBootInfo(id: string): { ageMs: number; pid: number } | undefined {
  return getTerminalBootInfoCore(id, sessions, Date.now())
}

/**
 * PR-2: the resolved spawn cwd for a board id, or undefined for a non-terminal / never-spawned
 * id. Read-only; control-plane only — gitDiff.ts runs `simple-git` against it in MAIN. Survives
 * park/adopt (boardCwds is keyed by board id, not session lifecycle).
 */
export function getTerminalCwd(id: string): string | undefined {
  return boardCwds.get(id)
}

/**
 * Gracefully close the live PTY for `id` before its board is removed (MCP close_board,
 * T3.2). Best-effort GRACEFUL FIRST: interrupt any running foreground agent (Ctrl-C)
 * and ask the shell to `exit`, then wait a short grace window for a natural exit
 * (onExit → cleanup drops it from `sessions`). Anything still alive after the window is
 * hard tree-killed via `cleanup` (taskkill /T /F — see "kill the tree"). A non-terminal
 * or absent id is a no-op. Always resolves; never throws on the PTY (close is
 * best-effort). The board-unmount `pty:kill` that follows the removal then no-ops.
 */
export async function drainPty(id: string, graceMs = 600): Promise<void> {
  return drainPtyCore(id, sessions, drainPtyDeps, graceMs)
}

/** Injectable dependencies for `drainPtyCore` (real ones bind module state). */
interface DrainDeps {
  /** Identity-aware teardown — pins the OLD proc so a respawn under the same id survives. */
  cleanup: (id: string, proc?: pty.IPty) => Promise<void>
  /** Grace-window poll. Injectable so the respawn race is deterministically testable. */
  sleep: (ms: number) => Promise<void>
}

const drainPtyDeps: DrainDeps = {
  cleanup: (id, proc) => cleanup(id, proc),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms))
}

/**
 * Core of `drainPty` (T3.2): graceful close then a hard tree-kill if the proc
 * outlives the grace window. Pure of module state so the respawn race is
 * unit-testable. PINS the original proc (BUG-001): if a `pty:spawn` replaces the
 * session under the SAME id during the grace window, (1) the poll's early-return
 * is gated on process IDENTITY — `sessions.has(id)` would stay true and never
 * bail — and (2) the final hard-kill passes the pinned OLD proc to the
 * identity-aware `cleanup`, so a respawned NEW session is never reaped (mirrors
 * the `onExit` pattern that passes its own `proc` to `cleanup`).
 */
export async function drainPtyCore(
  id: string,
  sessionsMap: Map<string, SessionLike>,
  deps: DrainDeps,
  graceMs: number
): Promise<void> {
  const s = sessionsMap.get(id)
  if (!s) return
  // Pin our own proc: a respawn under the same id within the grace window must
  // NOT cause us to tear down the replacement.
  const proc = s.proc
  try {
    proc.write('\x03') // Ctrl-C — interrupt a running foreground agent/command
    proc.write('exit\r') // then ask the shell itself to exit cleanly
  } catch {
    /* proc already gone — fall through to the hard kill */
  }
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    // Identity, not mere presence: bail only when OUR proc has left the map
    // (exited cleanly OR was replaced by a respawn — either way nothing for us to kill).
    if (sessionsMap.get(id)?.proc !== proc) return
    await deps.sleep(60)
  }
  await deps.cleanup(id, proc) // still alive → hard tree-kill OUR proc (identity-guarded)
}

/**
 * Read one capped, ANSI-stripped, tail-anchored page of a board's PTY scrollback
 * for the MCP layer (T1.4 🔒). READ-ONLY, control-plane only — it reads the SAME
 * 256 KB ring (`buf`) that adopt-replay uses (live OR parked, so exited boards
 * stay readable for post-mortem), strips escape codes, and slices ONE page; it never
 * returns the raw unbounded buffer and never writes to the PTY. `truncatedHead` is
 * derived from ring saturation (`raw.length >= RING_CAP_BYTES`) so the page can
 * honestly report `droppedOlder` when the cap has discarded older output.
 */
export function readPtyOutput(id: string, opts?: { cursor?: number; limit?: number }): OutputPage {
  // Parked fallback is owner-scoped (R1): an active-project agent must not read a background
  // project's terminal output through a colliding board id.
  const box = sessions.get(id)?.buf ?? parkedForActiveProject(id)?.buf
  const raw = box ? readRing(box) : ''
  const truncatedHead = raw.length >= RING_CAP_BYTES
  return pageOutput(stripAnsi(raw), {
    cursor: opts?.cursor,
    limit: Math.min(opts?.limit ?? MAX_OUTPUT_PAGE, MAX_OUTPUT_PAGE),
    truncatedHead
  })
}

/**
 * E2E ONLY — append `text` straight into the live session's output ring (through the
 * real ring cap), simulating PTY output so the harness can deterministically
 * fill the buffer past the cap with known/ANSI content and assert the paged read.
 * Shell-agnostic (no dependence on what a command happens to print). Read path only;
 * exposes nothing to the renderer. Returns false if no live session holds `id`.
 */
export function debugSeedOutput(id: string, text: string): boolean {
  const s = sessions.get(id)
  if (!s) return false
  pushRing(s.buf, text)
  return true
}

/**
 * E2E (in-process smoke) ONLY — pid of the live OR parked session for `id`, so the
 * harness can assert process IDENTITY across a delete→undo (adopt must reattach the
 * SAME process, not spawn a new one). Read-only; exposes nothing new to the renderer.
 */
export function debugTerminalPid(id: string): number | null {
  return sessions.get(id)?.proc.pid ?? parked.get(id)?.proc.pid ?? null
}

/**
 * E2E ONLY — the total live/parked session counts, so the rapid-switch stress spec can
 * assert zero orphans after a settle (an adopt raced by a park must never leave a proc
 * outside both maps or duplicated in either). Read-only.
 */
export function debugSessionCounts(): { live: number; parked: number } {
  return { live: sessions.size, parked: parked.size }
}

/**
 * E2E ONLY — write directly to the live session's process (a runtime marker the
 * harness can look for in the replayed scrollback after undo). Not wired to the
 * renderer; the harness runs in MAIN and calls this directly.
 */
export function debugWriteTerminal(id: string, data: string): boolean {
  const s = sessions.get(id)
  if (!s) return false
  s.proc.write(data)
  return true
}

/**
 * 🔒 Pure core of the MCP dispatch write primitive (T4.3). Writes `text` into the live
 * session's PTY proc, keyed on the session map. ONLY terminals have sessions, so an
 * absent / non-terminal / unknown id has no entry → false (no write). A write into a
 * proc that has just exited can throw — we swallow it and return false rather than let
 * it crash MAIN (same discipline as `adoptCore`'s input forwarding). The boolean is the
 * caller's signal: the orchestrator audits a `false` as a failed dispatch and throws.
 */
export function writeToPtyCore(
  id: string,
  text: string,
  sessionMap: Map<string, { proc: Pick<pty.IPty, 'write'> }>
): boolean {
  const s = sessionMap.get(id)
  if (!s) return false
  try {
    s.proc.write(text)
    return true
  } catch {
    return false
  }
}

/**
 * 🔒 Production dispatch write (T4.3): write `text` into terminal board `id`'s PTY.
 * Returns false when no live terminal session holds the id (non-terminal target, closed
 * board, or a just-exited proc). MAIN-only; never exposed to the renderer. The MCP
 * dispatch path (mcpOrchestrator) calls this ONLY after a single-use nonce + a human
 * confirm + an audit entry have authorized the write.
 */
export function writeToPty(id: string, text: string): boolean {
  return writeToPtyCore(id, text, sessions)
}

// Hand the PTY-host bridge the private session state its reattach-as-synthetic-park and
// quit-path drain need (module-load wiring, the sessionDeps pattern).
configurePtyHostBridge({
  sessions,
  parked,
  boardCwds,
  bindProcPump,
  reapParked,
  parkTtlMs: PARK_TTL_MS,
  disposeAllPtys,
  killTree
})
