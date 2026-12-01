import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { store } from '../store.js';
import { getGitInfo } from '../git.js';
import { hasRunningBackground, isWorkingInBackground, rankSession, sortSessions } from '../rank.js';
import { getAgent, hasAgent, listAgents } from '../agents/registry.js';
import { AcpClientHost, HostClosedError, TurnInFlightError, capToolOutput, normalizeClaudeModel, type ChunkMeta, type CompactionEvent, type ElicitationOutcome, type TurnUsage } from './client-host.js';
import { watchPeerMessages, type PeerMessage } from './peer-inbox.js';
import { describeElicitationAnswer, validateElicitationContent } from './elicitation.js';
import { HANDOFF_SUMMARY_PROMPT, autoCompactDecision, capSummary, contextWindowFor, latestCompaction, readAutoCompactDefault, writeAutoCompactDefault } from '../compaction.js';
import { ptyManager } from '../pty-manager.js';
import { getUploadsDir } from '../paths.js';
import { getClaudeRateLimits, onClaudeRateLimitsChanged, refreshClaudeRateLimitsAsync, updateClaudeRateLimitsFromSdk } from '../subscriptions.js';
import { cachedAgentOptions, effortChoicesFor, effortLabel, markNewModels, rememberAgentOptions, resolveModelValue } from './agent-options.js';
import { logQueueEvent } from '../queue-log.js';
import { decideLimitResume, limitNoticeInText, parseUsageLimit, readLimitResumeMode, writeLimitResumeMode, MAX_LIMIT_STREAK, RESUME_BUFFER_MS, type RejectedLimit, type UsageLimitHit } from '../limit-resume.js';
import { IDLE_STOPS_PER_TICK, idleLabel, readIdleStopHours, writeIdleStopHours } from '../idle-stop.js';
import { appendSubagentText, completeAsyncSubagent, endAgentTasks, endOrphanedSubagents, settleEndedSubagents, stopAgentTask, stopAsyncSubagent, stopTranscriptWatchers, SUBAGENT_STOPPED, subagentStopRequest, syncAgentTasks, trackAsyncTask, trackTaskText, trackToolCall, trackToolCallUpdate, watchSubagentTranscript } from './agent-tasks.js';
import { AUTO_EFFORT } from '../types.js';
import type { SpawnedBy } from '../types.js';
import { revokeToken } from '../mcp/codepit/access.js';
import { claudeSessionName, sessionsByClaudeName } from '../mcp/codepit/claude-names.js';
import { logEvent, preview, type EventParty } from '../event-log.js';
import type { AcpSession, ContextSentRecord, PendingContext, LimitHit, LimitResumeMode, RestoreOffer, ParkedAgentResume, AgentCommand, TaskAudit, AutoCompactSetting, CompactionRecord, AgentOptions, AgentTask, AgentTaskTextDelta, AsyncTaskUpdate, QueuedPrompt, ContextTransferMode, ElicitationAction, ElicitationRecord, FileAttachment, PendingElicitation, PendingPermission, PlanEntry, SessionSummary, ThinkingEffort, TokenUsage, ToolCallRecord, TurnMessage, UserAnnotations } from '../types.js';

/**
 * Format conversation history into a structured briefing block for context transfer.
 * In 'compact' mode, the latest compaction summary and every later user/agent turn are
 * transferred with tool inputs and results. In 'full' mode, only recent turns are sent.
 * `catchUp` is for an agent session continued after other agents (`by`) handled the
 * conversation: the turns are only the ones it missed, and the header says so.
 */
export function formatSessionHistory(turns: TurnMessage[], opts?: HistoryOptions): string {
  return buildSessionHistory(turns, opts).text;
}

type HistoryOptions = { compact?: boolean; maxTurns?: number; catchUp?: { by: string[] } };

/** formatSessionHistory, with what the block covers: the turns it lists and whether it has the summary. */
export function buildSessionHistory(
  turns: TurnMessage[],
  opts?: HistoryOptions
): { text: string; turnCount: number; includesSummary: boolean } {
  const compact = opts?.compact !== false;
  // The latest compaction summary stands in for every turn before it; only later turns are listed
  const checkpoint = latestCompaction(turns);
  const relevantTurns = turns.slice(checkpoint ? checkpoint.index + 1 : 0).filter(
    (t) => (t.role === 'user' || t.role === 'agent') && (t.content || (t.toolCalls && t.toolCalls.length > 0))
  );

  if (relevantTurns.length === 0 && !checkpoint) return { text: '', turnCount: 0, includesSummary: false };

  // The default compact handover now carries every turn after the checkpoint. Callers
  // that need a bounded preview (for example, an explicit recent-turn handover) pass maxTurns.
  const maxTurns = opts?.maxTurns ?? (compact ? relevantTurns.length : 4);
  const slice = relevantTurns.slice(-maxTurns);
  const catchUpBy = opts?.catchUp && (opts.catchUp.by.length > 0 ? opts.catchUp.by.join(' and ') : 'another agent');
  // A catch-up claims to cover everything since; when it is cut, it says how much is left out
  const leftOut = relevantTurns.length - slice.length;
  const catchUpTurns = leftOut > 0
    ? `These are the last ${slice.length} of the ${relevantTurns.length} turns since then (the ${leftOut} before them are left out)`
    : 'These are the turns since then';
  const coverageLabel = compact ? 'Complete Since Checkpoint' : 'Recent Turns';
  const lines: string[] = catchUpBy
    ? [
        `[Catch-up Since You Last Took Part (${coverageLabel})]`,
        `You still have this conversation up to where you last took part. ${catchUpTurns}, while ${catchUpBy} handled the conversation:`,
      ]
    : [
        `[Prior Conversation Context (${coverageLabel})]`,
        `The following is context from prior turns in this session to maintain continuity:`,
      ];
  if (checkpoint) {
    lines.push('Summary of the conversation so far (written when its context was compacted):', checkpoint.summary);
    if (slice.length > 0) lines.push('Turns since that summary:');
  }

  for (const turn of slice) {
    if (turn.role === 'user') {
      lines.push(`- User: "${(turn.content || '').trim()}"`);
      if (turn.attachments?.length) {
        lines.push(`  Attachments: ${turn.attachments.map((a) => `${a.name} (${a.mimeType})`).join(', ')}`);
      }
    } else if (turn.role === 'agent') {
      const parts: string[] = [];
      if (turn.toolCalls && turn.toolCalls.length > 0) {
        if (compact) {
          const calls = new Map(turn.toolCalls.map((call) => [call.id, call]));
          const included = new Set<string>();
          for (const segment of turn.segments || []) {
            if (segment.kind === 'text' && segment.text.trim()) parts.push(segment.text.trim());
            else if (segment.kind === 'peer' && segment.text.trim()) parts.push(`[Message from ${segment.fromName || segment.from}]: ${segment.text.trim()}`);
            else if (segment.kind === 'tool') {
              const call = calls.get(segment.toolCallId);
              if (call) {
                parts.push(formatHandoverToolCall(call));
                included.add(call.id);
              }
            }
          }
          // Older turns may not have ordered segments; retain their complete text and all calls.
          if (!turn.segments?.some((segment) => segment.kind === 'text') && turn.content) parts.unshift(turn.content.trim());
          for (const call of turn.toolCalls) {
            if (!included.has(call.id)) parts.push(formatHandoverToolCall(call));
          }
        } else {
          if (turn.content) parts.push(turn.content.trim());
          const toolsList = turn.toolCalls
            .map((tc) => tc.title || tc.kind || 'Action')
            .slice(0, 5)
            .join(', ');
          parts.push(`[Executed: ${toolsList}${turn.toolCalls.length > 5 ? '...' : ''}]`);
        }
      } else if (turn.content) {
        parts.push(turn.content.trim());
      }
      if (parts.length > 0) {
        lines.push(`- Assistant: ${parts.join(' ')}`);
      }
    }
  }

  lines.push('---');
  return { text: lines.join('\n'), turnCount: slice.length, includesSummary: Boolean(checkpoint) };
}

/** Preserve tool evidence in a model handover; private reasoning is deliberately excluded. */
function formatHandoverToolCall(call: ToolCallRecord): string {
  const lines = [`[Tool: ${call.title || call.kind || 'Action'}${call.toolName ? ` (${call.toolName})` : ''} · ${call.status}]`];
  if (call.description) lines.push(`Description: ${call.description}`);
  if (call.input !== undefined) lines.push(`Input: ${JSON.stringify(call.input, null, 2)}`);
  if (call.output) lines.push(`Output:\n${call.output}`);
  if (call.error) lines.push(`Error:\n${call.error}`);
  if (call.diffs?.length) {
    lines.push(`File changes:\n${call.diffs.map((d) => `${d.path}\n${d.newText}`).join('\n')}`);
  }
  if (call.subagentText) lines.push(`Subagent response:\n${call.subagentText}`);
  if (call.backgroundSummary) lines.push(`Background result: ${call.backgroundSummary}`);
  return lines.join('\n');
}

/** The model to stamp on an agent turn: the one the agent runs when it refused the chosen one. */
/**
 * Add one turn's tokens to the session's totals. Sessions from before the totals
 * were summed per turn stored the context size as input, so their first turn
 * starts the count from zero.
 */
export function addTurnUsage(usage: TokenUsage, turn: TurnUsage): TokenUsage {
  const base = usage.lifetime ? usage : { ...usage, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  return {
    ...base,
    inputTokens: base.inputTokens + turn.inputTokens + turn.cachedWriteTokens,
    outputTokens: base.outputTokens + turn.outputTokens,
    cachedTokens: base.cachedTokens + turn.cachedReadTokens,
    lifetime: true,
  };
}

function stampedModel(s: AcpSession, host: AcpClientHost): string | undefined {
  return host.modelRefused ? host.options?.currentModel ?? s.model : s.model;
}

/**
 * Say in the conversation that the agent refused the chosen model and which one it runs
 * instead. The choice stays on the session, so the next start tries it again; the note is
 * not repeated until the model is switched. Returns the note it added, or null.
 */
export function noteModelRefused(s: AcpSession, host: AcpClientHost, beforeTurnId?: string): TurnMessage | null {
  const refused = host.modelRefused;
  if (!refused) return null;
  const opts = host.options;
  const running = opts?.models.find((m) => m.value === opts.currentModel)?.label || opts?.currentModel || 'its default model';
  const content = `⚠️ ${s.agentName.replace(/ \(ACP\)$/, '')} did not accept model ${refused.model} (${refused.reason}), so it is running ${running}.`;
  const last = [...s.turns].reverse().find((t) => t.role === 'system' && (t.id.endsWith('-model') || t.content?.startsWith('Switched model to')));
  if (last?.content === content) return null;
  const now = Date.now();
  const note: TurnMessage = { id: `sys-${now}-model`, role: 'system', content, timestamp: now };
  const at = beforeTurnId ? s.turns.findIndex((t) => t.id === beforeTurnId) : -1;
  if (at === -1) s.turns.push(note);
  else s.turns.splice(at, 0, note);
  return note;
}

/**
 * Reset an effort the current model does not offer to Auto, and record why in the
 * conversation. Returns the note it added, or null when the effort stands.
 */
export function reconcileEffort(s: AcpSession, options: AgentOptions): TurnMessage | null {
  if (!s.effort || s.effort === AUTO_EFFORT) return null;
  if (options.efforts.some((e) => e.value === s.effort)) return null;
  const previous = s.effort;
  s.effort = AUTO_EFFORT;
  const model = options.models.find((m) => m.value === options.currentModel)?.label || s.model || s.agentName;
  const reason = options.efforts.length === 0
    ? `${model} has no effort setting`
    : `${model} does not offer ${effortLabel(previous)} effort`;
  const note: TurnMessage = {
    id: `sys-${Date.now()}-effort`,
    role: 'system',
    content: `${reason}, so effort is back to Auto.`,
    timestamp: Date.now(),
  };
  s.turns.push(note);
  return note;
}

// A 'working' turn with no agent, permission or terminal activity for this long is treated as hung
const STALE_TURN_MS = 10 * 60_000;
// Claude creates a background command's output file as it starts; allow for a slow start
const VANISHED_TASK_GRACE_MS = 60_000;
// How long "Send now" waits for a starting agent to begin the turn before stopping it instead
const SEND_NOW_WAIT_MS = 60_000;

export class QueuedPromptNotFoundError extends Error {
  constructor() {
    super('That queued message was already sent or removed');
  }
}

export class NothingToCompactError extends Error {
  constructor() {
    super('Nothing new to compact since the last compaction');
  }
}

export class InvalidOptionError extends Error {}

/** An answer to a form that cannot be taken; `status` is the HTTP status that says why. */
export class ElicitationAnswerError extends Error {
  constructor(message: string, public readonly status: 400 | 404 | 409) {
    super(message);
  }
}

/** A restore that cannot run; `status` is the HTTP status that says why. */
export class RestoreError extends Error {
  constructor(message: string, public readonly status: 404 | 409) {
    super(message);
  }
}

/** A limit hit this soon after a limit resume counts as hitting it again straight away. */
const QUICK_REPEAT_MS = 10 * 60_000;
/** Agents a scheduled resume starts per poll; ones already running are sent at once. */
const RESUME_STARTS_PER_TICK = 3;
/** How long an agent-started turn's text stays quiet before it is checked for a limit notice. */
const LIMIT_NOTICE_QUIET_MS = 3000;

export class ScheduleError extends Error {
  constructor(message: string, public readonly status: 404 | 409) {
    super(message);
  }
}

export class AgentNotRunningError extends Error {
  constructor() {
    super('The agent is stopped. Start it first, or compact anyway to resend recent turns for the summary');
  }
}

/** Claude Code's error when its login has run out or is missing. */
const CLAUDE_LOGIN_ERROR = /Failed to authenticate|login reached its time limit|claude auth login|Please run \/login|OAuth token (?:has )?expired/i;

/** What CodePit knows about the login a running Claude agent started on. */
interface HostLogin {
  startedAt: number;
  /** A turn of this agent has ended cleanly. */
  cleanTurn: boolean;
  /** It may have started on a dead login, and so without its claude.ai connectors. */
  stale: boolean;
}

/** The running agent refused the model itself (set_config_option), as opposed to any later step of a switch. */
class ModelRefusedError extends Error {}

export class SessionManager extends EventEmitter {
  private activeHosts = new Map<string, AcpClientHost>();
  // Hosts still in start(): concurrent ensureHost() calls share one spawn
  private startingHosts = new Map<string, { host: AcpClientHost; promise: Promise<AcpClientHost> }>();
  // sendPrompt ownership per session; a newer prompt, cancel or host teardown takes it away
  private activePrompts = new Map<string, number>();
  // Sessions working on a reply their agent started on its own (a message from another session)
  private ownTurns = new Set<string>();
  private promptSeq = 0;
  private pollTimer: NodeJS.Timeout | null = null;
  // A compaction in progress per session; the agent's output during it goes to the compaction, not the transcript
  private compactionRuns = new Map<string, CompactionRun>();
  // `<sessionId>:<agent compaction id>` -> the card of a compaction the agent started on its own
  private agentCompactions = new Map<string, string>();
  // "Compact when finished" held back by background work: the stop reason of the turn it follows
  private autoCompactAfterBackground = new Map<string, string | undefined>();
  // Queued messages whose "Send now" is waiting for the turn to reach the agent
  private sendNowWaiting = new Set<string>();
  /** Whether the sidebar was last told a session is working in the background. */
  private inBackground = new Map<string, boolean>();
  /** Sessions a restore is starting the agent of now, and that restore. */
  private restoring = new Map<string, Promise<AcpSession>>();
  private unsubscribeRateLimits?: () => void;
  /** Claude's last rate-limit event this turn that said a window is used up. */
  private rejectedLimits = new Map<string, RejectedLimit>();
  /** A turn the agent started itself is checked for a limit notice once its text goes quiet. */
  private limitNoticeTimers = new Map<string, NodeJS.Timeout>();
  /** Why the session's agent is about to start, when not a message from the user; read by its next start. */
  private startReasons = new Map<string, string>();
  /** Why each due resume was last held back, so the log says it once rather than every tick. */
  private resumeHeldBack = new Map<string, string>();
  /** For each running Claude agent: when it started, and whether it may lack its claude.ai connectors. */
  private hostLogins = new WeakMap<AcpClientHost, HostLogin>();
  /** A Claude agent last failed on its login, and no Claude turn has ended cleanly since. */
  private claudeLoginFailing = false;

  constructor() {
    super();
    // Terminal output counts as turn activity, so a long-running command is not taken for a hung turn
    ptyManager.on('data', (evt: { sessionId: string }) => {
      const host = this.activeHosts.get(evt.sessionId);
      if (host) host.lastActivityAt = Date.now();
    });
  }

  /** True while the session's agent process is running (or starting). */
  isAgentRunning(sessionId: string): boolean {
    return this.activeHosts.has(sessionId) || this.startingHosts.has(sessionId);
  }

  /** True while a prompt is being delivered or the agent is still working on it. */
  isTurnInFlight(sessionId: string): boolean {
    return this.activePrompts.has(sessionId) || Boolean(this.activeHosts.get(sessionId)?.isTurnInFlight);
  }

  /**
   * Output with no prompt of CodePit's in flight: the agent is answering on its own (a message
   * from another session, a background task finishing), so the session shows as working until
   * that reply's result arrives (ownTurnEnded) or it goes silent (the poller).
   */
  private noteOwnTurn(s: AcpSession): void {
    if (this.isTurnInFlight(s.id) || this.compactionRuns.has(s.id)) return;
    this.ownTurns.add(s.id);
    if (s.state === 'working') return;
    s.state = 'working';
    store.save(s);
    this.emit('sessionsUpdated', this.listSessions());
  }

  /** Shut down the session's agent (running or still starting) and drop turn ownership. */
  private dropHost(sessionId: string, reason = 'Stopped', opts: { appQuit?: boolean; idleHours?: number } = {}): void {
    this.ownTurns.delete(sessionId);
    const running = this.activeHosts.get(sessionId);
    if (running || this.startingHosts.has(sessionId)) {
      const s = store.get(sessionId);
      logEvent({ kind: 'agent.stopped', session: eventParty(s, sessionId), agentId: s?.agentId, reason, ...(opts.idleHours !== undefined ? { idleHours: opts.idleHours } : {}) });
    }
    if (running?.sessionId) this.endAgentSession(sessionId, running.sessionId, reason);
    const run = this.compactionRuns.get(sessionId);
    if (run) this.finishCompaction(sessionId, run, { stopReason: 'cancelled' });
    this.settleAgentCompactions(sessionId, 'Stopped when the agent was stopped');
    if (opts.appQuit) {
      // Kept with the mark, as the stop below ends them: the restore asks the agent to pick them up
      const s = store.get(sessionId);
      if (s?.agentLive) {
        settleEndedSubagents(s);
        const background = runningBackgroundWork(s);
        if (background > 0) s.agentLive.backgroundRunning = background;
        else delete s.agentLive.backgroundRunning;
      }
    }
    this.settleBackgroundWork(sessionId, 'Stopped when the agent was stopped');
    const host = this.activeHosts.get(sessionId);
    if (host) {
      host.shutdown();
      this.activeHosts.delete(sessionId);
    }
    const starting = this.startingHosts.get(sessionId);
    if (starting) {
      starting.host.shutdown();
      this.startingHosts.delete(sessionId);
    }
    this.activePrompts.delete(sessionId);
    // Quitting keeps the mark: those agents are offered back on the next start
    if (!opts.appQuit) this.clearLiveMark(sessionId);
  }

  /** The session's agent is no longer running: a later start of CodePit has nothing to offer back. */
  private clearLiveMark(sessionId: string): void {
    const s = store.get(sessionId);
    if (!s?.agentLive) return;
    delete s.agentLive;
    store.save(s, { touch: false, now: true });
  }

  /**
   * Close the cards of compactions the agent started on its own: with its process gone no
   * update will ever end them. Our own run is left to finishCompaction.
   */
  private settleAgentCompactions(sessionId: string, reason: string): void {
    for (const key of this.agentCompactions.keys()) {
      if (key.startsWith(`${sessionId}:`)) this.agentCompactions.delete(key);
    }
    const s = store.get(sessionId);
    if (!s) return;
    const ownTurnId = this.compactionRuns.get(sessionId)?.turnId;
    const settled = s.turns.filter((t) => t.compaction?.status === 'running' && t.id !== ownTurnId);
    if (settled.length === 0) return;
    for (const turn of settled) {
      turn.compaction = { ...turn.compaction!, status: 'cancelled', error: reason, endedAt: Date.now() };
      turn.content = compactionLabel(turn.compaction);
    }
    store.save(s, { touch: false });
    for (const turn of settled) this.emit('sessionStream', { sessionId, type: 'compaction', turn });
  }

  private settleBackgroundWork(sessionId: string, reason: string): void {
    // Work cut short by a stop is not a finished run to compact after
    this.autoCompactAfterBackground.delete(sessionId);
    const s = store.get(sessionId);
    if (!s || !endBackgroundWork(s, reason)) return;
    store.save(s, { touch: false });
    this.emit('sessionStream', { sessionId, type: 'backgroundSettled' });
    this.refreshBackgroundStatus(sessionId);
  }

  init(): void {
    store.init();
    if (!this.unsubscribeRateLimits) {
      this.unsubscribeRateLimits = onClaudeRateLimitsChanged((rateLimits) => this.emit('claudeRateLimits', rateLimits));
    }
    // Recover any orphaned 'working' or 'crashed' sessions left behind by server restarts or crashes
    const sessions = store.getAll();
    for (const session of sessions) {
      if (session.agentId === 'claude' && session.model) {
        // A custom id is kept: the agent says at start whether it takes it
        const normalized = normalizeClaudeModel(session.model, session.model);
        if (session.model !== normalized) {
          session.model = normalized;
          store.save(session, { touch: false });
        }
      }
      // Default titles used to name the agent too; its icon says that now, so just the folder
      if (session.titleSource === 'auto' && isOldDefaultTitle(session.title, session.cwd)) {
        session.title = path.basename(session.cwd);
        store.save(session, { touch: false });
      }
      // Agent names used to end in "(ACP)", which told the user nothing
      if (renameOldAgentNames(session)) store.save(session, { touch: false });
      // Backfill historical agentId and model on turns so model switching never erases history
      let sessionChanged = false;
      let runningAgentId = session.agentId;
      let runningAgentName = session.agentName;
      let runningModel = session.model;

      for (const turn of session.turns) {
        if (turn.role === 'system' && turn.content?.startsWith('Switched model to')) {
          const match = turn.content.match(/Switched model to ([\w\.-]+)/);
          if (match && match[1]) {
            const target = match[1];
            if (target.includes('sonnet') || target.includes('opus') || target.includes('haiku')) {
              runningAgentId = 'claude';
              runningAgentName = 'Claude Code';
              runningModel = target.includes('opus') ? 'opus' : target.includes('haiku') ? 'haiku' : 'sonnet';
            } else if (target.includes('gemini') || target.includes('antigravity')) {
              runningAgentId = 'antigravity';
              runningAgentName = 'Google Antigravity';
              runningModel = target;
            } else if (target.includes('codex') || target.includes('luna') || target.includes('terra')) {
              runningAgentId = 'codex';
              runningAgentName = 'Codex CLI';
              runningModel = target;
            }
          }
        } else if (turn.role === 'agent') {
          if (!turn.agentId || !turn.model) {
            turn.agentId = runningAgentId;
            turn.agentName = runningAgentName;
            turn.model = runningModel;
            sessionChanged = true;
          }
        }
      }

      const host = this.activeHosts.get(session.id);
      // A turn waiting on an approval or a form was still in progress too
      const wasWorking =
        session.state === 'working' ||
        (!host && (session.state === 'blocked' || Boolean(session.pendingPermission || session.pendingElicitation)));
      // The agent was running when CodePit last closed (quit or crash): offer it back, never restart it here.
      // A mark another live CodePit on the same data dir owns is its agent, not ours to offer
      const live = session.agentLive;
      let offered = false;
      if (live && !host && !(live.pid !== process.pid && liveMarkOwnerAlive(live))) {
        if (!session.user.cleanup && hasAgent(session.agentId)) {
          session.restore = {
            runningSince: live.since,
            foundAt: Date.now(),
            turnInterrupted: wasWorking,
            continues: Boolean(resumableSessionId(session)),
          };
          offered = true;
        }
        delete session.agentLive;
        sessionChanged = true;
      }
      if (wasWorking && !host) {
        // The last run of CodePit ended with this turn still going: say so where the reply stops
        // Stays true after a Restore or a Dismiss, so it names no button (the restore offer says that)
        const now = Date.now();
        session.turns.push({
          id: `sys-${now}-interrupted`,
          role: 'system',
          content: (resumableSessionId(session)
            ? 'CodePit stopped while this turn was running, so the agent stopped too. Your next message continues the same agent session; ask it to carry on.'
            : 'CodePit stopped while this turn was running, so the agent stopped too. Your next message starts the agent again with a summary of this conversation.'),
          timestamp: now,
        });
      }
      if ((session.state === 'working' && (!host || !host.isTurnInFlight)) || session.state === 'crashed' || (session.state === 'blocked' && !host)) {
        session.state = 'needs_you';
        sessionChanged = true;
      }
      // A stop before this fix could record a subagent that had already finished as stopped
      if (settleEndedSubagents(session, true).length > 0) {
        sessionChanged = true;
      }
      // No agent survives a server restart, so a stored approval request or form can never be answered
      if (!host && clearPendingRequests(session)) {
        sessionChanged = true;
      }
      // Counted before they are marked stopped: a restore asks the agent to pick them up
      if (offered && session.restore) {
        // A quit stopped them already and kept the count on the mark; a crash left them running
        const running = Math.max(live?.backgroundRunning ?? 0, runningBackgroundWork(session));
        if (running > 0) session.restore.backgroundInterrupted = running;
        // The idle clock starts again with each agent start, and CodePit restarts more often than
        // the idle-stop setting: an agent unused for that long is stopped here, not offered back
        const idleHours = readIdleStopHours();
        if (idleAtRestart(session, Date.now(), idleHours)) {
          delete session.restore;
          session.turns.push({
            id: `sys-${Date.now()}-idle`,
            role: 'system',
            content: `🛑 Agent not restored after CodePit restarted: unused for over ${idleLabel(idleHours)}. Your next message starts it again.`,
            timestamp: Date.now(),
          });
          logEvent({ kind: 'agent.stopped', session: eventParty(session, session.id), agentId: session.agentId, reason: `Not restored: unused for ${idleLabel(idleHours)}`, idleHours });
        }
      }
      if (!host && endBackgroundWork(session, 'Stopped when the server restarted')) {
        sessionChanged = true;
      }
      for (const turn of session.turns) {
        if (turn.compaction?.status === 'running' && !host) {
          turn.compaction = { ...turn.compaction, status: 'failed', error: 'Stopped when the server restarted', endedAt: Date.now() };
          turn.content = compactionLabel(turn.compaction);
          sessionChanged = true;
        }
      }
      if (session.activeTerminalId && !ptyManager.getTerminal(session.activeTerminalId)) {
        session.activeTerminalId = undefined;
        sessionChanged = true;
      }
      if (sessionChanged) {
        store.save(session, { touch: false });
      }
    }
    this.startBackgroundPoller();
  }

  private startBackgroundPoller(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(async () => {
      try {
        this.runDueResumes();
      } catch (err) {
        console.error('[session-mgr] Sending scheduled resumes failed:', err);
      }
      try {
        this.endVanishedShellTasks();
      } catch (err) {
        console.error('[session-mgr] Checking background commands failed:', err);
      }
      try {
        await this.stopIdleAgents();
      } catch (err) {
        console.error('[session-mgr] Stopping idle agents failed:', err);
      }
      let anyChanged = false;
      const woke: AcpSession[] = [];
      const sessions = store.getAll();
      for (const session of sessions) {
        let changed = false;
        // Recover orphaned 'working' state when no turn is executing, and cancel a turn gone silent
        const host = this.activeHosts.get(session.id);
        if (this.compactionRuns.has(session.id) && host?.isTurnInFlight && Date.now() - host.lastActivityAt > STALE_TURN_MS) {
          console.warn(`[session-mgr] Compaction on ${session.id} silent for ${STALE_TURN_MS / 60_000}m; cancelling`);
          this.cancelPrompt(session.id, 'silent compaction').catch(() => {});
          continue;
        }
        if (session.state === 'working') {
          // A reply the agent started itself ends with its result; only one gone silent is closed here
          const ownTurnLive = this.ownTurns.has(session.id) && host && Date.now() - host.lastActivityAt < STALE_TURN_MS;
          if (!this.isTurnInFlight(session.id) && !ownTurnLive) {
            this.ownTurns.delete(session.id);
            session.state = 'needs_you';
            changed = true;
            this.emit('sessionStream', { sessionId: session.id, type: 'turnCompleted', session: turnCompletedPatch(session) });
          } else if (host?.isTurnInFlight && Date.now() - host.lastActivityAt > STALE_TURN_MS) {
            console.warn(`[session-mgr] Turn on ${session.id} silent for ${STALE_TURN_MS / 60_000}m; cancelling`);
            this.cancelPrompt(session.id, 'silent turn').catch(() => {});
            continue;
          }
        }

        // Claude's name for a running agent, kept so the session is found by it once stopped
        if (host && session.agentSessionId) {
          const name = claudeSessionName(session.agentSessionId);
          if (name && name !== session.lastAgentSessionName) {
            session.lastAgentSessionName = name;
            changed = true;
          }
        }

        // Auto-recover crashed state so user is never permanently stuck
        if (session.state === 'crashed') {
          session.state = 'needs_you';
          changed = true;
          this.emit('sessionStream', { sessionId: session.id, type: 'turnCompleted', session: turnCompletedPatch(session) });
        }

        if (wakeSnooze(session)) {
          changed = true;
          woke.push(session);
        }

        // Refresh git info (getGitInfo returns a stable null for non-git directories)
        if (session.cwd) {
          const oldGit = session.git;
          const newGit = await getGitInfo(session.cwd);
          if (
            (oldGit === null) !== (newGit === null) ||
            (oldGit && newGit && (
              oldGit.uncommittedFiles !== newGit.uncommittedFiles ||
              oldGit.unpushedCommits !== newGit.unpushedCommits ||
              oldGit.branch !== newGit.branch ||
              oldGit.mainRoot !== newGit.mainRoot
            ))
          ) {
            session.git = newGit;
            changed = true;
          }
        }

        if (changed) {
          // Bookkeeping only: keep updatedAt so the recency ranking reflects real activity
          store.save(session, { touch: false });
          anyChanged = true;
        }
      }

      if (anyChanged) {
        this.emit('sessionsUpdated', this.listSessions());
      }
      // An open session shows its reminder card at once
      for (const s of woke) this.emit('sessionStream', { sessionId: s.id, type: 'reminder', session: { user: s.user, state: s.state } });
    }, 10_000);
  }

  listSessions(): SessionSummary[] {
    const sessions = store.getAll();
    const sorted = sortSessions(sessions);

    return sorted.map((s) => ({
      id: s.id,
      agentId: s.agentId,
      agentName: s.agentName,
      title: s.title,
      cwd: s.cwd,
      startedAt: s.startedAt,
      updatedAt: s.updatedAt,
      state: s.state,
      score: s.score,
      reasons: s.reasons,
      rankFactors: s.rankFactors,
      rankSummary: s.rankSummary,
      lastPrompt: s.lastPrompt,
      recap: s.recap,
      git: s.git,
      user: s.user,
      hasPendingPermission: Boolean(s.pendingPermission),
      pendingPermissionTitle: s.pendingPermission?.title,
      hasPendingElicitation: Boolean(s.pendingElicitation),
      pendingElicitationTitle: s.pendingElicitation ? oneLine(s.pendingElicitation.message) : undefined,
      askedAt: s.pendingPermission?.requestedAt ?? s.pendingElicitation?.requestedAt,
      tokenCount: s.usage.contextTokens || (s.usage.inputTokens + s.usage.outputTokens),
      turnCount: s.turns.length,
      model: s.model || getAgent(s.agentId)?.defaultModel,
      isAgentRunning: this.activeHosts.has(s.id),
      restore: s.user.cleanup ? undefined : s.restore,
      restoring: this.restoring.has(s.id) || undefined,
      compacting: this.compactionRuns.has(s.id) || s.turns.some((t) => t.compaction?.status === 'running'),
      workingInBackground: isWorkingInBackground(s, s.state),
      titleSource: s.titleSource,
      contextTokens: s.usage.contextTokens || 0,
      contextWindow: s.contextWindow,
      lastTurnEndedAt: s.lastTurnEndedAt,
      seenAt: s.seenAt,
      cacheExpiresAt: promptCacheExpiry(s),
      // null rather than absent, so the client's merge clears one that was sent or cancelled
      scheduledResume: s.scheduledResume ?? null,
      limitHit: s.state === 'working' ? null : (s.limitHit ?? limitHitInLastTurn(s)),
      agentSessionId: s.agentSessionId,
      spawnedBy: s.spawnedBy,
      links: s.links,
      pendingStart: s.pendingStart,
    }));
  }

  /** The user has the session open: its finished turns are seen. */
  markSeen(sessionId: string): AcpSession | null {
    const s = store.get(sessionId);
    if (!s) return null;
    s.seenAt = Date.now();
    store.save(s, { touch: false });
    this.emit('sessionsUpdated', this.listSessions());
    return s;
  }

  getSession(id: string): AcpSession | null {
    const s = store.get(id);
    if (!s) return null;
    if (
      s.agentId.toLowerCase().includes('claude') ||
      s.agentId.toLowerCase().includes('anthropic') ||
      (s.model && s.model.toLowerCase().includes('claude'))
    ) {
      // Plan limits are account-wide and move with every session: the live numbers, never the
      // copy saved with this session when it last heard from its agent
      s.rateLimits = getClaudeRateLimits();
    }
    s.isAgentRunning = this.activeHosts.has(s.id);
    s.canSteer = Boolean(this.activeHosts.get(s.id)?.supportsSteering);
    // Older sessions get their agent tasks built; undone or compacted turns take theirs along
    if (syncAgentTasks(s)) store.save(s, { touch: false });
    return s;
  }

  /** Broadcast changed agent tasks, and start watching any async subagent that only a transcript can end. */
  /** Stream a chunk trackTaskText just added to the task's last segment. */
  private emitTaskText(sessionId: string, task: AgentTask, text: string, toolCallId?: string): void {
    const seg = task.segments?.[task.segments.length - 1];
    if (!seg || (seg.kind !== 'text' && seg.kind !== 'thought')) return;
    const taskText: AgentTaskTextDelta = { taskId: task.id, segmentId: seg.id, kind: seg.kind, text, toolCallId };
    if (seg.kind === 'text' && seg.messageId) taskText.messageId = seg.messageId;
    this.emit('sessionStream', { sessionId, type: 'agentTaskText', taskText });
  }

  private agentTasksChanged(sessionId: string, changed: AgentTask[]): AgentTask[] | undefined {
    const session = store.get(sessionId);
    // A subagent that ended takes the foreground subagents it started with it
    const tasks = session && changed.some((t) => t.status !== 'running') ? [...changed, ...endOrphanedSubagents(session)] : changed;
    const host = this.activeHosts.get(sessionId) ?? this.startingHosts.get(sessionId)?.host;
    for (const task of tasks) {
      // Stamped once, when first seen: which agent, model and agent session it ran under. A task
      // older than the running agent (e.g. stopped when it exited) came from another run: left as is
      if (session && host && !task.audit?.agentId && task.startedAt >= host.createdAt) {
        task.audit = {
          ...task.audit,
          agentId: session.agentId,
          agentName: session.agentName,
          model: host.options?.currentModel ?? session.model,
          agentSessionId: host.sessionId ?? undefined,
        };
      }
      if (session && task.audit && !task.audit.transcriptPath) {
        const file = claudeSubagentTranscript(session, task.audit);
        if (file) task.audit.transcriptPath = file;
      }
    }
    for (const task of tasks) {
      if (task.kind !== 'subagent' || task.status !== 'running' || !task.toolCallId) continue;
      const call = findToolCall(store.get(sessionId)!, task.toolCallId)?.call;
      if (!call?.agentOutputFile) continue;
      watchSubagentTranscript(
        `${sessionId}:${task.id}`,
        call.agentOutputFile,
        () => store.get(sessionId)?.agentTasks?.find((t) => t.id === task.id)?.status === 'running',
        (report, stopped) => {
          const s = store.get(sessionId);
          const done = s && (stopped ? stopAsyncSubagent(s, task.id, SUBAGENT_STOPPED) : completeAsyncSubagent(s, task.id, report));
          if (!s || !done) return;
          const orphans = endOrphanedSubagents(s);
          store.save(s, { touch: false });
          const owner = done.call && findToolCall(s, done.call.id);
          this.emit('sessionStream', { sessionId, type: 'backgroundUpdate', toolCall: done.call, turn: owner?.turn, agentTasks: [done.task, ...orphans] });
          this.recheckAutoCompact(sessionId);
        },
        () => {
          // A task left 'running' for good would hold back "Compact when finished" forever
          const s = store.get(sessionId);
          const ended = s && stopAgentTask(s, task.id, 'No sign of it finishing after 6 hours');
          if (!s || !ended) return;
          const orphans = endOrphanedSubagents(s);
          store.save(s, { touch: false });
          this.emit('sessionStream', { sessionId, type: 'agentTask', agentTasks: [ended, ...orphans] });
          this.recheckAutoCompact(sessionId);
        }
      );
    }
    return tasks.length > 0 ? tasks : undefined;
  }

  async createSession(opts: {
    agentId: string;
    cwd: string;
    title?: string;
    model?: string;
    failoverFromId?: string;
    /** A fork's handover, sent with the first prompt. */
    pendingContext?: PendingContext;
    initialPrompt?: string;
    /** An existing conversation owned by this agent to continue in this new CodePit session. */
    importAgentSessionId?: string;
    /** Started by another session through CodePit's MCP server. */
    spawnedBy?: SpawnedBy;
    tags?: string[];
    /** The approval mode to start in (an agentOptions.modes value). */
    mode?: string;
    /**
     * Keep the agent stopped and hold this prompt until the user starts the session
     * (startPendingSession) or discards it. Takes the place of initialPrompt.
     */
    holdPrompt?: { prompt: string; requestedBy: string };
  }): Promise<AcpSession> {
    if (!hasAgent(opts.agentId)) throw new Error(`Unknown agent: ${opts.agentId}`);
    const id = `acp-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const agent = getAgent(opts.agentId);
    let model = opts.model || agent.defaultModel;
    if (agent.id === 'claude') {
      model = normalizeClaudeModel(model, model);
    }
    const git = await getGitInfo(opts.cwd);
    const folderName = path.basename(opts.cwd) || 'workspace';
    // The vendor icon already says which agent: the default title is just the folder
    const title = opts.title || folderName;
    const importAgentSessionId = opts.importAgentSessionId?.trim();
    if (importAgentSessionId && !isSafeImportedSessionId(importAgentSessionId)) {
      throw new Error('The agent session id contains unsupported characters');
    }
    // Two CodePit sessions continuing one agent session would write into the same conversation
    const owner = importAgentSessionId ? agentSessionOwner(agent.id, importAgentSessionId) : undefined;
    if (owner) throw new Error(`That agent session is already continued by the CodePit session "${owner.title}"`);

    const session: AcpSession = {
      id,
      agentId: agent.id,
      agentName: agent.name,
      title,
      model,
      titleSource: opts.title ? 'user' : 'auto',
      cwd: opts.cwd,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      state: 'quiet',
      score: 10,
      reasons: ['initialized'],
      lastPrompt: '',
      recap: `Session created with ${agent.name} in ${folderName}`,
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, contextTokens: 0, lifetime: true },
      git,
      user: {
        priority: null,
        pinned: false,
        snoozedUntil: null,
        tags: opts.tags ?? [],
        cleanup: false,
      },
      pendingPermission: null,
      turns: [],
      failoverFromId: opts.failoverFromId,
      ...(opts.mode ? { mode: opts.mode } : {}),
      ...(opts.spawnedBy ? { spawnedBy: opts.spawnedBy } : {}),
      ...(opts.holdPrompt ? { pendingStart: { ...opts.holdPrompt, requestedAt: Date.now() }, state: 'needs_you' as const, recap: 'Waiting for you to start it' } : {}),
      pendingContext: opts.pendingContext,
      // An imported conversation is deliberately only an agent resume, not a copy of its
      // transcript into CodePit. The source app remains the owner of that history.
      ...(importAgentSessionId
        ? { agentResume: { agentId: agent.id, sessionId: importAgentSessionId, cwd: opts.cwd, savedAt: Date.now() }, skipClaudeAdoption: true }
        : {}),
      rateLimits: (agent.id === 'claude' || agent.provider === 'anthropic') ? getClaudeRateLimits() : undefined,
      autoCompact: readAutoCompactDefault(),
      // Claude in Chrome starts on; the composer's settings menu turns it off per session
      ...(agent.id === 'claude' ? { chrome: true } : {}),
    };

    store.save(session);
    this.emit('sessionsUpdated', this.listSessions());
    logEvent({ kind: 'session.created', session: eventParty(session), agentId: session.agentId, reason: opts.spawnedBy ? `Started by the session "${store.get(opts.spawnedBy.sessionId)?.title ?? opts.spawnedBy.sessionId}"` : 'Created by you' });
    if (session.pendingStart) return session;

    // Spin up host; a session whose agent never started is removed rather than left as a zombie
    try {
      await this.ensureHost(session, { reason: 'Session created' });
    } catch (err) {
      this.dropHost(id);
      store.delete(id);
      this.emit('sessionsUpdated', this.listSessions());
      throw err;
    }

    if (opts.initialPrompt) {
      // fire prompt asynchronously
      this.sendPrompt(session.id, opts.initialPrompt).catch((err) => {
        console.error(`[session-mgr] Error sending initial prompt:`, err);
      });
    }

    return session;
  }

  /**
   * The running agent for a session, starting it if needed. A new start continues the saved
   * agent session when the agent can resume it; otherwise it is a new agent session, and
   * the next prompt hands it the conversation (contextHandoffPending). `beforeTurnId` places
   * the note about how it started before that turn (the prompt that caused the start).
   */
  private async ensureHost(session: AcpSession, opts: { beforeTurnId?: string; reason?: string } = {}): Promise<AcpClientHost> {
    const existing = this.activeHosts.get(session.id);
    if (existing) return existing;
    const starting = this.startingHosts.get(session.id);
    if (starting) return starting.promise;
    const reason = opts.reason ?? this.startReasons.get(session.id) ?? 'A message was sent';
    this.startReasons.delete(session.id);

    const host = this.createHost(session);
    host.resumeSessionId = resumableSessionId(session) ?? adoptClaudeSession(session, opts.beforeTurnId);
    const promise = (async () => {
      try {
        await host.start();
      } catch (err: any) {
        // Kill whatever start() managed to spawn so a failed start never leaks a process
        host.shutdown();
        logEvent({ kind: 'agent.failed', session: eventParty(store.get(session.id) ?? session), agentId: session.agentId, reason, error: err?.message || String(err) });
        throw err;
      } finally {
        if (this.startingHosts.get(session.id)?.host === host) this.startingHosts.delete(session.id);
      }
      if (host.isShutdown) throw new Error('Agent was stopped while starting');
      this.activeHosts.set(session.id, host);
      // Claude Code loads the claude.ai connectors once, at launch, with the login it has then
      if (session.agentId === 'claude') this.hostLogins.set(host, { startedAt: Date.now(), cleanTurn: false, stale: this.claudeLoginFailing });
      logEvent({ kind: 'agent.started', session: eventParty(store.get(session.id) ?? session), agentId: session.agentId, reason, resumed: host.resumed });
      // Claude's adapter leaves messages from other sessions out of its feed; its transcript has them
      if (session.agentId === 'claude' && host.sessionId) {
        watchPeerMessages(
          claudeSessionTranscript(session.cwd, host.sessionId),
          () => !host.isShutdown && this.activeHosts.get(session.id) === host,
          (peer) => host.emit('peerMessage', peer)
        );
      }
      const current = store.get(session.id);
      if (current) {
        if (host.mcpInfo) current.mcp = host.mcpInfo;
        this.recordAgentStart(current, host, opts.beforeTurnId);
        noteModelRefused(current, host, opts.beforeTurnId);
        // On disk for as long as it runs: a quit or a crash leaves it, and the next start offers a restore
        current.agentLive = { since: Date.now(), pid: process.pid, started: PROCESS_STARTED, boot: bootTime() };
        // Any start (a message, Start, compact, restore) is the user taking the session back
        delete current.restore;
        // Every start says so, not only Start: one a message made would otherwise leave an open
        // session showing the agent stopped (and offering Resume) while it runs
        current.isAgentRunning = true;
        store.save(current, { touch: false, now: true });
        this.emit('sessionStream', {
          sessionId: current.id,
          type: 'agentSession',
          // Always an array so the client's shallow merge clears an emptied list
          session: { agentSessionId: current.agentSessionId, agentResume: current.agentResume, parkedAgentResumes: current.parkedAgentResumes ?? [], agentSessions: current.agentSessions, turns: current.turns, restore: undefined, isAgentRunning: true },
        });
      }
      return host;
    })();
    this.startingHosts.set(session.id, { host, promise });
    return promise;
  }

  private createHost(session: AcpSession): AcpClientHost {
    const agent = getAgent(session.agentId);
    const host = new AcpClientHost(
      session.id,
      agent,
      session.cwd,
      () => {
        const s = store.get(session.id);
        return Boolean(s?.user.autoApprove);
      },
      session.model,
      session.effort
    );
    host.mode = session.mode;
    host.fastMode = session.fastMode;
    host.chrome = session.chrome;

    let activeAgentTurn: TurnMessage | null = null;

    const ensureAgentTurn = (s: AcpSession): TurnMessage => {
      // A reply the agent started on its own (e.g. after a background task finished) has no
      // prompt whose end closes it, so a message sent since then starts the next reply
      if (activeAgentTurn) {
        const at = s.turns.findIndex((t) => t.id === activeAgentTurn!.id);
        if (at === -1 || s.turns.slice(at + 1).some((t) => t.role === 'user')) activeAgentTurn = null;
      }
      if (!activeAgentTurn) {
        activeAgentTurn = {
          id: `msg-${Date.now()}`,
          role: 'agent',
          thoughts: '',
          content: '',
          toolCalls: [],
          segments: [],
          timestamp: Date.now(),
          agentId: s.agentId,
          agentName: s.agentName,
          model: stampedModel(s, host),
        };
        s.turns.push(activeAgentTurn);
      }
      activeAgentTurn.segments = activeAgentTurn.segments || [];
      this.noteOwnTurn(s);
      return activeAgentTurn;
    };

    host.on('thought', (text: string, meta: ChunkMeta) => {
      const s = store.get(session.id);
      if (!s) return;
      if (this.compactionRuns.has(session.id)) return; // reasoning behind a summary is not shown
      if (meta.parentToolUseId) {
        // A subagent's reasoning stays out of the main transcript; its own view shows it
        const task = trackTaskText(s, meta.parentToolUseId, 'thought', text);
        if (task) this.emitTaskText(s.id, task, text);
        return;
      }
      const turn = ensureAgentTurn(s);
      turn.thoughts = (turn.thoughts || '') + text;
      appendTextSegment(turn, 'thought', text);
      this.emit('sessionStream', { sessionId: s.id, type: 'thought', text, turn: withoutToolCalls(turn) });
    });

    host.on('peerMessage', (peer: PeerMessage) => {
      const s = store.get(session.id);
      if (!s || this.compactionRuns.has(session.id)) return;
      // Filed where the agent read it: mid-reply, or starting the reply it wakes an idle session for
      const turn = ensureAgentTurn(s);
      turn.segments!.push({ kind: 'peer', id: `seg-${Date.now().toString(36)}-${turn.segments!.length}`, ...peer });
      store.save(s);
      const sender = findByClaudeName(peer.fromName ?? peer.from);
      logEvent({
        kind: 'message.received',
        via: 'claude',
        from: { sessionId: sender?.id, title: sender?.title, name: peer.fromName ?? peer.from },
        to: { sessionId: s.id, title: s.title, name: s.lastAgentSessionName },
        preview: preview(peer.text),
      });
      this.emit('sessionStream', { sessionId: s.id, type: 'message', text: '', turn: withoutToolCalls(turn) });
    });

    host.on('message', (text: string, meta: ChunkMeta) => {
      const s = store.get(session.id);
      if (!s) return;
      const run = this.compactionRuns.get(session.id);
      if (run) {
        // The handoff summary; kept out of the transcript and shown in the compaction's card
        if (!meta.parentToolUseId) run.text += text;
        return;
      }
      if (meta.parentToolUseId) {
        // A subagent's reply belongs to the call that spawned it, not the main thread.
        const owner = findToolCall(s, meta.parentToolUseId);
        const task = trackTaskText(s, meta.parentToolUseId, 'text', text, meta.messageId);
        if (owner) owner.call.subagentText = appendSubagentText(owner.call.subagentText, text);
        // Only the chunk goes out, as for the main thread; resending the whole call or task per chunk grows with its length
        if (task) this.emitTaskText(s.id, task, text, owner?.call.id);
        else if (owner) this.emit('sessionStream', { sessionId: s.id, type: 'toolCallUpdate', toolCall: owner.call, turn: withoutToolCalls(owner.turn) });
        return;
      }
      const turn = ensureAgentTurn(s);
      // A new messageId starts a new message; join with a paragraph break so the
      // aggregate content doesn't glue sentences together ("…instead.I'll…").
      const startsNewMessage = Boolean(turn.content) && !continuesLastText(turn, meta.messageId);
      turn.content = (turn.content || '') + (startsNewMessage && !turn.content!.endsWith('\n') ? '\n\n' : '') + text;
      appendTextSegment(turn, 'text', text, meta.messageId);
      // The recap previews the agent's latest message, not the start of the turn.
      const latest = (turn.segments!.filter((seg) => seg.kind === 'text').pop() as { text: string } | undefined)?.text || turn.content;
      s.recap = latest.trim().replace(/\s+/g, ' ').slice(0, 160) + (latest.length > 160 ? '…' : '');
      this.emit('sessionStream', { sessionId: s.id, type: 'message', text, turn: withoutToolCalls(turn) });
      // A turn CodePit sent is checked when it ends; one the agent started itself has no end to wait for
      if (!this.activePrompts.has(s.id)) this.checkLimitNoticeSoon(s.id);
    });

    host.on('toolCall', (record: ToolCallRecord) => {
      const s = store.get(session.id);
      if (!s) return;
      // A subagent's calls can arrive after the parent's turn has ended; keep
      // them with the turn that holds the spawning call.
      const owner = record.parentToolUseId ? findToolCall(s, record.parentToolUseId) : null;
      // A call made while compacting stays with the compaction's turn, out of the reply flow
      const run = this.compactionRuns.get(session.id);
      const compactionTurn = !owner && run ? s.turns.find((t) => t.id === run.turnId) : undefined;
      const turn = owner ? owner.turn : compactionTurn ?? ensureAgentTurn(s);
      turn.toolCalls = turn.toolCalls || [];
      turn.toolCalls.push(record);
      if (!record.parentToolUseId && !compactionTurn) {
        turn.segments = turn.segments || [];
        turn.segments.push({ kind: 'tool', id: `seg-${record.id}`, toolCallId: record.id });
      }
      const agentTasks = this.agentTasksChanged(s.id, trackToolCall(s, record));
      logClaudeSend(s, record);
      store.save(s);
      this.emit('sessionStream', { sessionId: s.id, type: 'toolCall', toolCall: record, turn: withoutToolCalls(turn), agentTasks });
    });

    host.on('toolCallUpdate', (record: ToolCallRecord) => {
      const s = store.get(session.id);
      if (!s) return;
      const owner = findToolCall(s, record.id);
      if (!owner) return;
      const patch = Object.fromEntries(Object.entries(record).filter(([, v]) => v !== undefined));
      const wasOpen = owner.call.status !== 'completed' && owner.call.status !== 'failed';
      Object.assign(owner.call, patch);
      if (wasOpen) logClaudeSend(s, owner.call);
      const agentTasks = this.agentTasksChanged(s.id, trackToolCallUpdate(s, owner.call));
      store.save(s);
      this.emit('sessionStream', { sessionId: s.id, type: 'toolCallUpdate', toolCall: owner.call, turn: withoutToolCalls(owner.turn), agentTasks });
    });

    // Background shells and other async work settle after their tool call has
    // completed; the task's final state is what ends the "Background" status.
    const taskCalls = new Map<string, string>();
    const taskOutputs = new Map<string, string>();
    host.on('asyncTask', (u: AsyncTaskUpdate) => {
      if (u.toolCallId) taskCalls.set(u.asyncTaskId, u.toolCallId);
      const callId = u.toolCallId ?? taskCalls.get(u.asyncTaskId);
      const s = store.get(session.id);
      if (!s) return;
      // Every task gets a record, even one no tool call can be matched to
      const idsBefore = (s.agentTasks || []).map((t) => t.id);
      const task = trackAsyncTask(s, u, callId && findToolCall(s, callId) ? callId : undefined);
      const orphans = task && task.status !== 'running' ? endOrphanedSubagents(s) : [];
      // A duplicate record merged into this one is gone; the client must drop it too
      const removed = idsBefore.filter((id) => !s.agentTasks?.some((t) => t.id === id));
      const removedAgentTaskIds = removed.length > 0 ? removed : undefined;
      const owner = callId ? findToolCall(s, callId) : null;
      if (!owner) {
        if (task) {
          store.save(s, { touch: false });
          this.emit('sessionStream', { sessionId: s.id, type: 'agentTask', agentTasks: [task, ...orphans], removedAgentTaskIds });
          this.recheckAutoCompact(s.id);
        }
        return;
      }
      const call = owner.call;
      call.background = true;
      if (u.outputFilePath) taskOutputs.set(u.asyncTaskId, u.outputFilePath);
      if (u.state && u.state !== 'running') {
        call.backgroundState = u.state;
        call.backgroundEndedAt = Date.now();
        if (u.summary) call.backgroundSummary = u.summary;
        // The call's own output is only "running in background with ID …"; show what it printed
        const output = readTaskOutput(u.outputFilePath ?? taskOutputs.get(u.asyncTaskId));
        if (output !== undefined) call.output = output;
      } else if (!call.backgroundState) {
        call.backgroundState = 'running';
      }
      if (task) trackToolCallUpdate(s, call);
      store.save(s, { touch: false });
      // Not 'toolCallUpdate': the turn may be long over, and that event marks the session working
      this.emit('sessionStream', { sessionId: s.id, type: 'backgroundUpdate', toolCall: call, turn: withoutToolCalls(owner.turn), agentTasks: task ? [task, ...orphans] : undefined, removedAgentTaskIds });
      this.recheckAutoCompact(s.id);
    });

    host.on('plan', (entries: PlanEntry[]) => {
      const s = store.get(session.id);
      if (!s) return;
      s.plan = entries;
      store.save(s);
      this.emit('sessionStream', { sessionId: s.id, type: 'plan', plan: entries, session: { plan: entries } });
    });

    host.on('agentOptions', (reported: AgentOptions) => {
      const s = store.get(session.id);
      if (!s) return;
      const options = markNewModels(s.agentId, reported);
      s.agentOptions = options;
      // Cache under the stored model id only when the agent is actually running that model
      const runningStored = !options.currentModel || resolveModelValue(s.model, options.models) === options.currentModel;
      rememberAgentOptions(s.agentId, runningStored ? s.model : undefined, options);
      const note = reconcileEffort(s, options);
      // Claude Code only runs ultracode on models with an xhigh level
      if (s.ultracode && options.efforts.length > 0 && !options.efforts.some((e) => e.value === 'xhigh')) s.ultracode = false;
      store.save(s, { touch: false });
      this.emit('sessionStream', {
        sessionId: s.id,
        type: 'agentOptions',
        session: { agentOptions: options, effort: s.effort, canSteer: host.supportsSteering, ultracode: s.ultracode },
        ...(note ? { turn: note } : {}),
      });
    });

    host.on('availableCommands', (commands: AgentCommand[]) => {
      const s = store.get(session.id);
      if (!s) return;
      s.agentCommands = commands;
      store.save(s, { touch: false });
      this.emit('sessionStream', { sessionId: s.id, type: 'agentCommands', session: { agentCommands: commands } });
    });

    host.on('contextWindow', (size: number) => {
      const s = store.get(session.id);
      if (!s || s.contextWindow === size) return;
      s.contextWindow = size;
      store.save(s, { touch: false });
      this.emit('sessionStream', { sessionId: s.id, type: 'contextWindow', session: { contextWindow: size } });
    });

    host.on('contextUsage', (tokens) => {
      const s = store.get(session.id);
      if (!s) return;
      s.usage = { ...s.usage, contextTokens: tokens };
      store.save(s);
      this.emit('sessionStream', { sessionId: s.id, type: 'usage', usage: s.usage });
    });

    // Every turn adds to the session's totals, whichever agent ran it, so they survive compactions and switches
    host.on('turnUsage', (turn) => {
      const s = store.get(session.id);
      if (!s) return;
      s.usage = addTurnUsage(s.usage, turn);
      store.save(s);
      this.emit('sessionStream', { sessionId: s.id, type: 'usage', usage: s.usage });
    });

    host.on('permissionRequested', (perm: PendingPermission) => {
      const s = store.get(session.id);
      if (!s) return;
      s.pendingPermission = perm;
      s.state = 'blocked';
      store.save(s);
      this.emit('permissionRequested', { sessionId: s.id, permission: perm, state: s.state });
      this.emit('sessionsUpdated', this.listSessions());
    });

    host.on('permissionResolved', (permId: string, info?: { cancelled: boolean }) => {
      const s = store.get(session.id);
      if (!s) return;
      s.pendingPermission = null;
      if (!info?.cancelled) s.state = 'working';
      store.save(s);
      this.emit('permissionResolved', { sessionId: s.id, permId, state: s.state });
      this.emit('sessionsUpdated', this.listSessions());
    });

    host.on('elicitationRequested', (asked: PendingElicitation) => {
      const s = store.get(session.id);
      if (!s) return;
      const record: ElicitationRecord = { requestId: asked.requestId, message: asked.message, fields: asked.fields, status: 'pending', requestedAt: asked.requestedAt };
      // The question goes on the call that asked it (Claude's AskUserQuestion), else on a card of its own
      let owner = findToolCall(s, asked.toolCallId);
      const e = owner ? asked : { ...asked, toolCallId: `elicitation:${asked.requestId}` };
      s.pendingElicitation = e;
      s.state = 'blocked';
      if (owner) {
        owner.call.elicitation = record;
      } else {
        const turn = ensureAgentTurn(s);
        const call: ToolCallRecord = {
          id: e.toolCallId,
          title: oneLine(e.message) || 'Question',
          kind: 'other',
          toolName: 'Question',
          status: 'pending',
          startedAt: e.requestedAt,
          elicitation: record,
        };
        turn.toolCalls = turn.toolCalls || [];
        turn.toolCalls.push(call);
        turn.segments = turn.segments || [];
        turn.segments.push({ kind: 'tool', id: `seg-${call.id}`, toolCallId: call.id });
        owner = { turn, call };
      }
      store.save(s);
      // Not 'toolCall': that event marks the session working, and it is waiting on the user
      this.emit('sessionStream', { sessionId: s.id, type: 'elicitation', toolCall: owner.call, turn: withoutToolCalls(owner.turn), session: { pendingElicitation: e, state: s.state } });
      this.emit('elicitationRequested', { sessionId: s.id, elicitation: e });
      this.emit('sessionsUpdated', this.listSessions());
    });

    host.on('elicitationResolved', (requestId: string, outcome: ElicitationOutcome) => {
      const s = store.get(session.id);
      if (!s) return;
      if (s.pendingElicitation?.requestId === requestId) s.pendingElicitation = null;
      // Answered, or withdrawn by the agent, the turn carries on; a cancel from here ends it
      if ((outcome.action !== 'cancel' || outcome.withdrawn) && host.isTurnInFlight) s.state = 'working';
      const owner = findElicitationCall(s, requestId);
      if (owner) settleElicitationRecord(owner.call, outcome);
      store.save(s);
      if (owner) this.emit('sessionStream', { sessionId: s.id, type: 'elicitation', toolCall: owner.call, turn: withoutToolCalls(owner.turn), session: { pendingElicitation: s.pendingElicitation ?? null, state: s.state } });
      this.emit('elicitationResolved', { sessionId: s.id, requestId, action: outcome.action });
      this.emit('sessionsUpdated', this.listSessions());
    });

    host.on('ownTurnEnded', () => {
      const s = store.get(session.id);
      if (!s || !this.ownTurns.delete(session.id) || this.isTurnInFlight(session.id)) return;
      activeAgentTurn = null;
      s.state = 'needs_you';
      s.lastTurnEndedAt = Date.now();
      store.save(s, { now: true });
      this.emit('sessionStream', { sessionId: s.id, type: 'turnCompleted', session: turnCompletedPatch(s) });
      this.emit('sessionsUpdated', this.listSessions());
    });

    host.on('turnCompleted', () => {
      const s = store.get(session.id);
      if (!s) return;
      activeAgentTurn = null;
      // The compaction settles its own state, and must not count as a fresh reply
      if (this.compactionRuns.has(session.id)) return;
      s.state = 'needs_you';
      s.lastTurnEndedAt = Date.now();
      store.save(s, { now: true });
      this.emit('sessionStream', { sessionId: s.id, type: 'turnCompleted', session: turnCompletedPatch(s) });
      this.emit('sessionsUpdated', this.listSessions());

      // Update git in background without blocking state transition
      getGitInfo(s.cwd).then((git) => {
        if (git) {
          const fresh = store.get(session.id);
          if (fresh) {
            fresh.git = git;
            store.save(fresh);
            this.emit('sessionsUpdated', this.listSessions());
          }
        }
      }).catch(() => {});
    });

    host.on('promptSuggestion', (suggestion: string) => {
      const s = store.get(session.id);
      if (s) {
        s.promptSuggestion = suggestion;
        store.save(s);
        this.emit('sessionStream', { sessionId: s.id, type: 'promptSuggestion', promptSuggestion: suggestion });
        this.emit('sessionsUpdated', this.listSessions());
      }
    });

    host.on('agentTitle', (title: string | null) => {
      const s = store.get(session.id);
      // A name the user gave always wins; a cleared agent title keeps the last one. Claude
      // falls back to the raw first prompt until it can generate a title, and a bare slash
      // command ("/usage") names nothing
      if (!s || !title || s.titleSource === 'user' || s.title === title || /^\/\S+$/.test(title)) return;
      s.title = title;
      s.titleSource = 'agent';
      store.save(s, { touch: false });
      this.emit('sessionStream', { sessionId: s.id, type: 'title', session: { title, titleSource: 'agent' } });
      this.emit('sessionsUpdated', this.listSessions());
    });

    // Open views hear about the new numbers through onClaudeRateLimitsChanged (see init)
    host.on('rateLimitUpdate', (info: any) => {
      updateClaudeRateLimitsFromSdk(info);
      // Kept for the turn's end: a turn stopped on the limit is resumed at this reset
      if (info?.status === 'rejected') {
        const resetsAt = typeof info.resetsAt === 'number' ? (info.resetsAt > 1e11 ? info.resetsAt : info.resetsAt * 1000) : undefined;
        this.rejectedLimits.set(session.id, { type: info.rateLimitType, resetsAt, seenAt: Date.now() });
      }
    });

    host.on('error', (err) => {
      console.warn(`[session-mgr] Agent error on session ${session.id}:`, err);
      this.noteLoginFailure(session.id, err);
      const s = store.get(session.id);
      if (!s) return;
      if (this.compactionRuns.has(session.id)) {
        // Reported on the compaction's card when its prompt fails
        activeAgentTurn = null;
        return;
      }
      s.state = 'needs_you';
      // The agent may outlive its failed turn: answer what it still waits on, not just the record
      host.cancelPendingRequests();
      clearPendingRequests(s);
      if (!activeAgentTurn) {
        activeAgentTurn = {
          id: `msg-${Date.now()}`,
          role: 'agent',
          thoughts: '',
          content: `⚠️ Agent error: ${err.message || 'The agent process encountered an error.'}`,
          toolCalls: [],
          timestamp: Date.now(),
          agentId: s.agentId,
          agentName: s.agentName,
          model: stampedModel(s, host),
        };
        s.turns.push(activeAgentTurn);
      } else if (!activeAgentTurn.content) {
        activeAgentTurn.content = `⚠️ Agent error: ${err.message || 'The agent process encountered an error.'}`;
      }
      activeAgentTurn = null;
      store.save(s);
      this.emit('sessionStream', { sessionId: s.id, type: 'turnCompleted', session: turnCompletedPatch(s) });
      this.emit('sessionsUpdated', this.listSessions());
    });

    host.on('compaction', (u: CompactionEvent) => {
      if (this.applyCompactionUpdate(session.id, u)) activeAgentTurn = null;
    });

    host.on('terminalCreated', (termId: string) => {
      const s = store.get(session.id);
      if (!s) return;
      s.activeTerminalId = termId;
      store.save(s);
      this.emit('sessionsUpdated', this.listSessions());
      this.emit('sessionStream', { sessionId: s.id, type: 'terminalCreated', terminalId: termId });
    });

    host.on('terminalReleased', () => {
      const s = store.get(session.id);
      if (!s) return;
      s.activeTerminalId = undefined;
      store.save(s);
      this.emit('sessionsUpdated', this.listSessions());
      this.emit('sessionStream', { sessionId: s.id, type: 'terminalReleased' });
    });

    host.on('closed', () => {
      // Only the registered host may clear the session; a replaced host's exit must not orphan its successor
      if (this.activeHosts.get(session.id) !== host) return;
      if (host.sessionId) this.endAgentSession(session.id, host.sessionId, 'The agent process exited');
      this.activeHosts.delete(session.id);
      logEvent({ kind: 'agent.exited', session: eventParty(store.get(session.id), session.id), agentId: session.agentId, reason: 'The agent process exited on its own' });
      // It exited by itself while CodePit was up: it was not running at shutdown
      this.clearLiveMark(session.id);
      this.activePrompts.delete(session.id);
      this.ownTurns.delete(session.id);
      activeAgentTurn = null;
      this.settleAgentCompactions(session.id, 'Stopped when the agent exited');
      this.settleBackgroundWork(session.id, 'Stopped when the agent exited');
      const s = store.get(session.id);
      if (s && (s.state === 'working' || s.state === 'blocked' || s.pendingPermission || s.pendingElicitation)) {
        s.state = 'needs_you';
        clearPendingRequests(s);
        store.save(s);
        this.emit('sessionStream', { sessionId: s.id, type: 'turnCompleted', session: turnCompletedPatch(s) });
        this.emit('sessionsUpdated', this.listSessions());
      }
    });

    return host;
  }

  async sendPrompt(sessionId: string, promptText: string, attachments?: FileAttachment[], opts: { stopRequest?: TurnMessage['stopRequest'] } = {}): Promise<void> {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    // One turn at a time: the web client cancels the running turn before sending ("Send & Interrupt")
    if (this.isTurnInFlight(sessionId)) throw new TurnInFlightError();
    const seq = ++this.promptSeq;
    this.activePrompts.set(sessionId, seq);
    this.ownTurns.delete(sessionId);
    // This turn's own end decides about compaction now
    this.autoCompactAfterBackground.delete(sessionId);
    this.rejectedLimits.delete(sessionId);
    // A message sent now replaces one waiting to be sent later, and resumes a limited session
    session.scheduledResume = null;
    session.limitHit = null;
    // Replying is dealing with the reminder
    if (session.user.reminder) session.user.reminder = null;
    // Any message starts a session that was waiting to be started
    delete session.pendingStart;

    const savedAttachments = saveAttachments(sessionId, attachments);

    session.lastPrompt = promptText;
    session.turns.push({
      id: `usr-${Date.now()}`,
      role: 'user',
      content: promptText,
      attachments: savedAttachments.length > 0 ? savedAttachments : undefined,
      timestamp: Date.now(),
      agentId: session.agentId,
      agentName: session.agentName,
      model: session.model,
      ...(opts.stopRequest ? { stopRequest: opts.stopRequest } : {}),
    });

    session.state = 'working';
    session.agentStopped = false;
    session.promptSuggestion = undefined;
    // Claude's keywords go to the agent, not into the transcript; a slash command takes none
    const keywords = isSlashCommand(promptText) || opts.stopRequest ? [] : takeKeywords(session);
    const userTurn = session.turns[session.turns.length - 1];
    if (keywords.length > 0) userTurn.keywords = keywords;
    // /clear empties Claude's own context: continuing that session later would not bring it back
    if (promptText.trim() === '/clear') dropAgentResume(session, 'Context cleared by /clear');

    store.save(session, { now: true });
    this.emit('sessionsUpdated', this.listSessions());

    let endedCleanly = false;
    let turnStopReason: string | undefined;
    const turnStartedAt = Date.now();
    try {
      let host = await this.ensureHost(session, { beforeTurnId: userTurn.id });
      // Stopped or replaced while the agent was starting: the newer action owns the session now
      if (this.activePrompts.get(sessionId) !== seq) return;
      host = await this.restartIfLoginStale(session, host, seq);
      if (this.activePrompts.get(sessionId) !== seq) return;
      // A new agent session (not a continued one) gets the conversation so far with this prompt
      const promptWithAttachments = withKeywords(withAttachmentNotes(promptText, savedAttachments), keywords);
      let promptToSendToHost = promptWithAttachments;
      const current = store.get(sessionId);
      let contextSent: Omit<ContextSentRecord, 'text'> | undefined;
      if (current?.contextHandoffPending) {
        const turns = handoffTurns(current, userTurn.id);
        const catchUp = catchUpFor(current, turns);
        const mode = current.contextMode === 'full' ? 'full' : 'compact';
        const history = buildSessionHistory(turns, { compact: mode === 'compact', catchUp });
        if (history.text) {
          promptToSendToHost = `${history.text}\n\n[Active User Request]\n${promptWithAttachments}`;
          contextSent = { reason: catchUp ? 'catch-up' : 'handoff', mode, turnCount: history.turnCount, includesSummary: history.includesSummary };
        }
        current.contextHandoffPending = false;
        delete current.catchUpAfterTurnId;
        store.save(current, { touch: false });
      }
      // A fork's handover goes with the first prompt the new session sends
      if (current?.pendingContext) {
        promptToSendToHost = `${current.pendingContext.text}\n\n[Active User Request]\n${promptToSendToHost}`;
        contextSent = current.pendingContext.record;
        delete current.pendingContext;
      }
      // Keep what the agent was handed on the turn, so it can be looked at later
      const sentTurn = contextSent && current?.turns.find((t) => t.id === userTurn.id);
      if (contextSent && sentTurn) {
        sentTurn.contextSent = { ...contextSent, text: promptToSendToHost };
        store.save(current!, { touch: false });
        this.emit('sessionStream', { sessionId, type: 'turn', turn: sentTurn });
      }
      const { stopReason } = await host.sendPrompt(promptToSendToHost, savedAttachments);
      turnStopReason = stopReason;
      endedCleanly = stopReason === 'end_turn';
      // The turn can end normally with the limit notice as its reply (Codex does; so does Claude at times)
      const ended = store.get(sessionId);
      const notice = ended && this.activePrompts.get(sessionId) === seq ? limitNoticeInText(lastAgentText(ended)) : null;
      if (ended && notice) {
        endedCleanly = false;
        this.parkOnUsageLimit(ended, notice);
        store.save(ended, { now: true });
      }
      if (endedCleanly) {
        this.noteLoginWorks(host, turnStartedAt);
        const s = store.get(sessionId);
        if (s && (s.limitResumeStreak || s.limitResumeSentAt)) {
          delete s.limitResumeStreak;
          delete s.limitResumeSentAt;
          store.save(s, { touch: false });
        }
      }
    } catch (err: any) {
      // Host torn down by stop/switch/rollback/delete: that action already updated the session
      if (err instanceof HostClosedError && err.byShutdown) return;
      console.error(`[session-mgr] Error executing prompt for ${sessionId}:`, err);
      this.noteLoginFailure(sessionId, err);
      const s = store.get(sessionId);
      if (s && this.activePrompts.get(sessionId) === seq) {
        const lastTurn = s.turns[s.turns.length - 1];
        if (!lastTurn || lastTurn.role !== 'agent') {
          s.turns.push({
            id: `msg-${Date.now()}`,
            role: 'agent',
            thoughts: '',
            content: `⚠️ ${err.message || 'The agent encountered an error processing your request.'}`,
            toolCalls: [],
            timestamp: Date.now(),
          });
        } else if (!lastTurn.content) {
          lastTurn.content = `⚠️ ${err.message || 'The agent encountered an error processing your request.'}`;
        }
        const hit = parseUsageLimit(err?.message) ?? limitNoticeInText(lastAgentText(s));
        if (hit) this.parkOnUsageLimit(s, hit);
        store.save(s, { now: true });
      }
    } finally {
      // ABSOLUTE GUARANTEE: The session is NEVER left in 'working' status when sendPrompt ends,
      // unless a newer prompt now owns the session
      const owned = this.activePrompts.get(sessionId) === seq;
      if (owned) this.activePrompts.delete(sessionId);
      const s = owned ? store.get(sessionId) : null;
      if (s && (s.state === 'working' || s.state === 'crashed')) {
        s.state = 'needs_you';
        store.save(s, { now: true });
        this.emit('sessionStream', { sessionId: s.id, type: 'turnCompleted', session: turnCompletedPatch(s) });
        this.emit('sessionsUpdated', this.listSessions());
      }
      // A stopped or failed turn leaves the queue alone so the user decides what happens next
      if (owned && endedCleanly) this.sendNextQueued(sessionId);
      // "Compact when finished" goes after the queue has drained, never between queued messages
      if (owned) this.maybeAutoCompact(sessionId, turnStopReason);
    }
  }

  /**
   * Queue a message behind the running turn, or send it straight away when nothing is running.
   * A queue paused by a stopped or failed turn (or a server restart) does not hold a new message
   * back: it goes out now, and the paused queue follows once that turn ends cleanly.
   */
  async queuePrompt(sessionId: string, text: string, attachments?: FileAttachment[], opts: { startReason?: string } = {}): Promise<{ queued: boolean }> {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (!this.isTurnInFlight(sessionId)) {
      if (opts.startReason && !this.isAgentRunning(sessionId)) this.startReasons.set(sessionId, opts.startReason);
      this.runPrompt(sessionId, text, attachments);
      return { queued: false };
    }
    const item: QueuedPrompt = {
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      text,
      attachments: attachments?.length ? attachments : undefined,
      queuedAt: Date.now(),
    };
    session.queuedPrompts = [...(session.queuedPrompts || []), item];
    this.saveQueue(session);
    logQueueEvent(sessionId, 'queued', item);
    return { queued: true };
  }

  updateQueuedPrompt(sessionId: string, queueId: string, text: string): AcpSession {
    const session = this.requireQueued(sessionId, queueId);
    session.queuedPrompts = session.queuedPrompts!.map((q) => (q.id === queueId ? { ...q, text } : q));
    this.saveQueue(session);
    logQueueEvent(sessionId, 'edited', { id: queueId, text });
    return session;
  }

  removeQueuedPrompt(sessionId: string, queueId: string): AcpSession {
    const session = this.requireQueued(sessionId, queueId);
    const removed = session.queuedPrompts!.find((q) => q.id === queueId);
    session.queuedPrompts = session.queuedPrompts!.filter((q) => q.id !== queueId);
    this.saveQueue(session);
    if (removed) logQueueEvent(sessionId, 'removed', removed);
    return session;
  }

  /**
   * Send this queued message now. An agent that takes messages during a turn gets it added
   * to the running turn; otherwise the running turn, if any, is stopped first. A turn not yet
   * handed to the agent (it is still starting) is waited for, so it can be steered instead.
   */
  async sendQueuedNow(sessionId: string, queueId: string): Promise<void> {
    this.requireQueued(sessionId, queueId);
    if (this.turnStarting(sessionId)) {
      // A second click while waiting would steer the same message twice
      if (this.sendNowWaiting.has(queueId)) return;
      this.sendNowWaiting.add(queueId);
      try {
        await this.untilTurnStarted(sessionId);
      } finally {
        this.sendNowWaiting.delete(queueId);
      }
      // Sent meanwhile as the next message after a turn that ended, or removed
      if (!store.get(sessionId)?.queuedPrompts?.some((q) => q.id === queueId)) return;
    }
    const session = this.requireQueued(sessionId, queueId);
    const item = session.queuedPrompts!.find((q) => q.id === queueId)!;
    if (this.canSteer(sessionId)) {
      await this.steerQueued(sessionId, item);
      return;
    }
    // Taken out before anything is awaited, so a second "Send now" finds it gone instead of sending it twice
    session.queuedPrompts = session.queuedPrompts!.filter((q) => q.id !== queueId);
    this.saveQueue(session);
    logQueueEvent(sessionId, 'sent-now', item);
    if (this.isTurnInFlight(sessionId)) await this.cancelPrompt(sessionId, 'send now');
    this.runPrompt(sessionId, item.text, item.attachments, item);
  }

  /** A turn is running that the agent can take a message into (a compaction's run is not one). */
  private canSteer(sessionId: string): boolean {
    const host = this.activeHosts.get(sessionId);
    return Boolean(host?.supportsSteering && host.isTurnInFlight && this.activePrompts.has(sessionId) && !this.compactionRuns.has(sessionId));
  }

  /**
   * A prompt owns the session but the agent is not running it yet (e.g. the agent is still
   * starting), and the agent may turn out to take messages mid-turn. A compaction is never one.
   */
  private turnStarting(sessionId: string): boolean {
    if (!this.activePrompts.has(sessionId) || this.compactionRuns.has(sessionId)) return false;
    const host = this.activeHosts.get(sessionId);
    return !host || (host.supportsSteering && !host.isTurnInFlight);
  }

  /** Wait until the starting turn is running in the agent, has ended, or SEND_NOW_WAIT_MS has passed. */
  private async untilTurnStarted(sessionId: string): Promise<void> {
    const deadline = Date.now() + SEND_NOW_WAIT_MS;
    while (this.turnStarting(sessionId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  private async steerQueued(sessionId: string, item: QueuedPrompt): Promise<void> {
    const host = this.activeHosts.get(sessionId)!;
    const session = store.get(sessionId)!;
    const saved = saveAttachments(sessionId, item.attachments);
    const keywords = isSlashCommand(item.text) ? [] : takeKeywords(session);
    // Recorded before it is sent, so the agent's answer to it lands below it
    const turn: TurnMessage = {
      id: `usr-${Date.now()}`,
      role: 'user',
      content: item.text,
      attachments: saved.length > 0 ? saved : undefined,
      timestamp: Date.now(),
      agentId: session.agentId,
      agentName: session.agentName,
      model: session.model,
      ...(keywords.length > 0 ? { keywords } : {}),
    };
    session.turns.push(turn);
    session.lastPrompt = item.text;
    session.queuedPrompts = (session.queuedPrompts || []).filter((q) => q.id !== item.id);
    this.saveQueue(session);
    this.emit('sessionStream', { sessionId, type: 'turnAdded', turn });

    let outcome: Awaited<ReturnType<AcpClientHost['steer']>> | undefined;
    let failure: unknown;
    try {
      outcome = await host.steer(withKeywords(withAttachmentNotes(item.text, saved), keywords), saved);
    } catch (err) {
      failure = err;
    }
    if (outcome === 'injected' || outcome === 'startedNewTurn') {
      logQueueEvent(sessionId, 'steered', item, outcome);
      return;
    }
    logQueueEvent(sessionId, 'requeued', item, failure ? String((failure as Error).message || failure) : 'no turn was running');

    // Not delivered: take the message back out of the transcript and put it first in the queue
    const s = store.get(sessionId);
    if (s) {
      s.turns = s.turns.filter((t) => t.id !== turn.id);
      // Ultrathink was meant for this message, which has not gone out yet
      if (keywords.includes('ultrathink')) s.ultrathinkNext = true;
      s.queuedPrompts = [item, ...(s.queuedPrompts || []).filter((q) => q.id !== item.id)];
      this.saveQueue(s);
      this.emit('sessionStream', { sessionId, type: 'turnRemoved', session: { turns: s.turns } });
    }
    if (failure) throw failure;
    // The turn ended as it was sent: it goes out as the next prompt
    if (!this.isTurnInFlight(sessionId)) this.sendNextQueued(sessionId);
  }

  private sendNextQueued(sessionId: string): void {
    const session = store.get(sessionId);
    const next = session?.queuedPrompts?.[0];
    if (!session || !next || this.isTurnInFlight(sessionId)) return;
    session.queuedPrompts = session.queuedPrompts!.slice(1);
    this.saveQueue(session);
    logQueueEvent(sessionId, 'sent', next);
    this.runPrompt(sessionId, next.text, next.attachments, next);
  }

  /**
   * Send without waiting. A queued item that sendPrompt refused before recording it (a turn
   * still in flight) goes back to the front of the queue instead of being lost.
   */
  private runPrompt(sessionId: string, text: string, attachments?: FileAttachment[], fromQueue?: QueuedPrompt): void {
    this.sendPrompt(sessionId, text, attachments).catch((err) => {
      console.error(`[session-mgr] Error executing prompt for ${sessionId}:`, err);
      if (!fromQueue || !(err instanceof TurnInFlightError)) return;
      const s = store.get(sessionId);
      if (!s || s.queuedPrompts?.some((q) => q.id === fromQueue.id)) return;
      s.queuedPrompts = [fromQueue, ...(s.queuedPrompts || [])];
      this.saveQueue(s);
      logQueueEvent(sessionId, 'requeued', fromQueue, 'a turn was still running');
    });
  }

  private requireQueued(sessionId: string, queueId: string): AcpSession {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (!session.queuedPrompts?.some((q) => q.id === queueId)) throw new QueuedPromptNotFoundError();
    return session;
  }

  private saveQueue(session: AcpSession): void {
    session.updatedAt = Date.now();
    store.save(session);
    // Always an array so the client's shallow merge clears an emptied queue
    this.emit('sessionStream', { sessionId: session.id, type: 'queueUpdated', session: { queuedPrompts: session.queuedPrompts || [] } });
    this.emit('sessionsUpdated', this.listSessions());
  }

  // ------------------------------------------------------------ Resuming later

  /**
   * Claude stopped the turn on a usage limit: mark the session as limited, and under "Ask" or
   * "Auto" keep a resume for when the limit resets. The caller saves the session and tells the views.
   */
  private parkOnUsageLimit(s: AcpSession, hit: UsageLimitHit): void {
    const now = Date.now();
    const rejected = this.rejectedLimits.get(s.id);
    this.rejectedLimits.delete(s.id);
    if (s.limitHit?.message !== hit.message) {
      s.limitHit = { window: hit.window, message: hit.message, at: now, ...(hit.resetsAt ? { resetsAt: hit.resetsAt } : {}) };
    }
    // The same notice seen again (an error and its text, or a repeated message): already handled
    if (s.scheduledResume?.reason === 'limit' && s.scheduledResume.limitMessage === hit.message && now - s.scheduledResume.createdAt < 10 * 60_000) return;
    const claude = isClaudeSession(s);
    // A limit hit soon after a resume means the reset time was wrong; one after real work is a new window
    const quickRepeat = s.limitResumeSentAt !== undefined && now - s.limitResumeSentAt < QUICK_REPEAT_MS;
    s.limitResumeStreak = quickRepeat ? (s.limitResumeStreak ?? 0) + 1 : 0;
    delete s.limitResumeSentAt;
    if (!s.limitResumeStreak) delete s.limitResumeStreak;
    const resume = decideLimitResume({
      hit,
      mode: readLimitResumeMode(),
      now,
      rejected,
      // Claude's account-wide 5-hour window says nothing about another agent's limit
      fiveHourResetsAt: claude ? getClaudeRateLimits().fiveHour?.resetsAtMs : undefined,
      streak: s.limitResumeStreak ?? 0,
    });
    if (!resume) return;
    s.scheduledResume = resume;
    console.log(`[session-mgr] ${s.id} hit the usage limit; ${resume.armed ? `resumes at ${new Date(resume.at!).toISOString()}` : 'resume offered'}`);
    // A rate-limit event can name the window and reset the message left out
    if (s.limitHit && resume.limitWindow) s.limitHit.window = resume.limitWindow;
    if (s.limitHit && resume.resetsAt) s.limitHit.resetsAt = resume.resetsAt;
    // No reset time in the message or the events: Claude's /usage may know the 5-hour one
    if (resume.at || !claude || resume.limitWindow === 'weekly') return;
    refreshClaudeRateLimitsAsync()
      .then((limits) => {
        const resetsAt = limits.fiveHour?.resetsAtMs;
        const current = store.get(s.id);
        if (!resetsAt || resetsAt <= Date.now() || current?.scheduledResume?.createdAt !== resume.createdAt || current.scheduledResume.at) return;
        const mode = readLimitResumeMode();
        const tooMany = (current.limitResumeStreak ?? 0) >= MAX_LIMIT_STREAK;
        // The "did not say when" note no longer holds; the streak one still does
        current.scheduledResume = { ...current.scheduledResume, at: resetsAt + RESUME_BUFFER_MS, resetsAt, armed: mode === 'auto' && !tooMany };
        if (!tooMany) delete current.scheduledResume.note;
        if (current.limitHit) current.limitHit.resetsAt = resetsAt;
        store.save(current, { touch: false });
        this.emit('sessionsUpdated', this.listSessions());
      })
      .catch(() => {});
  }

  /**
   * A turn the agent started on its own (Claude after a background task finished) can hit
   * the limit too, and says so only in its text. Check once the text has gone quiet.
   */
  private checkLimitNoticeSoon(sessionId: string): void {
    clearTimeout(this.limitNoticeTimers.get(sessionId));
    const timer = setTimeout(() => {
      this.limitNoticeTimers.delete(sessionId);
      // A message CodePit sent since then is checked when its turn ends
      if (this.activePrompts.has(sessionId)) return;
      const s = store.get(sessionId);
      if (!s) return;
      const hit = limitNoticeInText(lastAgentText(s));
      if (!hit) {
        // The agent carried on by itself past the limit: no longer limited
        if (!s.limitHit) return;
        s.limitHit = null;
      } else {
        const before = [s.scheduledResume, s.limitHit];
        this.parkOnUsageLimit(s, hit);
        if (s.scheduledResume === before[0] && s.limitHit === before[1]) return;
      }
      store.save(s, { touch: false, now: true });
      this.emit('sessionsUpdated', this.listSessions());
    }, LIMIT_NOTICE_QUIET_MS);
    timer.unref();
    this.limitNoticeTimers.set(sessionId, timer);
  }

  /**
   * Resume the session at `at` by sending `prompt`. A turn running now is stopped first, so
   * this is also "pause until". A limit resume waiting for a yes keeps Claude's message.
   */
  async scheduleResume(sessionId: string, at: number, prompt: string): Promise<AcpSession> {
    const session = store.get(sessionId);
    if (!session) throw new ScheduleError(`Session ${sessionId} not found`, 404);
    if (!hasAgent(session.agentId)) throw new ScheduleError(`The agent ${session.agentName} is no longer installed`, 409);
    const paused = this.isTurnInFlight(sessionId);
    if (paused) await this.cancelPrompt(sessionId, 'pause until');
    const s = store.get(sessionId);
    if (!s) throw new ScheduleError(`Session ${sessionId} not found`, 404);
    const prev = s.scheduledResume;
    const now = Date.now();
    if (prev?.reason === 'limit') {
      s.scheduledResume = { ...prev, at, prompt, armed: true };
      delete s.scheduledResume.note;
    } else {
      s.scheduledResume = { reason: 'manual', at, prompt, armed: true, createdAt: now };
    }
    if (paused) {
      s.turns.push({ id: `sys-${now}-paused`, role: 'system', content: 'Paused: the turn was stopped and resumes at the time you picked.', timestamp: now });
      this.emit('sessionStream', { sessionId, type: 'turn', turn: s.turns[s.turns.length - 1] });
    }
    store.save(s, { touch: false });
    this.emit('sessionsUpdated', this.listSessions());
    return s;
  }

  /** Drop the session's scheduled resume; nothing is sent. */
  cancelScheduledResume(sessionId: string): AcpSession {
    const s = store.get(sessionId);
    if (!s) throw new ScheduleError(`Session ${sessionId} not found`, 404);
    if (!s.scheduledResume) return s;
    s.scheduledResume = null;
    store.save(s, { touch: false });
    this.emit('sessionsUpdated', this.listSessions());
    return s;
  }

  /** Send the session's scheduled resume now instead of at its time. */
  resumeNow(sessionId: string): AcpSession {
    const s = store.get(sessionId);
    if (!s) throw new ScheduleError(`Session ${sessionId} not found`, 404);
    if (!s.scheduledResume) throw new ScheduleError('Nothing is waiting to resume', 409);
    if (this.isTurnInFlight(sessionId)) throw new ScheduleError('A turn is running now', 409);
    this.sendScheduledResume(sessionId);
    return store.get(sessionId)!;
  }

  /**
   * Send every armed resume whose time has come. They all go at once: a limit resets for the
   * whole account, so every session waiting on it can carry on. Returns the sessions resumed.
   */
  runDueResumes(now = Date.now()): string[] {
    const due: string[] = [];
    let starts = 0;
    for (const s of store.getAll()) {
      const r = s.scheduledResume;
      if (!r?.armed || r.at === undefined || r.at > now) continue;
      // Held back: said once per reason in the log, so a resume that is late can be explained
      const heldBack = (reason: string) => {
        if (this.resumeHeldBack.get(s.id) === reason) return;
        this.resumeHeldBack.set(s.id, reason);
        console.log(`[session-mgr] Resume of ${s.id} due at ${new Date(r.at!).toISOString()} held back: ${reason}`);
      };
      if (s.user.cleanup) {
        heldBack('marked for cleanup');
        continue;
      }
      // A turn the user started in the meantime: try again once it ends
      if (this.isTurnInFlight(s.id) || this.restoring.has(s.id)) {
        heldBack(this.restoring.has(s.id) ? 'being restored' : this.activePrompts.has(s.id) ? 'a message is being sent' : 'the agent is in a turn');
        continue;
      }
      // Starting many agents at once stalls the machine (after a restart, say): a few per tick
      const needsStart = !this.activeHosts.has(s.id);
      if (needsStart && starts >= RESUME_STARTS_PER_TICK) {
        heldBack('waiting for other agents to start');
        continue;
      }
      this.resumeHeldBack.delete(s.id);
      console.log(`[session-mgr] Resuming ${s.id} (${r.reason}, due at ${new Date(r.at).toISOString()})`);
      if (this.sendScheduledResume(s.id)) {
        due.push(s.id);
        if (needsStart) starts++;
      }
    }
    return due;
  }

  /**
   * Stop every running agent nobody has used for the idle-stop setting's hours. Activity is the
   * agent's own output and terminal output, so an agent is never stopped mid-turn, with
   * background work or subagents running, waiting on the user's answer, or with a resume
   * scheduled. Returns the sessions stopped.
   */
  async stopIdleAgents(now = Date.now(), hours = readIdleStopHours()): Promise<string[]> {
    if (hours <= 0) return [];
    const stopped: string[] = [];
    for (const [id, host] of this.activeHosts) {
      if (stopped.length >= IDLE_STOPS_PER_TICK) break;
      if (now - host.lastActivityAt < hours * 3_600_000) continue;
      const s = store.get(id);
      if (!s) continue;
      if (
        this.isTurnInFlight(id) ||
        this.startingHosts.has(id) ||
        this.restoring.has(id) ||
        this.compactionRuns.has(id) ||
        s.pendingPermission ||
        s.pendingElicitation ||
        s.scheduledResume ||
        runningBackgroundWork(s) > 0
      ) {
        continue;
      }
      console.log(`[session-mgr] Stopping ${id}: agent unused since ${new Date(host.lastActivityAt).toISOString()}`);
      await this.stopSessionAgent(id, { idleHours: hours });
      stopped.push(id);
    }
    return stopped;
  }

  /** How many idle hours stop a running agent, for every session; 0 is off. */
  setIdleStopHours(hours: number): number {
    writeIdleStopHours(hours);
    return hours;
  }

  private sendScheduledResume(sessionId: string): boolean {
    const s = store.get(sessionId);
    const resume = s?.scheduledResume;
    if (!s || !resume) return false;
    if (!hasAgent(s.agentId)) {
      s.scheduledResume = { ...resume, armed: false, note: `Could not resume: the agent ${s.agentName} is no longer installed.` };
      store.save(s, { touch: false });
      this.emit('sessionsUpdated', this.listSessions());
      return false;
    }
    const now = Date.now();
    s.scheduledResume = null;
    if (resume.reason === 'limit') s.limitResumeSentAt = now;
    s.turns.push({
      id: `sys-${now}-resumed`,
      role: 'system',
      content: resume.reason === 'limit' ? 'The usage limit reset, so the session resumed.' : 'Resumed at the time you picked.',
      timestamp: now,
    });
    store.save(s, { touch: false });
    // sendPrompt records the message before it first waits, so the refetch below finds it
    if (!this.isAgentRunning(sessionId)) this.startReasons.set(sessionId, resume.reason === 'limit' ? 'Resumed after the usage limit reset' : 'Resumed at the time you picked');
    this.runPrompt(sessionId, resume.prompt);
    this.emit('sessionStream', { sessionId, type: 'resumed' });
    return true;
  }

  /**
   * What to do when Claude hits its 5-hour limit, for every session. Sessions waiting now
   * follow it: Off drops their resumes, Auto arms them; Ask leaves ones already agreed to.
   */
  setLimitResumeMode(mode: LimitResumeMode): LimitResumeMode {
    writeLimitResumeMode(mode);
    let changed = false;
    for (const s of store.getAll()) {
      const r = s.scheduledResume;
      if (r?.reason !== 'limit') continue;
      if (mode === 'off') {
        s.scheduledResume = null;
      } else if (mode === 'auto' && !r.armed && r.at && (s.limitResumeStreak ?? 0) < MAX_LIMIT_STREAK) {
        s.scheduledResume = { ...r, armed: true };
        delete s.scheduledResume.note;
      } else {
        continue;
      }
      store.save(s, { touch: false });
      changed = true;
    }
    if (changed) this.emit('sessionsUpdated', this.listSessions());
    return mode;
  }

  async resolvePermission(sessionId: string, optionId: string): Promise<boolean> {
    const host = this.activeHosts.get(sessionId);
    if (!host) return false;
    // Claude's "approve and clear context" plan options restart Claude under the same session
    // id with an empty context; continuing that id later would bring the old context back
    if (optionId.startsWith('exit-plan-clear-')) {
      const s = store.get(sessionId);
      if (s?.agentResume) {
        delete s.agentResume;
        store.save(s, { touch: false });
      }
    }
    return host.resolvePermission(optionId);
  }

  /**
   * Answer the form the agent is waiting on: accept with the user's answers (checked against
   * the form first), decline to skip it, or cancel.
   */
  resolveElicitation(sessionId: string, requestId: string, action: ElicitationAction, content?: unknown): void {
    if (!store.get(sessionId)) throw new ElicitationAnswerError(`Session ${sessionId} not found`, 404);
    const pending = this.activeHosts.get(sessionId)?.pendingElicitation;
    if (!pending || pending.requestId !== requestId) throw new ElicitationAnswerError('That question was already answered or withdrawn', 409);
    let answer: ElicitationOutcome = { action };
    if (action === 'accept') {
      const checked = validateElicitationContent(pending.fields, content);
      if (!checked.ok) throw new ElicitationAnswerError(checked.error, 400);
      answer = { action, content: checked.content };
    }
    this.activeHosts.get(sessionId)!.resolveElicitation(requestId, answer);
  }

  /**
   * Stop the running turn. `source` says what asked for it and goes to the log, since the
   * cancel also ends any background subagent the turn is holding (Claude stops them with it).
   */
  async cancelPrompt(sessionId: string, source = 'internal'): Promise<void> {
    const subagents = (store.get(sessionId)?.agentTasks || []).filter((t) => t.kind === 'subagent' && t.status === 'running').length;
    console.log(`[session-mgr] Cancelling the turn on ${sessionId} (${source})${subagents > 0 ? `; ${subagents} subagent(s) running` : ''}`);
    // Let go of the turn before waiting on the agent: one that still ends cleanly (the agent
    // missed the cancel) must not start the next queued message, and once the wait is over
    // the entry may belong to a newer message
    this.activePrompts.delete(sessionId);
    const host = this.activeHosts.get(sessionId);
    if (host) {
      await host.cancel();
    }
    // Settle it now: its prompt may resolve after the next message has already started
    const run = this.compactionRuns.get(sessionId);
    if (run) this.finishCompaction(sessionId, run, { stopReason: 'cancelled' });
    const session = store.get(sessionId);
    if (session) {
      session.state = 'needs_you';
      clearPendingRequests(session);
      store.save(session);
      this.emit('sessionStream', { sessionId: session.id, type: 'turnCompleted', session: turnCompletedPatch(session) });
      this.emit('sessionsUpdated', this.listSessions());
    }
  }

  /**
   * Stop one background shell, monitor or workflow the agent is running, leaving the turn
   * and the rest of its work alone. Only async tasks the agent said it can stop: neither
   * Claude's nor Codex's adapter offers a way to stop a single subagent.
   * Returns false when the agent no longer had it running.
   */
  async stopAgentTaskById(sessionId: string, taskId: string): Promise<boolean> {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    const task = session.agentTasks?.find((t) => t.id === taskId);
    if (!task) throw new Error('Task not found');
    if (task.status !== 'running') return false;
    if (!task.asyncTaskId || !task.canStop) throw new Error('The agent cannot stop this task on its own');
    const host = this.activeHosts.get(sessionId);
    if (!host) throw new Error('The agent is not running');
    console.log(`[session-mgr] Stopping task ${task.asyncTaskId} (${task.title}) on ${sessionId}`);
    const stopped = await host.stopAsyncTask(task.asyncTaskId);
    if (!stopped) return false;
    // The agent reports the stop as an async_task update too; record it now in case that came first or never comes
    this.endTaskHere(sessionId, taskId, 'Stopped from CodePit');
    return true;
  }

  /** Record a running task as stopped, with its launching call, without asking the agent. */
  private endTaskHere(sessionId: string, taskId: string, reason: string): boolean {
    const s = store.get(sessionId);
    const ended = s && stopAgentTask(s, taskId, reason);
    if (!s || !ended) return false;
    const owner = ended.toolCallId ? findToolCall(s, ended.toolCallId) : null;
    if (owner && owner.call.background && (!owner.call.backgroundState || owner.call.backgroundState === 'running')) {
      owner.call.backgroundState = 'stopped';
      owner.call.backgroundSummary = ended.summary;
      owner.call.backgroundEndedAt = ended.endedAt;
    }
    const orphans = endOrphanedSubagents(s);
    store.save(s, { touch: false });
    this.emit('sessionStream', { sessionId, type: 'backgroundUpdate', toolCall: owner?.call, turn: owner ? withoutToolCalls(owner.turn) : undefined, agentTasks: [ended, ...orphans] });
    this.recheckAutoCompact(sessionId);
    return true;
  }

  /**
   * Claude writes a background command's output to <tmp>/claude-<uid>/<project>/<session>/tasks/<id>.output
   * from the moment it starts until it is done. One shown as running with no such file is not
   * running: either it never was (the adapter read an id out of text a command printed) or its
   * end never reached CodePit. Either way it would show "Working in background" for good and
   * keep the agent from being stopped when idle.
   */
  endVanishedShellTasks(now = Date.now()): string[] {
    const ended: string[] = [];
    for (const [sessionId, host] of this.activeHosts) {
      const s = store.get(sessionId);
      if (s?.agentId !== 'claude' || host.isShutdown) continue;
      const stale = (s.agentTasks ?? []).filter(
        (t) => t.status === 'running' && t.kind === 'background' && t.agentType === 'shell' && t.asyncTaskId && now - t.startedAt > VANISHED_TASK_GRACE_MS
      );
      if (stale.length === 0) continue;
      const taskDirs = claudeTaskDirs(s.cwd);
      // Not where this Claude keeps its tasks: nothing to go by
      if (taskDirs.length === 0) continue;
      for (const task of stale) {
        if (taskDirs.some((d) => fs.existsSync(path.join(d, `${task.asyncTaskId}.output`)))) continue;
        console.log(`[session-mgr] Task ${task.asyncTaskId} (${task.title}) on ${sessionId} has no output file; marking it stopped`);
        if (this.endTaskHere(sessionId, task.id, 'Not running: Claude has no output for it')) ended.push(task.id);
      }
    }
    return ended;
  }

  /**
   * Ask the agent to stop one of its subagents, the fallback for what no adapter can do
   * directly: a message naming the subagent and the agent's own tool for it, added to the
   * running turn when there is one, or sent as a new prompt. The message is marked as a stop
   * request, so it reads differently from one the user typed, and the task as stop-requested.
   */
  async requestSubagentStop(sessionId: string, taskId: string): Promise<void> {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    const task = session.agentTasks?.find((t) => t.id === taskId);
    if (!task) throw new Error('Task not found');
    if (task.kind !== 'subagent' || task.status !== 'running') throw new Error('Only a running subagent can be asked to stop');
    const text = subagentStopRequest(session.agentId, task);
    if (!text) throw new Error(`${session.agentName} cannot be asked to stop this subagent`);
    const stopRequest = { taskId, title: task.title };
    const markRequested = () => {
      const s = store.get(sessionId);
      const t = s?.agentTasks?.find((x) => x.id === taskId);
      if (!s || !t) return;
      t.stopRequestedAt = Date.now();
      store.save(s, { touch: false });
      this.emit('sessionStream', { sessionId, type: 'agentTask', agentTasks: [t] });
    };
    console.log(`[session-mgr] Asking the agent on ${sessionId} to stop subagent ${task.audit?.subagentId ?? taskId} (${task.title})`);

    if (this.canSteer(sessionId)) {
      const host = this.activeHosts.get(sessionId)!;
      // Recorded before it is sent, so the agent's answer to it lands below it
      const turn: TurnMessage = {
        id: `usr-${Date.now()}`,
        role: 'user',
        content: text,
        timestamp: Date.now(),
        agentId: session.agentId,
        agentName: session.agentName,
        model: session.model,
        stopRequest,
      };
      session.turns.push(turn);
      store.save(session);
      this.emit('sessionStream', { sessionId, type: 'turnAdded', turn });
      let outcome: Awaited<ReturnType<AcpClientHost['steer']>> | undefined;
      try {
        outcome = await host.steer(text);
      } catch (err) {
        this.dropTurn(sessionId, turn.id);
        throw err;
      }
      if (outcome !== 'promptRequired') {
        markRequested();
        return;
      }
      // The turn ended as it was sent: send it as a prompt of its own below
      this.dropTurn(sessionId, turn.id);
    }
    if (this.isTurnInFlight(sessionId)) throw new Error(`${session.agentName} cannot take a message during this turn; stop the turn instead`);
    // Not awaited: the prompt runs as a turn of its own, and its user turn is recorded before the first await
    this.sendPrompt(sessionId, text, undefined, { stopRequest }).catch((err) => {
      console.error(`[session-mgr] Error sending the stop request on ${sessionId}:`, err);
    });
    markRequested();
  }

  private dropTurn(sessionId: string, turnId: string): void {
    const s = store.get(sessionId);
    if (!s) return;
    s.turns = s.turns.filter((t) => t.id !== turnId);
    store.save(s);
    this.emit('sessionStream', { sessionId, type: 'turnRemoved', session: { turns: s.turns } });
  }

  /**
   * Stop / Park the underlying agent subprocess and release its terminal without deleting session history.
   * Kills the ACP client host child process (SIGTERM -> SIGKILL) and releases the PTY terminal.
   * Marks context handoff as pending so the next prompt will automatically re-spawn the agent seamlessly.
   */
  async stopSessionAgent(sessionId: string, opts: { idleHours?: number; reason?: string } = {}): Promise<AcpSession> {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    const idle = opts.idleHours !== undefined;

    const host = this.activeHosts.get(sessionId);
    if (host?.isTurnInFlight) {
      await host.cancel().catch(() => {});
    }
    // Read while Claude still lists it: once stopped, this is how the session is found by name
    const name = claudeSessionName(session.agentSessionId);
    if (name) session.lastAgentSessionName = name;
    this.dropHost(sessionId, idle ? `Unused for ${idleLabel(opts.idleHours!)}` : opts.reason ?? 'Stopped by you', { idleHours: opts.idleHours });
    ptyManager.release(`session-term-${sessionId}`);

    // Only a Stop the user made parks the session; an idle one keeps its place in the list
    if (!idle) {
      session.state = 'parked';
      session.agentStopped = true;
    }
    delete session.restore;
    // Stopped on purpose: a resume must not start it again
    session.scheduledResume = null;
    session.limitHit = null;
    clearPendingRequests(session);
    session.activeTerminalId = undefined;
    session.isAgentRunning = false;
    // Stopped for being idle is bookkeeping: it must not lift the session in the recency ranking
    if (!idle) session.updatedAt = Date.now();

    const why = idle ? `Agent process stopped after ${idleLabel(opts.idleHours!)} without use, to free memory.` : 'Agent process stopped.';
    session.turns.push({
      id: `sys-${Date.now()}`,
      role: 'system',
      content: resumableSessionId(session)
        ? `🛑 ${why} Your next message starts it again and continues the same agent session.`
        : `🛑 ${why} Your next message starts a new agent session with a summary of this conversation.`,
      timestamp: Date.now(),
    });

    store.save(session, { touch: !idle });
    this.emit('sessionsUpdated', this.listSessions());
    this.emit('sessionStream', { sessionId, type: 'sessionStopped', session });

    return session;
  }

  /**
   * Start a session another session asked for: its agent starts with the held prompt,
   * or with `prompt` when the user changed it first.
   */
  startPendingSession(sessionId: string, prompt?: string): AcpSession {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (!session.pendingStart) throw new Error('This session is not waiting to be started');
    const text = prompt?.trim() || session.pendingStart.prompt;
    this.sendPrompt(sessionId, text).catch((err) => {
      console.error(`[session-mgr] Error starting ${sessionId}:`, err);
    });
    return session;
  }

  /** Change a session's relations (links, tags) and tell the clients. */
  updateRelations(sessionId: string, change: (s: AcpSession) => void): AcpSession | null {
    const session = store.get(sessionId);
    if (!session) return null;
    change(session);
    store.save(session, { touch: false });
    this.emit('sessionsUpdated', this.listSessions());
    return session;
  }

  /**
   * Start / Resume the underlying agent subprocess for a session.
   */
  async startSessionAgent(sessionId: string, opts: { note?: string; reason?: string } = {}): Promise<AcpSession> {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    // Already running (or starting): ensureHost hands back that process, so nothing restarts and
    // nothing new (plugins, skills, settings) is loaded. Say so rather than claim a start.
    const alreadyRunning = this.activeHosts.has(sessionId) || this.startingHosts.has(sessionId);
    await this.ensureHost(session, { reason: opts.reason ?? 'Started by you' });
    session.isAgentRunning = true;
    session.agentStopped = false;
    if (session.state === 'parked') {
      session.state = 'needs_you';
    }
    session.updatedAt = Date.now();

    session.turns.push({
      id: `sys-${Date.now()}`,
      role: 'system',
      content: alreadyRunning
        ? `▶️ The agent was already running${session.agentLive?.since ? ` (started ${new Date(session.agentLive.since).toLocaleTimeString()})` : ''}, so nothing was restarted. To pick up plugins or skills installed since then, use /reload-plugins.`
        : opts.note ?? '▶️ Agent process started. Ready for prompts.',
      timestamp: Date.now(),
    });

    store.save(session);
    this.emit('sessionsUpdated', this.listSessions());
    this.emit('sessionStream', { sessionId, type: 'sessionStarted', session });

    return session;
  }

  /**
   * Start the agent that was running when CodePit last closed. It continues the same agent
   * session where the agent can (ensureHost). Work the close cut short (a turn, subagents,
   * background tasks) gets a message asking the agent to continue, and queued messages follow
   * it; otherwise nothing is sent and queued messages stay paused. A failed start keeps the
   * offer with its error, so it can be retried or dismissed.
   */
  async restoreSession(sessionId: string): Promise<AcpSession> {
    // A double click, or a row's Restore during Restore all: join the restore already running
    const pending = this.restoring.get(sessionId);
    if (pending) return pending;
    const s = store.get(sessionId);
    if (!s) throw new RestoreError('Session not found', 404);
    // Being started already (Start, or a message): wait for it, and the offer is gone with the start
    const starting = this.startingHosts.get(sessionId);
    if (starting) {
      await starting.promise;
      return store.get(sessionId) ?? s;
    }
    // Already running (a double click, or it was started meanwhile): nothing left to offer
    if (this.activeHosts.has(sessionId)) {
      if (s.restore) {
        delete s.restore;
        store.save(s, { touch: false });
        this.emit('sessionsUpdated', this.listSessions());
      }
      return s;
    }
    const offer = s.restore;
    if (!offer) throw new RestoreError('Nothing to restore: its agent was not running when CodePit closed', 409);
    if (s.user.cleanup) {
      delete s.restore;
      store.save(s, { touch: false });
      this.emit('sessionsUpdated', this.listSessions());
      throw new RestoreError('Marked for cleanup', 409);
    }
    // getAgent falls back to Claude for an unknown id: never start another agent in its place
    if (!hasAgent(s.agentId)) {
      const error = `${s.agentName} is no longer available`;
      s.restore = { ...offer, error };
      store.save(s, { touch: false });
      this.emit('sessionsUpdated', this.listSessions());
      throw new RestoreError(error, 409);
    }

    const run = this.runRestore(sessionId, offer, s.queuedPrompts?.length ?? 0);
    this.restoring.set(sessionId, run);
    this.emit('sessionsUpdated', this.listSessions());
    try {
      return await run;
    } finally {
      if (this.restoring.get(sessionId) === run) this.restoring.delete(sessionId);
      this.emit('sessionsUpdated', this.listSessions());
    }
  }

  private async runRestore(sessionId: string, offer: RestoreOffer, queued: number): Promise<AcpSession> {
    // Work the close cut short is picked up again: the agent is asked to carry on
    const background = offer.backgroundInterrupted ?? 0;
    const carryOn = offer.turnInterrupted || background > 0;
    const note = [
      '▶️ Agent restored after CodePit restarted.',
      carryOn ? 'Asked it to continue from where it was interrupted.' : '',
      queued > 0
        ? carryOn
          ? `${queued} queued ${queued === 1 ? 'message goes' : 'messages go'} after that.`
          : `${queued} queued ${queued === 1 ? 'message stays' : 'messages stay'} paused until you send one.`
        : '',
    ].filter(Boolean).join(' ');
    try {
      const started = await this.startSessionAgent(sessionId, { note, reason: 'Restored after CodePit restarted' });
      if (carryOn && !this.isTurnInFlight(sessionId)) this.runPrompt(sessionId, restorePrompt(offer));
      return started;
    } catch (err: any) {
      const current = store.get(sessionId);
      // The offer is still there unless the user took the session back meanwhile (Stop, a switch,
      // cleanup, Dismiss): that start was shut down on purpose, so neither the host nor the offer is ours
      if (current?.restore) {
        this.dropHost(sessionId, 'Restore failed');
        current.restore = { ...offer, error: err?.message || String(err) };
        store.save(current, { touch: false });
      }
      throw err;
    }
  }

  /**
   * Restore every session offered back, highest ranked first. A few at a time: agent
   * processes are heavy, and starting a dozen at once stalls the machine.
   */
  async restoreAllSessions(limit = 3): Promise<{ restored: string[]; failed: Array<{ id: string; title: string; error: string }> }> {
    const queue = sortSessions(store.getAll()).filter(
      (s) => s.restore && !s.user.cleanup && !this.activeHosts.has(s.id) && !this.startingHosts.has(s.id) && !this.restoring.has(s.id)
    );
    const restored: string[] = [];
    const failed: Array<{ id: string; title: string; error: string }> = [];
    const worker = async () => {
      for (let s = queue.shift(); s; s = queue.shift()) {
        try {
          await this.restoreSession(s.id);
          restored.push(s.id);
        } catch (err: any) {
          failed.push({ id: s.id, title: s.title, error: err?.message || String(err) });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, queue.length)) }, worker));
    return { restored, failed };
  }

  /** Stop offering this session's agent back. */
  dismissRestore(sessionId: string): AcpSession | null {
    const s = store.get(sessionId);
    if (!s) return null;
    if (s.restore) {
      delete s.restore;
      store.save(s, { touch: false });
      this.emit('sessionsUpdated', this.listSessions());
    }
    return s;
  }

  /** Stop offering every agent back; returns how many offers were dropped. */
  dismissAllRestores(): number {
    let dismissed = 0;
    for (const s of store.getAll()) {
      if (!s.restore) continue;
      delete s.restore;
      store.save(s, { touch: false });
      dismissed++;
    }
    if (dismissed > 0) this.emit('sessionsUpdated', this.listSessions());
    return dismissed;
  }

  /**
   * Switch the active agent engine and/or model for an existing session IN-PLACE.
   * Shuts down the previous agent host so the next prompt launches the new agent seamlessly.
   * Automatically prepares conversation context handover (compacted or full) for the new engine.
   */
  async setSessionAgent(
    sessionId: string,
    newAgentId: string,
    newModel?: string,
    newEffort?: ThinkingEffort,
    contextMode: ContextTransferMode = 'compact'
  ): Promise<AcpSession> {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    if (!hasAgent(newAgentId)) throw new Error(`Unknown agent: ${newAgentId}`);
    // A resume was meant for the agent it waited on, not the one switched to
    if (newAgentId !== session.agentId) {
      session.scheduledResume = null;
      session.limitHit = null;
    }
    const prevAgentName = session.agentName;
    const targetAgent = getAgent(newAgentId);
    let targetModel = newModel || targetAgent.defaultModel;
    if (targetAgent.id === 'claude') {
      targetModel = normalizeClaudeModel(targetModel, targetModel);
    }

    // Same agent, and it can switch models while running: keep the process and its conversation.
    // A clean slate is the exception: it asks for a new agent session
    const liveHost = targetAgent.id === session.agentId && contextMode !== 'none' ? this.activeHosts.get(sessionId) : undefined;
    if (liveHost?.canSwitchModel) {
      try {
        return await this.switchModelLive(session, liveHost, targetModel, newEffort);
      } catch (err: any) {
        const agentLabel = targetAgent.name.replace(/ \(ACP\)$/, '');
        // An agent that takes models at launch (Codex) gets one it refused live on a restart,
        // which would cut off a running turn
        const restartable = err instanceof ModelRefusedError && Boolean(targetAgent.modelConfigEnv);
        if (restartable && (this.isTurnInFlight(sessionId) || this.compactionRuns.has(sessionId))) {
          throw new TurnInFlightError(`${agentLabel} takes model ${targetModel} only on a restart: switch once the current turn has finished`);
        }
        if (!(err instanceof HostClosedError) && !restartable) {
          throw new Error(`${agentLabel} did not accept model ${targetModel}: ${err.message}`);
        }
        // The agent exited meanwhile, or takes the model at launch: fall through to a restart with a handover
      }
    }

    // Shutdown previous host process so new host can be spun up on next turn
    this.dropHost(sessionId, 'Model or agent switched');
    // The conversation moved on to another agent or model: the old agent is not offered back
    delete session.restore;
    if (targetAgent.id !== session.agentId || targetModel !== session.model) {
      // Choices and window belong to the old model; the new one reports its own when it starts
      session.agentOptions = cachedAgentOptions(targetAgent.id, targetModel);
      session.contextWindow = undefined;
    }

    // Another agent's turn: this agent's session is set aside to continue on a switch back
    const switching = targetAgent.id !== session.agentId;
    if (switching && contextMode !== 'none') parkAgentResume(session, targetAgent.name);
    // The catch-up mark belongs to the agent session being left
    if (switching || contextMode === 'none') delete session.catchUpAfterTurnId;
    // Every set-aside session holds the context a clean slate drops
    if (contextMode === 'none') dropParkedResumes(session, () => true, 'Dropped by a clean slate');

    session.agentId = targetAgent.id;
    session.agentName = targetAgent.name;
    session.model = targetModel;
    if (newEffort !== undefined) {
      session.effort = newEffort;
    }

    session.contextMode = contextMode;
    // Another agent cannot continue this one's session, and a clean slate means a new one
    if (session.agentResume && (session.agentResume.agentId !== targetAgent.id || contextMode === 'none')) {
      dropAgentResume(session, contextMode === 'none' ? 'Dropped by a clean slate' : `Not continued after you switched to ${targetAgent.name.replace(/ \(ACP\)$/, '')}`);
    }
    if (contextMode === 'none') {
      session.contextStartIndex = session.turns.length;
      session.skipClaudeAdoption = true;
    }
    // A kept agent session that was never sent the conversation still owes it; a new one is told on start
    if (switching || contextMode === 'none' || !resumableSessionId(session)) session.contextHandoffPending = false;
    // Back to an agent set aside here: continue its session, caught up on the turns it missed
    const restored = switching && contextMode !== 'none' ? takeParkedResume(session) : undefined;
    const handover = restored
      ? `continues ${shortId(restored.sessionId)}`
      : contextMode === 'none' || !hasHandoffContext(session) ? '' : resumableSessionId(session) && !session.contextHandoffPending ? 'kept' : contextMode;

    // Reset crashed, blocked, or working state since old host is shutdown
    if (session.state === 'crashed' || session.state === 'blocked' || session.state === 'working') {
      session.state = 'needs_you';
    }
    clearPendingRequests(session);

    // A level the new model is known not to offer falls back to Auto (the agent's report settles unknown models)
    const effortNote = session.agentOptions ? reconcileEffort(session, session.agentOptions) : null;
    const effortLabel = session.effort && session.effort !== AUTO_EFFORT ? ` [Effort: ${session.effort}]` : '';
    const contextLabel = handover ? ` [Context: ${handover}]` : '';
    // Record an informative system event in the conversation
    session.turns.push({
      id: `sys-${Date.now()}`,
      role: 'system',
      content: `Switched model to ${targetModel || targetAgent.name}${effortLabel}${contextLabel}`,
      timestamp: Date.now(),
    });
    if (effortNote) {
      // Keep the note after the switch line it explains
      session.turns.splice(session.turns.indexOf(effortNote), 1);
      session.turns.push(effortNote);
    }

    session.updatedAt = Date.now();
    store.save(session);
    this.emit('sessionsUpdated', this.listSessions());
    this.emit('sessionStream', { sessionId, type: 'sessionSwitched', session });

    return session;
  }

  /**
   * Model switch within the running agent (ACP set_config_option): the process and its
   * conversation stay, so no handover is needed.
   */
  private async switchModelLive(
    session: AcpSession,
    host: AcpClientHost,
    targetModel: string | undefined,
    newEffort: ThinkingEffort | undefined
  ): Promise<AcpSession> {
    const sessionId = session.id;
    // The new model's choices arrive during applyModel and may add an effort note; it goes after this line
    const switchLineAt = session.turns.length;
    if (targetModel && targetModel !== session.model) {
      await host.applyModel(targetModel).catch((err) => {
        throw err instanceof HostClosedError ? err : new ModelRefusedError(err?.message || String(err));
      });
      session.model = targetModel;
      // The agent reports the new window with its next usage
      session.contextWindow = undefined;
    }
    session.turns.splice(switchLineAt, 0, {
      id: `sys-${Date.now()}`,
      role: 'system',
      content: `Switched model to ${targetModel || session.agentName} (same conversation)`,
      timestamp: Date.now(),
    });
    // applyModel already reported the new model's choices, which reset an unsupported level to Auto
    if (newEffort !== undefined && newEffort !== session.effort) {
      const options = host.options;
      const supported = newEffort === AUTO_EFFORT || Boolean(options?.efforts.some((e) => e.value === newEffort));
      if (supported) {
        if (options?.effortConfigId) await host.applyEffort(newEffort);
        session.effort = newEffort;
      }
    }
    session.updatedAt = Date.now();
    store.save(session);
    this.emit('sessionsUpdated', this.listSessions());
    this.emit('sessionStream', { sessionId, type: 'sessionSwitched', session });
    return session;
  }

  /**
   * Set thinking / reasoning effort for a session. A running agent takes it at once and
   * keeps its conversation; otherwise it is stored and applied when the agent starts.
   */
  async setSessionEffort(sessionId: string, effort: ThinkingEffort): Promise<AcpSession> {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    const host = this.activeHosts.get(sessionId);
    if (host?.options?.effortConfigId) {
      // Throws when the agent rejects it, leaving the stored effort as it was
      await host.applyEffort(effort);
    } else {
      // Still starting: it may already be past applying the old effort, so apply once it is up
      this.startingHosts.get(sessionId)?.promise
        .then((h) => (h.options?.effortConfigId && store.get(sessionId)?.effort === effort ? h.applyEffort(effort) : undefined))
        .catch((err) => console.warn(`[session-mgr] Effort not applied to ${sessionId}: ${err.message}`));
    }
    session.effort = effort;

    session.updatedAt = Date.now();
    store.save(session);
    this.emit('sessionsUpdated', this.listSessions());
    this.emit('sessionStream', { sessionId, type: 'sessionEffortUpdated', effort, session });

    return session;
  }

  /** Record how the agent started: a continued or a new agent session, and what the next prompt must carry. */
  private recordAgentStart(s: AcpSession, host: AcpClientHost, beforeTurnId?: string): void {
    const id = host.sessionId ?? undefined;
    const tried = host.resumeSessionId;
    const now = Date.now();
    s.agentSessionId = id;
    if (id && host.canResume) s.agentResume = { agentId: s.agentId, sessionId: id, cwd: s.cwd, savedAt: now };
    else delete s.agentResume;

    const records = (s.agentSessions ??= []);
    // Any still marked open were cut off without a stop (CodePit itself was restarted)
    for (const r of records) if (r.id !== id && !r.endedAt && !r.endReason) r.endReason = 'Ended when CodePit restarted';
    const model = host.options?.currentModel ?? s.model;
    const version = host.agentVersion;
    const known = id ? records.find((r) => r.id === id) : undefined;
    if (known && host.resumed) {
      Object.assign(known, { lastStartedAt: now, resumes: known.resumes + 1, model, ...(version ? { version } : {}) });
      delete known.endedAt;
      delete known.endReason;
    } else if (id) {
      records.push({
        id,
        agentId: s.agentId,
        agentName: s.agentName,
        model,
        ...(version ? { version } : {}),
        startedAt: now,
        lastStartedAt: now,
        resumes: host.resumed ? 1 : 0,
        ...(tried && !host.resumed ? { replacedBecause: host.resumeError ?? `${s.agentName} cannot continue sessions` } : {}),
        ...(s.agentId === 'claude' ? { transcriptPath: claudeSessionTranscript(s.cwd, id) } : {}),
      });
    }

    // A new agent session gets the conversation with the next prompt; a continued one has it
    // (a continued one that was started but never sent a prompt still owes it). One continued
    // after another agent's turns gets those; one that failed to continue was never caught up
    const catchingUp = host.resumed && s.catchUpAfterTurnId !== undefined;
    if (!host.resumed) delete s.catchUpAfterTurnId;
    s.contextHandoffPending = host.resumed && !catchingUp ? Boolean(s.contextHandoffPending) : hasHandoffContext(s, beforeTurnId);
    if (catchingUp && !s.contextHandoffPending) delete s.catchUpAfterTurnId;
    if (tried && !host.resumed) {
      const setAside = records.find((r) => r.id === tried && r.endReason?.startsWith('Set aside when you switched'));
      if (setAside) setAside.endReason = 'Could not be continued when you switched back';
    }
    let note: string | undefined;
    if (host.resumed) {
      note = catchingUp && s.contextHandoffPending
        ? `↪️ Continued agent session ${shortId(id)}: the agent gets the turns since it last took part.`
        : `↪️ Continued agent session ${shortId(id)}: the agent still has the whole conversation.`;
    }
    else if (tried) {
      note = `⚠️ Could not continue agent session ${shortId(tried)} (${host.resumeError ?? 'not supported'}). Started a new one${
        s.contextHandoffPending ? ', which gets a summary of this conversation' : ''
      }.`;
    }
    if (!note) return;
    const turn: TurnMessage = { id: `sys-${now}-agent`, role: 'system', content: note, timestamp: now };
    const at = beforeTurnId ? s.turns.findIndex((t) => t.id === beforeTurnId) : -1;
    if (at === -1) s.turns.push(turn);
    else s.turns.splice(at, 0, turn);
  }

  /** Mark an agent session as ended (its process stopped or exited). */
  private endAgentSession(sessionId: string, agentSessionId: string, reason: string): void {
    const rec = store.get(sessionId)?.agentSessions?.find((r) => r.id === agentSessionId);
    if (!rec || rec.endedAt) return;
    rec.endedAt = Date.now();
    rec.endReason = reason;
  }

  /**
   * Set the current agent session aside: the next message starts a new one, handed a summary
   * of the conversation (or recent turns, or nothing for a clean slate). The agent's own
   * transcript files are left where they are.
   */
  async forgetAgentSession(sessionId: string, contextMode: ContextTransferMode = 'compact'): Promise<AcpSession> {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (this.isTurnInFlight(sessionId) || this.startingHosts.has(sessionId)) {
      throw new TurnInFlightError('Wait for the current turn to finish before starting a fresh agent session');
    }
    this.dropHost(sessionId, 'Set aside for a fresh agent session');
    ptyManager.release(`session-term-${sessionId}`);
    delete session.restore;
    // A form or approval from work outside a turn died with the agent
    if (clearPendingRequests(session) && session.state === 'blocked') session.state = 'needs_you';
    dropAgentResume(session, 'Set aside for a fresh agent session');
    delete session.catchUpAfterTurnId;
    session.skipClaudeAdoption = true;
    session.contextMode = contextMode;
    session.contextHandoffPending = false;
    if (contextMode === 'none') {
      session.contextStartIndex = session.turns.length;
      // Other agents' set-aside sessions hold the context a clean slate drops
      dropParkedResumes(session, () => true, 'Dropped by a clean slate');
    }
    session.isAgentRunning = false;
    session.activeTerminalId = undefined;
    session.turns.push({
      id: `sys-${Date.now()}`,
      role: 'system',
      content:
        contextMode === 'none'
          ? '🆕 Agent session set aside. Your next message starts a new agent session with a clean slate.'
          : `🆕 Agent session set aside. Your next message starts a new agent session with ${contextMode === 'full' ? 'the recent turns' : 'a summary'} of this conversation.`,
      timestamp: Date.now(),
    });
    session.updatedAt = Date.now();
    store.save(session);
    this.emit('sessionsUpdated', this.listSessions());
    this.emit('sessionStream', { sessionId, type: 'sessionStopped', session });
    return session;
  }

  /**
   * Claude's ultrathink (deeper reasoning on the next message) and ultracode (multi-agent
   * workflow orchestration on every message, at xhigh effort). Both are keywords Claude Code
   * reads in the prompt; CodePit adds them to what it sends, not to the transcript.
   */
  async setSessionUltra(sessionId: string, opts: { ultracode?: boolean; ultrathinkNext?: boolean }): Promise<AcpSession> {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (session.agentId !== 'claude') throw new InvalidOptionError('Ultrathink and ultracode are Claude Code features');
    if (opts.ultrathinkNext !== undefined) session.ultrathinkNext = opts.ultrathinkNext;
    if (opts.ultracode === true && !session.ultracode) {
      // Claude Code offers ultracode on the models with an xhigh effort level
      const levels = effortChoicesFor(session.agentId, session.model, session.agentOptions);
      if (!levels.some((e) => e.value === 'xhigh')) throw new InvalidOptionError(`${session.model || 'This model'} does not support ultracode`);
      await this.setSessionEffort(sessionId, 'xhigh');
    }
    if (opts.ultracode !== undefined) session.ultracode = opts.ultracode;
    return this.saveSettingChange(session, 'sessionUltraUpdated', {
      ultracode: session.ultracode,
      ultrathinkNext: session.ultrathinkNext,
      effort: session.effort,
    });
  }

  /**
   * Set the agent's approval mode (one of agentOptions.modes). It replaces this app's
   * auto-approve, which would otherwise answer every prompt whatever the mode says.
   */
  async setSessionMode(sessionId: string, mode: string): Promise<AcpSession> {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    const known = session.agentOptions?.modes;
    if (known?.length && !known.some((m) => m.value === mode)) throw new InvalidOptionError(`${session.agentName} has no "${mode}" mode`);
    const host = this.activeHosts.get(sessionId);
    if (host?.options?.modeConfigId) await host.applyMode(mode);
    else if (host) host.mode = mode;
    else this.startingHosts.get(sessionId)?.promise.then((h) => (store.get(sessionId)?.mode === mode ? h.applyMode(mode) : undefined)).catch((err) => console.warn(`[session-mgr] Mode not applied to ${sessionId}: ${err.message}`));
    session.mode = mode;
    session.user = { ...session.user, autoApprove: false };
    return this.saveSettingChange(session, 'sessionModeUpdated', { mode, user: session.user });
  }

  /** Turn fast mode on or off; applied now when the agent runs, else when it starts. */
  async setSessionFastMode(sessionId: string, enabled: boolean): Promise<AcpSession> {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    const host = this.activeHosts.get(sessionId);
    if (host?.options?.fast) await host.applyFastMode(enabled);
    else if (host) host.fastMode = enabled;
    session.fastMode = enabled;
    return this.saveSettingChange(session, 'sessionFastModeUpdated', { fastMode: enabled });
  }

  /**
   * Turn Claude in Chrome on or off. Claude Code reads it only at launch, so a running agent is
   * restarted and continues the same Claude session: the conversation carries over, while work
   * it runs in the background would not, so that has to finish (or be stopped) first.
   */
  async setSessionChrome(sessionId: string, enabled: boolean): Promise<AcpSession> {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (session.agentId !== 'claude') throw new InvalidOptionError('Claude in Chrome is a Claude Code feature');
    if (Boolean(session.chrome) === enabled) return session;
    if (this.isTurnInFlight(sessionId) || this.startingHosts.has(sessionId) || this.compactionRuns.has(sessionId)) {
      throw new TurnInFlightError('Wait for the current turn to finish before switching Claude in Chrome');
    }
    const running = this.activeHosts.has(sessionId);
    if (running && runningBackgroundWork(session) > 0) {
      throw new TurnInFlightError('Switching Claude in Chrome restarts Claude, which would stop its background work: let it finish or stop it first');
    }
    session.chrome = enabled;
    // Not running, or nothing to continue (a restart would lose the context): applied at the next start
    if (!running || !resumableSessionId(session)) return this.saveSettingChange(session, 'sessionChromeUpdated', { chrome: enabled });

    store.save(session);
    const label = enabled ? 'Restarted with Claude in Chrome' : 'Restarted without Claude in Chrome';
    const failure = await this.restartInPlace(session, label);
    const s = store.get(sessionId) ?? session;
    s.turns.push({
      id: `sys-${Date.now()}`,
      role: 'system',
      content: failure
        ? `⚠️ Claude in Chrome ${enabled ? 'on' : 'off'}, but Claude did not start again: ${failure}. Your next message tries again.`
        : enabled
          ? '🌐 Claude in Chrome on: restarted Claude, continuing the same session.'
          : '🌐 Claude in Chrome off: restarted Claude, continuing the same session.',
      timestamp: Date.now(),
    });
    return this.saveSettingChange(s, 'sessionChromeUpdated', { chrome: enabled, turns: s.turns, state: s.state, isAgentRunning: s.isAgentRunning });
  }

  /**
   * Pick up plugins and skills installed since the agent started. Claude Code loads them once at
   * launch and the ACP adapter offers no live reload, so a running agent is restarted and continues
   * the same session, the way switching Claude in Chrome does. An agent that is not running
   * loads them on its next start anyway, so there is nothing to restart.
   */
  async reloadSessionPlugins(sessionId: string): Promise<AcpSession> {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (this.isTurnInFlight(sessionId) || this.startingHosts.has(sessionId) || this.compactionRuns.has(sessionId)) {
      throw new TurnInFlightError('Wait for the current turn to finish before reloading plugins');
    }
    const running = this.activeHosts.has(sessionId);
    if (running && runningBackgroundWork(session) > 0) {
      throw new TurnInFlightError('Reloading plugins restarts the agent, which would stop its background work: let it finish or stop it first');
    }
    const agentLabel = session.agentName || session.agentId;
    let content: string;
    if (!running) {
      content = `🔌 ${agentLabel} is not running: it loads the installed plugins and skills when your next message starts it.`;
    } else if (!resumableSessionId(session)) {
      throw new InvalidOptionError(`${agentLabel} has no session to continue yet, so a restart would lose the conversation: send a message first, or stop the agent and start it again`);
    } else {
      const failure = await this.restartInPlace(session, 'Restarted to reload plugins');
      content = failure
        ? `⚠️ ${agentLabel} did not start again after the plugin reload: ${failure}. Your next message tries again.`
        : `🔌 Reloaded plugins and skills: restarted ${agentLabel}, continuing the same session.`;
    }
    const s = store.get(sessionId) ?? session;
    s.turns.push({ id: `sys-${Date.now()}`, role: 'system', content, timestamp: Date.now() });
    return this.saveSettingChange(s, 'sessionPluginsReloaded', { turns: s.turns, state: s.state, isAgentRunning: s.isAgentRunning });
  }

  /**
   * A Claude agent failed because its login ran out. Claude Code fetches the claude.ai connectors
   * (Slack, GitHub, Atlassian...) once at launch and never again, so an agent that started on a
   * dead login runs without them even after you sign in again. Every running Claude agent that
   * has not finished a turn since it started may have started on that login: its next message
   * restarts it first. So does any agent that starts before a Claude turn works again.
   */
  private noteLoginFailure(sessionId: string, err: unknown): void {
    const message = (err as any)?.message ?? String(err);
    if (store.get(sessionId)?.agentId !== 'claude' || !CLAUDE_LOGIN_ERROR.test(message)) return;
    this.claudeLoginFailing = true;
    for (const host of this.activeHosts.values()) {
      const login = this.hostLogins.get(host);
      if (login && !login.cleanTurn) login.stale = true;
    }
  }

  /**
   * A Claude turn ended cleanly, so the login works now. An agent started for this very turn
   * started on it too and has its connectors.
   */
  private noteLoginWorks(host: AcpClientHost, turnStartedAt: number): void {
    const login = this.hostLogins.get(host);
    if (!login) return;
    this.claudeLoginFailing = false;
    login.cleanTurn = true;
    if (login.stale && login.startedAt >= turnStartedAt) login.stale = false;
  }

  /**
   * Before a message goes to a Claude agent that may have started without its connectors,
   * restart it so it fetches them with the current login, continuing the same session. Left
   * as it is when a restart would lose something: no session to continue, or background work.
   */
  private async restartIfLoginStale(session: AcpSession, host: AcpClientHost, seq: number): Promise<AcpClientHost> {
    const sessionId = session.id;
    if (!this.hostLogins.get(host)?.stale) return host;
    const current = store.get(sessionId) ?? session;
    if (!resumableSessionId(current) || runningBackgroundWork(current) > 0 || this.compactionRuns.has(sessionId)) return host;
    const failure = await this.restartInPlace(current, 'Restarted to load connectors after a login failure');
    if (failure) {
      // The restart dropped this prompt's ownership with the old process: take it back to report the failure
      this.activePrompts.set(sessionId, seq);
      throw new Error(`Claude was restarted to load its claude.ai connectors after a login failure, and did not start again: ${failure}`);
    }
    const fresh = this.activeHosts.get(sessionId);
    // Stopped while restarting: the stop owns the session now (the caller sees the prompt is no longer its own)
    if (!fresh) return host;
    this.activePrompts.set(sessionId, seq);
    const s = store.get(sessionId) ?? current;
    s.turns.push({
      id: `sys-${Date.now()}`,
      role: 'system',
      content: '🔑 Claude started while its login had run out, so it was missing its claude.ai connectors (Slack, GitHub...). Restarted it to load them, continuing the same session.',
      timestamp: Date.now(),
    });
    store.save(s);
    this.emit('sessionStream', { sessionId, type: 'agentSession', session: { turns: s.turns, isAgentRunning: true } });
    return fresh;
  }

  /**
   * Restart a running agent so it continues the same agent session (the caller has checked that
   * one can be resumed and that no turn or background work would be cut off). Returns why the new
   * agent did not start, if it did not.
   */
  private async restartInPlace(session: AcpSession, label: string): Promise<string | undefined> {
    const sessionId = session.id;
    this.dropHost(sessionId, label);
    ptyManager.release(`session-term-${sessionId}`);
    let failure: string | undefined;
    try {
      await this.ensureHost(session, { reason: label });
    } catch (err: any) {
      failure = err?.message || String(err);
    }
    const s = store.get(sessionId) ?? session;
    // A form or approval from work outside a turn died with the old process
    if (clearPendingRequests(s) && s.state === 'blocked') s.state = 'needs_you';
    if (failure) {
      s.isAgentRunning = false;
      s.activeTerminalId = undefined;
    }
    return failure;
  }

  private saveSettingChange(session: AcpSession, type: string, patch: Partial<AcpSession>): AcpSession {
    session.updatedAt = Date.now();
    store.save(session);
    this.emit('sessionsUpdated', this.listSessions());
    // The agent's updated options (current mode, fast on/off) go out with it
    this.emit('sessionStream', { sessionId: session.id, type, session: { ...patch, agentOptions: session.agentOptions } });
    return session;
  }

  /**
   * Compact the session's context. An agent with its own compaction (it offers a `compact`
   * command, as Claude Code and Codex do) runs it inside the same agent session. Any other
   * agent is asked for a handoff summary and then restarted; the summary is the first
   * context the next prompt carries. Earlier turns stay in the transcript: the compaction's
   * system turn marks the boundary. Returns at once; progress streams as 'compaction' events.
   */
  async compactSession(sessionId: string, opts: { trigger?: 'manual' | 'auto'; force?: boolean } = {}): Promise<AcpSession> {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (this.compactionRuns.has(sessionId)) return session;
    if (this.isTurnInFlight(sessionId)) throw new TurnInFlightError('Wait for the current turn to finish before compacting');

    let lastBoundary = -1;
    session.turns.forEach((t, i) => {
      if (t.compaction?.status === 'completed' || (t.role === 'system' && !t.compaction && t.id.startsWith('compact-'))) lastBoundary = i;
    });
    if (!session.turns.slice(lastBoundary + 1).some((t) => t.role === 'agent')) throw new NothingToCompactError();

    const host = this.activeHosts.get(sessionId);
    // A stopped agent has to be sent up to 20 recent turns to summarise, which costs tokens: only when asked to
    if (!host && !opts.force) throw new AgentNotRunningError();
    // A pending handoff means the running agent has not been given the conversation yet
    // (e.g. restarted with Start agent), so it has nothing of its own to compact
    const hostHasContext = Boolean(host) && !session.contextHandoffPending;
    const method: CompactionRecord['method'] = hostHasContext && host!.availableCommands.includes('compact') ? 'native' : 'handoff';
    // The handoff restarts the agent, which would cut off work it still runs in the background
    if (method === 'handoff' && host && hasRunningBackground(session)) {
      throw new Error('Background work is still running; compact once it has finished');
    }

    const trigger = opts.trigger ?? 'manual';
    const compaction: CompactionRecord = {
      status: 'running',
      method,
      trigger,
      startedAt: Date.now(),
      preTokens: session.usage.contextTokens || undefined,
    };
    const turn: TurnMessage = { id: `compact-${Date.now()}`, role: 'system', content: compactionLabel(compaction), timestamp: Date.now(), compaction };
    session.turns.push(turn);
    // It owns the session like a prompt does, so messages sent meanwhile are queued behind it
    const seq = ++this.promptSeq;
    this.activePrompts.set(sessionId, seq);
    const run: CompactionRun = { turnId: turn.id, method, seq, text: '' };
    this.compactionRuns.set(sessionId, run);
    // An automatic one is housekeeping after a finished turn, not new activity to rank on
    store.save(session, { touch: trigger === 'manual' });
    this.emit('sessionStream', { sessionId, type: 'compaction', turn });
    this.emit('sessionsUpdated', this.listSessions());

    void this.runCompaction(sessionId, run);
    return session;
  }

  private async runCompaction(sessionId: string, run: CompactionRun): Promise<void> {
    let outcome: { stopReason?: string; error?: string };
    try {
      const session = store.get(sessionId);
      if (!session) return;
      const host = await this.ensureHost(session, { reason: 'Compacting the conversation' });
      if (this.compactionRuns.get(sessionId) !== run) return;
      // A new agent session has none of the conversation; a continued one has all of it
      const needsHistory = Boolean(store.get(sessionId)?.contextHandoffPending);
      let prompt = '/compact';
      if (run.method === 'handoff') {
        prompt = HANDOFF_SUMMARY_PROMPT;
        // A freshly started agent has none of the conversation yet: give it what there is to summarise
        if (needsHistory) {
          const turns = handoffTurns(session, run.turnId);
          const history = buildSessionHistory(turns, { compact: false, maxTurns: 20, catchUp: catchUpFor(session, turns) });
          if (history.text) {
            prompt = `${history.text}\n\n${prompt}`;
            // Kept on the card, so what the summary was written from can be looked at
            const s = store.get(sessionId);
            const card = s?.turns.find((t) => t.id === run.turnId);
            if (s && card) {
              card.contextSent = { reason: 'compaction', mode: 'full', text: prompt, turnCount: history.turnCount, includesSummary: history.includesSummary };
              store.save(s, { touch: false });
              this.emit('sessionStream', { sessionId, type: 'compaction', turn: card });
            }
          }
        }
        // The agent now has the history; the next prompt must not send it again
        const s = store.get(sessionId);
        if (s?.contextHandoffPending) {
          s.contextHandoffPending = false;
          delete s.catchUpAfterTurnId;
          store.save(s, { touch: false });
        }
      }
      const { stopReason } = await host.sendPrompt(prompt);
      outcome = { stopReason };
    } catch (err: any) {
      outcome =
        err instanceof HostClosedError && err.byShutdown
          ? { stopReason: 'cancelled' }
          : { stopReason: 'error', error: err?.message || String(err) };
    }
    this.finishCompaction(sessionId, run, outcome);
  }

  /** Close a compaction run with how its prompt ended. Later calls for the same run do nothing. */
  private finishCompaction(sessionId: string, run: CompactionRun, outcome: { stopReason?: string; error?: string }): void {
    if (this.compactionRuns.get(sessionId) !== run) return;
    this.compactionRuns.delete(sessionId);
    const owned = this.activePrompts.get(sessionId) === run.seq;
    if (owned) this.activePrompts.delete(sessionId);
    const s = store.get(sessionId);
    if (!s) return;
    const turn = s.turns.find((t) => t.id === run.turnId);
    const c = turn?.compaction;
    if (turn && c) {
      // A native run may already have been settled by the agent's own lifecycle updates
      if (c.status === 'running') {
        if (outcome.stopReason === 'end_turn') {
          const summary = run.method === 'handoff' ? capSummary(run.text) : '';
          // A native run the agent never reported on compacted nothing (e.g. an empty conversation)
          if (run.method === 'native') Object.assign(c, run.agentCompactionId ? { status: 'completed' } : { status: 'failed', error: 'The agent did not report a compaction' });
          else if (summary) Object.assign(c, { status: 'completed', summary });
          else Object.assign(c, { status: 'failed', error: 'The agent did not write a summary' });
        } else if (outcome.stopReason === 'cancelled') {
          c.status = 'cancelled';
        } else {
          c.status = 'failed';
          c.error = outcome.error || `The agent stopped (${outcome.stopReason ?? 'no reason given'})`;
        }
      }
      c.endedAt ??= Date.now();
      if (c.summary) c.summary = capSummary(c.summary);
      if (c.status === 'completed' && c.postTokens === undefined) {
        if (run.method === 'handoff' && c.summary) {
          // Roughly what the restarted agent starts with: the summary, at ~4 characters a token
          c.postTokens = Math.ceil(c.summary.length / 4);
          c.postTokensEstimated = true;
        } else if (s.usage.contextTokens && s.usage.contextTokens !== c.preTokens) {
          c.postTokens = s.usage.contextTokens;
        }
      }
      turn.content = compactionLabel(c);
    }
    if (c?.status === 'completed' && run.method === 'handoff') {
      // Restart: the next prompt starts a fresh agent with the summary as its first context.
      // The old agent session still holds everything the summary replaces: never continue it
      this.dropHost(sessionId, 'Replaced by a summary (compaction)');
      dropAgentResume(s, 'Replaced by a summary (compaction)');
      // Nothing is left to answer a form or approval the old agent was waiting on
      if (clearPendingRequests(s) && s.state === 'blocked') s.state = 'needs_you';
      // The new agent session gets the whole conversation (the summary), not a catch-up
      delete s.catchUpAfterTurnId;
      s.contextHandoffPending = true;
      s.usage = { ...s.usage, contextTokens: c.postTokens ?? 0 };
    }
    // The turn before it already asked for the user; the compaction itself does not
    if (s.state === 'working') s.state = 'needs_you';
    store.save(s, { touch: false });
    this.emit('sessionStream', { sessionId, type: 'sessionCompacted', turn, session: { usage: s.usage } });
    this.emit('sessionsUpdated', this.listSessions());
    // Messages queued while it ran go out now, as after any clean turn
    if (owned && outcome.stopReason === 'end_turn') this.sendNextQueued(sessionId);
  }

  /**
   * A compaction lifecycle update from the agent. During our native run it fills in that
   * run's card; otherwise the agent compacted on its own (e.g. Claude near a full window)
   * and gets a card of its own. Returns true when a card was added, so the reply that
   * follows starts below it.
   */
  private applyCompactionUpdate(sessionId: string, u: CompactionEvent): boolean {
    const s = store.get(sessionId);
    if (!s) return false;
    const run = this.compactionRuns.get(sessionId);
    let added = false;
    let turn: TurnMessage | undefined;
    if (run?.method === 'native' && (!run.agentCompactionId || run.agentCompactionId === u.compactionId)) {
      run.agentCompactionId = u.compactionId;
      turn = s.turns.find((t) => t.id === run.turnId);
    } else {
      const key = `${sessionId}:${u.compactionId}`;
      const known = this.agentCompactions.get(key);
      turn = known ? s.turns.find((t) => t.id === known) : undefined;
      if (!turn) {
        if (!u.status) return false; // a summary chunk for a compaction never seen starting
        const compaction: CompactionRecord = {
          status: 'running',
          method: 'native',
          trigger: 'agent',
          startedAt: Date.now(),
          preTokens: s.usage.contextTokens || undefined,
        };
        turn = { id: `compact-${Date.now()}`, role: 'system', content: '', timestamp: Date.now(), compaction };
        s.turns.push(turn);
        this.agentCompactions.set(key, turn.id);
        added = true;
      }
    }
    const c = turn?.compaction;
    if (!turn || !c) return false;
    if (u.summaryChunk) c.summary = (c.summary || '') + u.summaryChunk;
    if (u.summary !== undefined) c.summary = u.summary;
    if (u.error) c.error = u.error;
    if (u.preTokens !== undefined) c.preTokens = u.preTokens;
    if (u.postTokens !== undefined) c.postTokens = u.postTokens;
    if (u.status && u.status !== 'in_progress' && c.status === 'running') {
      c.status = u.status;
      c.endedAt = Date.now();
      if (c.summary) c.summary = capSummary(c.summary);
    }
    // Summary chunks stream in quickly; the next status update carries them to disk and the UI
    if (!u.status && !added) return false;
    turn.content = compactionLabel(c);
    store.save(s, { touch: false });
    this.emit('sessionStream', { sessionId, type: 'compaction', turn });
    // The sidebar shows "Compacting" while one runs
    if (u.status) this.emit('sessionsUpdated', this.listSessions());
    return added;
  }

  /** Re-rank and tell the sidebar when background work starts or stops counting as "working in background". */
  private refreshBackgroundStatus(sessionId: string): void {
    const s = store.get(sessionId);
    if (!s) return;
    const now = isWorkingInBackground(s, s.state);
    if (this.inBackground.get(sessionId) === now) return;
    this.inBackground.set(sessionId, now);
    store.save(s, { touch: false });
    this.emit('sessionsUpdated', this.listSessions());
  }

  /** Start "Compact when finished" when the turn that just ended qualifies. */
  private maybeAutoCompact(sessionId: string, stopReason?: string): void {
    const s = store.get(sessionId);
    if (!s?.autoCompact?.enabled || this.isTurnInFlight(sessionId) || this.compactionRuns.has(sessionId)) return;
    const decision = autoCompactDecision({
      setting: s.autoCompact,
      stopReason,
      queuedCount: s.queuedPrompts?.length ?? 0,
      backgroundRunning: hasRunningBackground(s),
      pendingPermission: Boolean(s.pendingPermission || s.pendingElicitation),
      contextTokens: s.usage.contextTokens,
      contextWindow: contextWindowFor(s),
    });
    if (!decision.compact) {
      if (decision.waitForBackground) this.autoCompactAfterBackground.set(sessionId, stopReason);
      return;
    }
    console.log(`[session-mgr] Compacting ${sessionId} after its turn: ${decision.reason}`);
    this.compactSession(sessionId, { trigger: 'auto' }).catch((err) => {
      console.warn(`[session-mgr] Automatic compaction of ${sessionId} not started: ${err.message}`);
    });
  }

  /** Decide again for a turn whose compaction waited on background work, once none is left running. */
  private recheckAutoCompact(sessionId: string): void {
    this.refreshBackgroundStatus(sessionId);
    if (!this.autoCompactAfterBackground.has(sessionId)) return;
    const s = store.get(sessionId);
    if (s && hasRunningBackground(s)) return;
    const stopReason = this.autoCompactAfterBackground.get(sessionId);
    this.autoCompactAfterBackground.delete(sessionId);
    if (s) this.maybeAutoCompact(sessionId, stopReason);
  }

  /** Set "Compact when finished" for a session; the choice becomes the default for new sessions too. */
  setAutoCompact(sessionId: string, setting: AutoCompactSetting): AcpSession {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    session.autoCompact = setting;
    store.save(session, { touch: false });
    writeAutoCompactDefault(setting);
    this.emit('sessionStream', { sessionId, type: 'autoCompactUpdated', session: { autoCompact: setting } });
    return session;
  }

  /**
   * The context a switch would hand over, for the switch dialog to show before it is made:
   * a fork's handover, or (in place) what a new agent session gets with its next prompt.
   * A switch back to an agent whose earlier session is continued gets only the turns it missed.
   */
  async previewContext(sessionId: string, opts: { mode: ContextTransferMode; fork: boolean }): Promise<Omit<ContextSentRecord, 'reason'> & { reason: ContextSentRecord['reason'] | 'none' }> {
    const s = store.get(sessionId);
    if (!s) throw new Error(`Session ${sessionId} not found`);
    if (opts.fork) {
      const handover = forkHandover(s, await getGitInfo(s.cwd), opts.mode);
      return { ...handover.record, text: handover.text };
    }
    const mode = opts.mode === 'full' ? 'full' : 'compact';
    if (opts.mode === 'none') return { reason: 'none', mode, text: '', turnCount: 0, includesSummary: false };
    const history = buildSessionHistory(s.turns.slice(s.contextStartIndex ?? 0), { compact: mode === 'compact' });
    return { reason: 'handoff', mode, text: history.text, turnCount: history.turnCount, includesSummary: history.includesSummary };
  }

  /**
   * Failover / Switch Agent:
   * Transfers active repository context, conversation history, and recap into a new session powered by targetAgentId,
   * or updates the session in-place if opts.inPlace is true.
   */
  async switchAgent(
    sessionId: string,
    targetAgentId: string,
    opts?: {
      model?: string;
      archivePrevious?: boolean;
      inPlace?: boolean;
      customPrompt?: string;
      skipInitialPrompt?: boolean;
      contextMode?: ContextTransferMode;
      /** In place, same agent: start a fresh agent session. Without it a same-agent switch is a model change */
      fresh?: boolean;
    }
  ): Promise<AcpSession> {
    if (opts?.inPlace) {
      // Asked for a fresh session of the same agent: set its agent session aside and start a new
      // one, handed the conversation as chosen (a model change is applied once the old one is gone)
      const fresh = Boolean(opts.fresh) && store.get(sessionId)?.agentId === targetAgentId;
      let session = fresh
        ? await this.forgetAgentSession(sessionId, opts.contextMode)
        : await this.setSessionAgent(sessionId, targetAgentId, opts.model, undefined, opts.contextMode);
      if (fresh && opts.model) {
        const model = targetAgentId === 'claude' ? normalizeClaudeModel(opts.model, opts.model) : opts.model;
        if (model !== session.model) session = await this.setSessionAgent(sessionId, targetAgentId, model, undefined, opts.contextMode);
      }
      if (!opts?.skipInitialPrompt) {
        const continuationPrompt =
          opts?.customPrompt ||
          `Please continue working on the active task: "${session.lastPrompt || session.recap || 'Continue the repository task'}".`;
        this.sendPrompt(session.id, continuationPrompt).catch((err) => {
          console.error(`[session-mgr] Error sending continuation prompt on in-place switch:`, err);
        });
      }
      return session;
    }

    const current = store.get(sessionId);
    if (!current) throw new Error(`Session ${sessionId} not found`);

    const git = await getGitInfo(current.cwd);

    // If requested, archive/clean up previous session
    if (opts?.archivePrevious) {
      current.user.cleanup = true;
      delete current.restore;
      current.scheduledResume = null;
      store.save(current);
    }

    // The handover goes in front of the first prompt the new session sends, whichever it is:
    // the continuation prompt, or the user's first message when none is sent now
    const handover = forkHandover(current, git, opts?.contextMode || 'compact');
    const initialPrompt = opts?.skipInitialPrompt
      ? undefined
      : opts?.customPrompt || 'Please proceed directly with addressing the active goal above. Do not perform exhaustive repo-wide scans unless directly relevant to this specific task.';

    const newSession = await this.createSession({
      agentId: targetAgentId,
      cwd: current.cwd,
      model: opts?.model,
      failoverFromId: current.id,
      pendingContext: handover,
      initialPrompt,
    });

    return newSession;
  }

  /**
   * Rollback / Undo conversation turns to a specific point.
   * Shuts down any running ACP agent host so subsequent turns do not persist in subprocess memory.
   */
  async rollbackSession(
    sessionId: string,
    opts: {
      turnId?: string;
      action: 'revert_to_this' | 'revert_before_this' | 'undo_last';
    }
  ): Promise<{ session: AcpSession; restoredPrompt?: string }> {
    const session = store.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    if (session.turns.length === 0) {
      return { session };
    }

    let restoredPrompt: string | undefined = undefined;

    if (opts.action === 'undo_last') {
      const removedTurn = session.turns.pop();
      if (removedTurn?.role === 'user') {
        restoredPrompt = removedTurn.content;
      }
    } else if (opts.turnId) {
      const targetIndex = session.turns.findIndex((t) => t.id === opts.turnId);
      if (targetIndex === -1) {
        throw new Error(`Turn ${opts.turnId} not found in session`);
      }

      const targetTurn = session.turns[targetIndex];

      if (opts.action === 'revert_before_this') {
        // Revert before this turn: remove targetTurn and all subsequent turns
        if (targetTurn.role === 'user') {
          restoredPrompt = targetTurn.content;
        }
        session.turns = session.turns.slice(0, targetIndex);
      } else if (opts.action === 'revert_to_this') {
        // Revert to this turn: keep up to and including targetTurn, remove all subsequent turns
        session.turns = session.turns.slice(0, targetIndex + 1);
      }
    } else {
      throw new Error('turnId is required for revert_to_this and revert_before_this');
    }

    // Terminate running host process so old conversation state is cleared from process memory.
    // Its own transcript still holds the undone turns, so it is not continued either
    this.dropHost(sessionId, 'Conversation rewound');
    dropAgentResume(session, 'Conversation rewound');
    delete session.catchUpAfterTurnId;
    // A set-aside agent session that saw undone turns would bring them back if continued
    const kept = new Set(session.turns.map((t) => t.id));
    dropParkedResumes(session, (p) => Boolean(p.lastSeenTurnId) && !kept.has(p.lastSeenTurnId!), 'Conversation rewound past where it was set aside');
    session.skipClaudeAdoption = true;
    // Rewound to before a clean slate: that clean slate is undone too
    if ((session.contextStartIndex ?? 0) > session.turns.length) delete session.contextStartIndex;

    // Recalculate session properties based on remaining turns
    const lastUserTurn = [...session.turns].reverse().find((t) => t.role === 'user');
    session.lastPrompt = lastUserTurn?.content || '';

    const lastAgentTurn = [...session.turns].reverse().find((t) => t.role === 'agent');
    session.recap = lastAgentTurn?.content
      ? lastAgentTurn.content.slice(0, 160).replace(/\n/g, ' ') + (lastAgentTurn.content.length > 160 ? '...' : '')
      : '';

    session.state = 'needs_you';
    clearPendingRequests(session);
    session.activeTerminalId = undefined;
    session.updatedAt = Date.now();

    store.save(session);
    this.emit('sessionsUpdated', this.listSessions());
    this.emit('sessionStream', { sessionId, type: 'sessionRollback', session });

    return { session, restoredPrompt };
  }

  updateAnnotations(sessionId: string, updates: Partial<UserAnnotations>): AcpSession | null {
    // A session marked for cleanup is not offered back
    const marked = updates.cleanup === true ? store.get(sessionId) : null;
    if (marked?.restore) delete marked.restore;
    if (updates.snoozedUntil !== undefined) {
      // Snoozing again puts a due reminder off; waking it by hand needs no reminder or note
      updates = { ...updates, reminder: null };
      if (updates.snoozedUntil === null) updates.snoozeNote = undefined;
    }
    const updated = store.updateAnnotations(sessionId, updates);
    if (updated) {
      this.emit('sessionsUpdated', this.listSessions());
    }
    return updated;
  }

  deleteSession(sessionId: string): boolean {
    const deleting = store.get(sessionId);
    this.dropHost(sessionId, 'Session deleted');
    if (deleting) logEvent({ kind: 'session.deleted', session: eventParty(deleting), agentId: deleting.agentId });
    revokeToken(sessionId);
    ptyManager.release(`session-term-${sessionId}`);
    const res = store.delete(sessionId);
    if (res) {
      // Attachments are stored per session under uploads/<sessionId>
      try {
        const uploadsBase = getUploadsDir();
        const uploadDir = path.resolve(uploadsBase, sessionId);
        if (path.dirname(uploadDir) === path.resolve(uploadsBase)) {
          fs.rmSync(uploadDir, { recursive: true, force: true });
        }
      } catch (err) {
        console.warn(`[session-mgr] Failed to remove uploads for ${sessionId}:`, err);
      }
      this.emit('sessionsUpdated', this.listSessions());
    }
    return res;
  }

  shutdown(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    for (const id of [...this.activeHosts.keys(), ...this.startingHosts.keys()]) {
      this.dropHost(id, 'CodePit quit', { appQuit: true });
    }
    // Agent terminals go with their hosts; this also ends the interactive session shells
    ptyManager.releaseAll();
  }
}

export const sessionManager = new SessionManager();

const CACHE_TTL_SUBSCRIPTION_MS = 60 * 60_000;
const CACHE_TTL_API_KEY_MS = 5 * 60_000;

/**
 * When Claude's prompt cache for this session should lapse: it was last written when a turn
 * ended, and lives 1 hour on a subscription login, 5 minutes on an API key. Claude Code uses
 * ANTHROPIC_API_KEY when it is set. Undefined for other agents, whose cache lifetime is not known.
 */
export function promptCacheExpiry(s: Pick<AcpSession, 'agentId' | 'model' | 'lastTurnEndedAt'>): number | undefined {
  if (!s.lastTurnEndedAt) return undefined;
  const claude = /claude|anthropic/i.test(s.agentId) || /claude/i.test(s.model || '');
  if (!claude) return undefined;
  return s.lastTurnEndedAt + (process.env.ANTHROPIC_API_KEY ? CACHE_TTL_API_KEY_MS : CACHE_TTL_SUBSCRIPTION_MS);
}

/**
 * End a snooze whose time has come. It becomes a reminder, with the note given when snoozing:
 * the session needs the user until they reply, snooze it again or mark it done. True when it woke.
 */
export function wakeSnooze(s: AcpSession, now = Date.now()): boolean {
  if (!s.user.snoozedUntil || s.user.snoozedUntil > now) return false;
  const note = s.user.snoozeNote;
  s.user.snoozedUntil = null;
  delete s.user.snoozeNote;
  s.user.reminder = { at: now, ...(note ? { note } : {}) };
  return true;
}

/** Appends streamed text to the turn's last segment of the same kind and message, or starts a new one. */
function appendTextSegment(turn: TurnMessage, kind: 'text' | 'thought', text: string, messageId?: string): void {
  const segments = (turn.segments = turn.segments || []);
  const last = segments[segments.length - 1];
  if (last && last.kind === kind && (kind === 'thought' || continuesLastText(turn, messageId))) {
    last.text += text;
    return;
  }
  const id = `seg-${Date.now().toString(36)}-${segments.length}`;
  segments.push(kind === 'text' ? { kind, id, text, messageId } : { kind, id, text });
}

/**
 * The turn as sent with each text chunk. Tool calls (and their output) are left
 * out because a chunk never changes them and the client merges the turn into
 * its copy, keeping the tool calls it already has.
 */
function withoutToolCalls(turn: TurnMessage): Omit<TurnMessage, 'toolCalls'> {
  const { toolCalls: _toolCalls, ...rest } = turn;
  return rest;
}

/**
 * The minimal session fields the client needs when a turn ends. Sending these
 * on every turnCompleted event lets the frontend update its local copy without
 * a full GET /api/sessions/:id round-trip.
 */
function turnCompletedPatch(s: AcpSession): Pick<AcpSession, 'state' | 'usage' | 'lastTurnEndedAt' | 'pendingPermission' | 'pendingElicitation'> {
  return {
    state: s.state,
    usage: s.usage,
    lastTurnEndedAt: s.lastTurnEndedAt,
    pendingPermission: s.pendingPermission,
    pendingElicitation: s.pendingElicitation,
  };
}

/** True when a text chunk extends the turn's last segment rather than starting a new message. */
function continuesLastText(turn: TurnMessage, messageId?: string): boolean {
  const last = turn.segments?.[turn.segments.length - 1];
  return last?.kind === 'text' && (last.messageId ?? null) === (messageId ?? null);
}

/** Finds a tool call anywhere in the session, newest turn first. */
const TASK_OUTPUT_READ_LIMIT = 256 * 1024;

/** The tail of a background task's output file, capped like any tool output. */
function readTaskOutput(file: string | undefined): string | undefined {
  // The adapter names files like <tmp>/…/tasks/<id>.output; read nothing else
  if (!file || !path.isAbsolute(file) || !file.endsWith('.output')) return undefined;
  try {
    const { size } = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    try {
      const len = Math.min(size, TASK_OUTPUT_READ_LIMIT);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return capToolOutput(buf.toString('utf8'));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** Mark background work still running as stopped: it cannot outlive the agent process. */
/** What a restore sends when the close cut the agent's work short. */
export function restorePrompt(offer: Pick<RestoreOffer, 'turnInterrupted' | 'backgroundInterrupted'>): string {
  const background = offer.backgroundInterrupted ?? 0;
  const what = [
    offer.turnInterrupted ? 'your turn' : '',
    background > 0 ? `${background} ${background === 1 ? 'subagent or background task' : 'subagents or background tasks'} you started` : '',
  ].filter(Boolean).join(' and ');
  return (
    `CodePit restarted and stopped ${what} before ${offer.turnInterrupted && background === 0 ? 'it' : 'they'} finished. ` +
    (background > 0 ? 'Those subagents and tasks are gone: check what they finished and start again whatever they had not. ' : '') +
    'Continue from where you left off.'
  );
}

/**
 * A restore offer to drop because the agent went unused for the idle-stop hours: the last turn
 * the user or the agent took is that old, and the close cut nothing short and left nothing
 * waiting (queued messages, a scheduled resume). CodePit's own notes are not use.
 */
export function idleAtRestart(s: AcpSession, now: number, hours: number): boolean {
  const offer = s.restore;
  if (hours <= 0 || !offer || offer.turnInterrupted || (offer.backgroundInterrupted ?? 0) > 0) return false;
  if (s.scheduledResume || (s.queuedPrompts?.length ?? 0) > 0) return false;
  let lastUsed = s.lastTurnEndedAt ?? 0;
  for (const turn of s.turns) if (turn.role !== 'system') lastUsed = Math.max(lastUsed, turn.timestamp || 0);
  return lastUsed > 0 && now - lastUsed >= hours * 3_600_000;
}

/** Subagents and background tasks still marked running. */
function runningBackgroundWork(s: AcpSession): number {
  const tasks = (s.agentTasks || []).filter((t) => t.status === 'running');
  const taskCalls = new Set(tasks.map((t) => t.toolCallId).filter(Boolean));
  let calls = 0;
  for (const turn of s.turns) {
    for (const call of turn.toolCalls || []) {
      if (call.background && (call.backgroundState ?? 'running') === 'running' && !taskCalls.has(call.id)) calls++;
    }
  }
  return tasks.length + calls;
}

function endBackgroundWork(s: AcpSession, reason: string): boolean {
  // A subagent that had already finished, unnoticed, is completed rather than stopped
  let changed = settleEndedSubagents(s).length > 0;
  for (const turn of s.turns) {
    for (const call of turn.toolCalls || []) {
      if (call.background && (call.backgroundState ?? 'running') === 'running') {
        call.backgroundState = 'stopped';
        call.backgroundSummary = reason;
        call.backgroundEndedAt = Date.now();
        changed = true;
      }
    }
  }
  stopTranscriptWatchers(s.id);
  if (endAgentTasks(s, reason)) changed = true;
  return changed;
}

interface CompactionRun {
  turnId: string;
  method: CompactionRecord['method'];
  /** Prompt ownership, as in activePrompts. */
  seq: number;
  /** The agent's reply so far: the handoff summary. */
  text: string;
  /** The agent's own id for the compaction, once it reports one. */
  agentCompactionId?: string;
}

const kTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** The compaction turn's text: what the card shows, and what search and older clients see. */
function compactionLabel(c: CompactionRecord): string {
  const who = c.trigger === 'auto' ? ' automatically' : c.trigger === 'agent' ? ' by the agent' : '';
  switch (c.status) {
    case 'running':
      return 'Compacting context…';
    case 'completed': {
      const tokens =
        c.preTokens && c.postTokens !== undefined
          ? `: ${kTokens(c.preTokens)} → ${c.postTokensEstimated ? '~' : ''}${kTokens(c.postTokens)} tokens`
          : '';
      return `Context compacted${who}${tokens}`;
    }
    case 'cancelled':
      return 'Compaction stopped';
    default:
      return `Compaction failed${c.error ? `: ${c.error}` : ''}`;
  }
}

function findToolCall(s: AcpSession, toolCallId: string): { turn: TurnMessage; call: ToolCallRecord } | null {
  for (let i = s.turns.length - 1; i >= 0; i--) {
    const turn = s.turns[i];
    const call = turn.toolCalls?.find((t) => t.id === toolCallId);
    if (call) return { turn, call };
  }
  return null;
}

/** A session as the event log names it; the id alone when it is gone. */
function eventParty(s: AcpSession | null | undefined, id?: string): EventParty {
  if (!s) return { sessionId: id };
  return { sessionId: s.id, title: s.title, name: claudeSessionName(s.agentSessionId) ?? s.lastAgentSessionName };
}

/** The CodePit session Claude knows by `name`, when that is clear. */
function findByClaudeName(name: string | undefined): AcpSession | undefined {
  return name ? sessionsByClaudeName(name)[0] : undefined;
}

/** Subagents of the same Claude session are addressed by their agent id, e.g. a64f5a7e4818c6dd3. */
const SUBAGENT_ADDRESS = /^a[0-9a-f]{16}$/;

/** Log a finished Claude SendMessage to another session; messages to its own subagents are left out. */
function logClaudeSend(s: AcpSession, call: ToolCallRecord): void {
  if (call.toolName !== 'SendMessage' || (call.status !== 'completed' && call.status !== 'failed')) return;
  const input = (call.input ?? {}) as { to?: unknown; message?: unknown };
  if (typeof input.to !== 'string' || SUBAGENT_ADDRESS.test(input.to)) return;
  let result: { success?: boolean; message?: string } = {};
  try {
    result = JSON.parse(call.output ?? '');
  } catch {
    // not JSON: judged by the call's status alone
  }
  const ok = call.status === 'completed' && result.success !== false;
  const target = findByClaudeName(input.to);
  logEvent({
    kind: ok ? 'message.sent' : 'message.refused',
    via: 'claude',
    from: { sessionId: s.id, title: s.title, name: s.lastAgentSessionName },
    to: { sessionId: target?.id, title: target?.title, name: input.to },
    ...(ok ? { delivery: 'sent' as const } : { error: result.message ?? call.output?.slice(0, 300) ?? 'SendMessage failed' }),
    preview: typeof input.message === 'string' ? preview(input.message) : undefined,
  });
}

function findElicitationCall(s: AcpSession, requestId: string): { turn: TurnMessage; call: ToolCallRecord } | null {
  for (const turn of s.turns) {
    const call = turn.toolCalls?.find((c) => c.elicitation?.requestId === requestId);
    if (call) return { turn, call };
  }
  return null;
}

const oneLine = (text: string) => {
  const line = text.trim().replace(/\s+/g, ' ');
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
};

/** Record how a form ended on its card. A card of its own also ends as a call, with the answer as its output. */
function settleElicitationRecord(call: ToolCallRecord, outcome: ElicitationOutcome): void {
  const rec = call.elicitation;
  if (!rec || rec.status !== 'pending') return;
  rec.status = outcome.action === 'accept' ? 'accepted' : outcome.action === 'decline' ? 'declined' : 'cancelled';
  rec.resolvedAt = Date.now();
  const content = outcome.action === 'accept' ? outcome.content ?? {} : undefined;
  // A secret answer goes to the agent but is not kept in the session file
  if (content) rec.content = Object.fromEntries(Object.entries(content).filter(([key]) => !rec.fields.some((f) => f.key === key && f.secret)));
  // The agent's own call (AskUserQuestion) reports its own result
  if (!call.id.startsWith('elicitation:')) return;
  call.output = content ? describeElicitationAnswer(rec.fields, content) : outcome.action === 'decline' ? 'Skipped' : outcome.withdrawn ? 'Withdrawn by the agent' : 'Cancelled';
  call.status = outcome.action === 'cancel' ? 'failed' : 'completed';
  call.completedAt = rec.resolvedAt;
}

/**
 * Drop the approval request and form waiting on the user, for when the turn or the agent is
 * gone and no answer can reach it. True when there was anything to drop.
 */
function clearPendingRequests(s: AcpSession): boolean {
  let changed = Boolean(s.pendingPermission || s.pendingElicitation);
  s.pendingPermission = null;
  s.pendingElicitation = null;
  for (const turn of s.turns) {
    for (const call of turn.toolCalls || []) {
      if (call.elicitation?.status !== 'pending') continue;
      settleElicitationRecord(call, { action: 'cancel' });
      changed = true;
    }
  }
  return changed;
}

/** Write a prompt's attachments under the session's uploads, as the transcript records them. */
function saveAttachments(sessionId: string, attachments?: FileAttachment[]): FileAttachment[] {
  if (!attachments?.length) return [];
  const uploadDir = path.join(getUploadsDir(), sessionId);
  fs.mkdirSync(uploadDir, { recursive: true });
  return attachments.map((att) => {
    const baseName = (att.name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
    // Every pasted screenshot is called image.png: a file of its own per upload, so a later
    // one cannot replace what an earlier message (or a queued one) shows and tells the agent
    const safeName = att.data
      ? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${baseName}`
      : (att.path && path.dirname(att.path) === uploadDir ? path.basename(att.path) : baseName);
    const filePath = path.join(uploadDir, safeName);
    if (att.data) {
      try {
        const rawBase64 = att.data.replace(/^data:[^;]+;base64,/, '');
        fs.writeFileSync(filePath, Buffer.from(rawBase64, 'base64'));
      } catch (e) {
        console.error(`[session-mgr] Failed to write attachment ${safeName}:`, e);
      }
    }
    return {
      id: att.id || `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: att.name,
      size: att.size || (fs.existsSync(filePath) ? fs.statSync(filePath).size : 0),
      mimeType: att.mimeType,
      path: filePath,
      url: `/api/attachments/${sessionId}/${encodeURIComponent(safeName)}`,
      data: att.data,
      isImage: att.isImage ?? att.mimeType?.startsWith('image/'),
    };
  });
}

/** The prompt text with a note per attachment (and the content of small text files) in front. */
function withAttachmentNotes(text: string, saved: FileAttachment[]): string {
  if (saved.length === 0) return text;
  const notes: string[] = [];
  for (const att of saved) {
    if (att.isImage) {
      notes.push(`[Attached Image: ${att.name} (Saved at: ${att.path})]`);
    } else {
      notes.push(`[Attached File: ${att.name} (Saved at: ${att.path})]`);
      try {
        if (att.path && fs.existsSync(att.path) && att.size < 50000) {
          const textContent = fs.readFileSync(att.path, 'utf8');
          notes.push(`--- Begin File Content: ${att.name} ---\n${textContent}\n--- End File Content: ${att.name} ---`);
        }
      } catch {}
    }
  }
  return text ? `${notes.join('\n\n')}\n\n${text}` : notes.join('\n\n');
}

/** Where Claude Code keeps a subagent's transcript: <project>/<session id>/subagents/agent-<id>.jsonl, when it is there. */
function claudeSubagentTranscript(s: AcpSession, audit: TaskAudit): string | undefined {
  if (audit.agentId !== 'claude' || !audit.agentSessionId || !audit.subagentId) return undefined;
  if (!/^[\w-]+$/.test(audit.agentSessionId) || !/^[\w-]+$/.test(audit.subagentId)) return undefined;
  return claudeProjectDirs(s.cwd)
    .map((d) => path.join(d, audit.agentSessionId!, 'subagents', `agent-${audit.subagentId}.jsonl`))
    .find((f) => fs.existsSync(f));
}

// ---------------------------------------------------------------------------
// Continuing agent sessions and Claude keywords

/** Whether a process with this pid is alive (EPERM: alive, but another user's). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

/** When this CodePit process started (ms). */
const PROCESS_STARTED = Date.now() - process.uptime() * 1000;

/** When the machine booted (ms); drifts by a second or so between calls. */
function bootTime(): number {
  return Date.now() - os.uptime() * 1000;
}

/** When the process with this pid started (ms), from ps; undefined where ps cannot say. */
function processStartTime(pid: number): number | undefined {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, env: { ...process.env, LC_ALL: 'C' } }).trim();
    const t = out ? Date.parse(out) : NaN;
    return Number.isFinite(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the CodePit that wrote a live mark is still running. A bare pid is not enough: after a
 * reboot (or a long time) the pid belongs to some other process, and the offer would never come.
 * Marks from before `started`/`boot` were recorded fall back to the pid alone.
 */
function liveMarkOwnerAlive(live: { pid: number; started?: number; boot?: number }): boolean {
  if (!pidAlive(live.pid)) return false;
  // Booted since: no process from before survives a reboot
  if (live.boot !== undefined && Math.abs(bootTime() - live.boot) > 60_000) return false;
  if (live.started !== undefined) {
    // ps reports whole seconds; a pid that started at another time is another process
    const started = processStartTime(live.pid);
    if (started !== undefined && Math.abs(started - live.started) > 2_000) return false;
  }
  return true;
}

/** The saved agent session this session may continue: same agent, same folder. */
function resumableSessionId(s: AcpSession): string | undefined {
  const r = s.agentResume;
  return r && r.agentId === s.agentId && r.cwd === s.cwd ? r.sessionId : undefined;
}

/**
 * The turns a new agent session is told about: after a clean slate only later ones, never `excludeId`.
 * A continued session catching up after another agent gets only the turns since it last took part.
 */
function handoffTurns(s: AcpSession, excludeId?: string): TurnMessage[] {
  const from = Math.max(s.contextStartIndex ?? 0, catchUpStart(s) ?? 0);
  return s.turns.slice(from).filter((t) => t.id !== excludeId);
}

/** Where the turns a continued agent session missed begin, when it is catching up and its last turn still exists. */
function catchUpStart(s: AcpSession): number | undefined {
  if (!s.catchUpAfterTurnId) return undefined;
  const at = s.turns.findIndex((t) => t.id === s.catchUpAfterTurnId);
  return at === -1 ? undefined : at + 1;
}

/** formatSessionHistory's catch-up option for a handoff: the other agents that answered meanwhile. */
function catchUpFor(s: AcpSession, turns: TurnMessage[]): { by: string[] } | undefined {
  if (catchUpStart(s) === undefined) return undefined;
  const names = turns.filter((t) => t.role === 'agent' && t.agentName && t.agentId !== s.agentId).map((t) => t.agentName!.replace(/ \(ACP\)$/, ''));
  return { by: [...new Set(names)] };
}

/**
 * On a switch to another agent: set the current agent session aside, to continue when the
 * conversation switches back. One still owed the conversation never saw it, so there is
 * nothing to continue (unless all it is owed is a catch-up: it saw up to that mark).
 */
function parkAgentResume(s: AcpSession, targetName: string): void {
  const sessionId = resumableSessionId(s);
  const caughtUpTo = s.catchUpAfterTurnId;
  if (!sessionId || (s.contextHandoffPending && caughtUpTo === undefined)) return;
  // Not a trailing message: one still on its way ("send now") is taken back out if it fails,
  // and a mark that is gone would hand the whole conversation over again
  let seen = s.turns.length - 1;
  while (seen >= 0 && s.turns[seen].role === 'user') seen--;
  const lastSeenTurnId = caughtUpTo !== undefined ? caughtUpTo || undefined : s.turns[seen]?.id;
  // At most one per agent: an older one of this agent (another folder) gives way
  dropParkedResumes(s, (p) => p.agentId === s.agentId, 'Replaced by a later session of this agent');
  (s.parkedAgentResumes ??= []).push({
    agentId: s.agentId,
    agentName: s.agentName,
    sessionId,
    cwd: s.cwd,
    savedAt: s.agentResume!.savedAt,
    parkedAt: Date.now(),
    model: s.model,
    ...(lastSeenTurnId ? { lastSeenTurnId } : {}),
  });
  const rec = s.agentSessions?.find((r) => r.id === sessionId);
  if (rec) {
    rec.endedAt ??= Date.now();
    rec.endReason = `Set aside when you switched to ${targetName.replace(/ \(ACP\)$/, '')}; continues if you switch back`;
  }
}

/** The set-aside session of the agent now serving `s`, made the one to continue, with its catch-up mark. */
function takeParkedResume(s: AcpSession): ParkedAgentResume | undefined {
  const parked = s.parkedAgentResumes?.find((p) => p.agentId === s.agentId && p.cwd === s.cwd);
  if (!parked) return undefined;
  s.parkedAgentResumes = s.parkedAgentResumes!.filter((p) => p !== parked);
  if (s.parkedAgentResumes.length === 0) delete s.parkedAgentResumes;
  s.agentResume = { agentId: parked.agentId, sessionId: parked.sessionId, cwd: parked.cwd, savedAt: parked.savedAt };
  // '' when it saw no turns: the whole conversation is handed over, as to a new session
  s.catchUpAfterTurnId = parked.lastSeenTurnId ?? '';
  return parked;
}

/**
 * Forget the agent session to continue. One switched back to but not continued yet still reads
 * "continues if you switch back" on its record, which is no longer true: it says why instead.
 */
function dropAgentResume(s: AcpSession, reason: string): void {
  const id = s.agentResume?.sessionId;
  delete s.agentResume;
  if (!id || s.parkedAgentResumes?.some((p) => p.sessionId === id)) return;
  const rec = s.agentSessions?.find((r) => r.id === id);
  if (rec?.endReason?.startsWith('Set aside when you switched')) rec.endReason = reason;
}

/** Forget the set-aside agent sessions `drop` picks, saying why on their records. */
function dropParkedResumes(s: AcpSession, drop: (p: ParkedAgentResume) => boolean, reason: string): void {
  if (!s.parkedAgentResumes?.length) return;
  for (const p of s.parkedAgentResumes.filter(drop)) {
    const rec = s.agentSessions?.find((r) => r.id === p.sessionId);
    if (rec) rec.endReason = reason;
  }
  s.parkedAgentResumes = s.parkedAgentResumes.filter((p) => !drop(p));
  if (s.parkedAgentResumes.length === 0) delete s.parkedAgentResumes;
}

/**
 * What a session forked from `s` is handed: where the work is, who had it, the goal, and the
 * conversation as `mode` asks ('none' gives no turns). A clean slate is respected; a pending
 * catch-up is not, since the new agent has seen none of it.
 */
function forkHandover(s: AcpSession, git: { branch?: string; uncommittedFiles?: number } | null | undefined, mode: ContextTransferMode): PendingContext {
  const activeGoal = s.lastPrompt || s.recap || 'Continue the repository task';
  const history = mode === 'none' ? undefined : buildSessionHistory(s.turns.slice(s.contextStartIndex ?? 0), { compact: mode === 'compact' });
  const text = [
    `[Agent Switch / Failover Handover]`,
    `- Workspace: ${s.cwd}`,
    `- Git branch: ${git?.branch || 'main'}, Uncommitted files: ${git?.uncommittedFiles || 0}`,
    `- Previous Agent: ${s.agentName}${s.model ? ` (${s.model})` : ''}`,
    `- Active Goal: "${activeGoal}"`,
    history?.text ? `\n${history.text}` : '',
  ].filter(Boolean).join('\n');
  return {
    text,
    record: {
      reason: 'fork',
      mode: mode === 'full' ? 'full' : 'compact',
      turnCount: history?.turnCount ?? 0,
      includesSummary: history?.includesSummary ?? false,
      fromSessionId: s.id,
      fromAgent: s.agentName,
    },
  };
}

/** Whether there is a conversation a new agent session needs to be handed. */
function hasHandoffContext(s: AcpSession, excludeId?: string): boolean {
  const turns = handoffTurns(s, excludeId);
  return turns.some((t) => t.role === 'agent') || latestCompaction(turns) !== null;
}

const shortId = (id: string | undefined) => (id ? id.slice(0, 8) : 'unknown');

/** A title CodePit generated before default titles were just the folder: "<agent>[ (from <agent>)] in <folder>". */
const OLD_AGENT_NAMES = new Set(['Built-in ACP Demo Agent']);

/** The agent's current name for a name saved before the "(ACP)" suffix was dropped. */
function currentAgentName(name: string | undefined, agentId: string | undefined): string | undefined {
  if (!name || !(name.endsWith('(ACP)') || OLD_AGENT_NAMES.has(name))) return name;
  return agentId && hasAgent(agentId) ? getAgent(agentId).name : name.replace(/\s*\(ACP\)$/, '');
}

/** Rename saved agent names on the session, its turns and its agent sessions. Returns whether any changed. */
export function renameOldAgentNames(s: AcpSession): boolean {
  let changed = false;
  const rename = <T extends { agentName?: string; agentId?: string }>(o: T, agentId = o.agentId) => {
    const next = currentAgentName(o.agentName, agentId);
    if (next !== o.agentName) {
      o.agentName = next;
      changed = true;
    }
  };
  rename(s);
  for (const t of s.turns) if (t.agentName) rename(t);
  for (const r of s.agentSessions ?? []) rename(r);
  for (const p of s.parkedAgentResumes ?? []) rename(p);
  return changed;
}

export function isOldDefaultTitle(title: string, cwd: string): boolean {
  const folder = path.basename(cwd);
  const suffix = ` in ${folder}`;
  if (!folder || !title.endsWith(suffix)) return false;
  const head = title.slice(0, -suffix.length);
  const names = new Set(listAgents(true).map((a) => a.name));
  const isAgentName = (n: string) => names.has(n) || OLD_AGENT_NAMES.has(n) || n.endsWith('(ACP)');
  const from = head.match(/^(.+?) \(from .+\)$/);
  return isAgentName(head) || Boolean(from && isAgentName(from[1]));
}

/** Session candidates the New session dialog can offer without ever copying the source transcript. */
export interface ImportableAgentSession {
  id: string;
  agentId: string;
  /** A short, local-only preview of the latest user request or vendor-provided title. */
  label: string;
  updatedAt: number;
  transcriptPath?: string;
}

/** Real ACP agents accept arbitrary vendor session ids; keep the handoff value bounded and non-path-like. */
export function isSafeImportedSessionId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id);
}

/**
 * Locally discover sessions for agents whose CLIs keep readable transcripts. Other ACP
 * adapters still support import by pasted id: their conversation store is intentionally
 * treated as private and is not guessed at here.
 */
export function listImportableAgentSessions(agentId: string, cwd: string): ImportableAgentSession[] {
  // One already continued by a CodePit session would get two conversations writing into it
  const bound = new Set(store.getAll().flatMap((s) => [...boundAgentSessions(s, agentId)]));
  if (agentId === 'claude') return listClaudeImportableSessions(cwd, bound);
  if (agentId === 'codex') return listCodexImportableSessions(cwd, bound);
  return [];
}

/** The agent sessions of `agentId` this CodePit session would continue: the current one and any set aside. */
function boundAgentSessions(s: AcpSession, agentId: string): string[] {
  return [s.agentResume, ...(s.parkedAgentResumes ?? [])].filter((r) => r?.agentId === agentId).map((r) => r!.sessionId);
}

/** The CodePit session that would already continue this agent session, if any. */
export function agentSessionOwner(agentId: string, agentSessionId: string): AcpSession | undefined {
  return store.getAll().find((s) => boundAgentSessions(s, agentId).includes(agentSessionId));
}

const importPreview = (text: string | undefined, fallback: string): string => {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  return clean ? (clean.length > 180 ? `${clean.slice(0, 177)}…` : clean) : fallback;
};

function listClaudeImportableSessions(cwd: string, bound: Set<string>): ImportableAgentSession[] {
  const found = new Map<string, ImportableAgentSession>();
  for (const dir of claudeProjectDirs(cwd)) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/^[0-9a-f-]{36}\.jsonl$/i.test(entry.name)) continue;
      const file = path.join(dir, entry.name);
      let updatedAt: number;
      try {
        updatedAt = fs.statSync(file).mtimeMs;
      } catch {
        continue;
      }
      const id = path.basename(entry.name, '.jsonl');
      if (bound.has(id)) continue;
      // Folder names map every other character to '-', so /a/my-app and /a/my/app share one
      const started = claudeTranscriptCwd(file);
      if (started && !sameWorkspace(started, cwd)) continue;
      const candidate: ImportableAgentSession = {
        id,
        agentId: 'claude',
        label: importPreview(lastHumanPrompt(file), 'Claude conversation'),
        updatedAt,
        transcriptPath: file,
      };
      if ((found.get(id)?.updatedAt ?? 0) < updatedAt) found.set(id, candidate);
    }
  }
  return [...found.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

/** The folder a Claude Code transcript started in: the first entry that records one. */
function claudeTranscriptCwd(file: string): string | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return undefined;
  }
  try {
    const buf = Buffer.alloc(256 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
      try {
        const entry = JSON.parse(line);
        if (typeof entry?.cwd === 'string' && entry.cwd) return entry.cwd;
      } catch {
        // a partial last line, or not JSON
      }
    }
  } catch {
    // unreadable: listed without the check
  } finally {
    fs.closeSync(fd);
  }
  return undefined;
}

interface CodexTranscriptMeta {
  id?: string;
  cwd?: string;
}

function readCodexTranscriptMeta(file: string): CodexTranscriptMeta | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return undefined;
  }
  try {
    // Only the first line is needed: read until it ends (it is ~20 KB), not the whole transcript
    const CHUNK = 64 * 1024;
    const chunks: Buffer[] = [];
    let read = 0;
    for (;;) {
      const buf = Buffer.alloc(CHUNK);
      const n = fs.readSync(fd, buf, 0, CHUNK, read);
      if (n === 0) break;
      chunks.push(buf.subarray(0, n));
      read += n;
      if (buf.subarray(0, n).includes(10) || read >= 1 << 20) break;
    }
    const line = Buffer.concat(chunks).toString('utf8').split('\n').find(Boolean);
    const entry = line ? JSON.parse(line) : undefined;
    if (entry?.type !== 'session_meta') return undefined;
    return { id: typeof entry.payload?.session_id === 'string' ? entry.payload.session_id : undefined, cwd: typeof entry.payload?.cwd === 'string' ? entry.payload.cwd : undefined };
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/** Codex records the user turn as a response_item; scanning backwards keeps this quick for long transcripts. */
function lastCodexHumanPrompt(file: string): string | undefined {
  const CHUNK = 1 << 20;
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return undefined;
  }
  try {
    const size = fs.fstatSync(fd).size;
    let end = size;
    let carry = '';
    while (end > 0 && size - end < 16 * CHUNK) {
      const start = Math.max(0, end - CHUNK);
      const buf = Buffer.alloc(end - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const lines = (buf.toString('utf8') + carry).split('\n');
      carry = start > 0 ? lines.shift() ?? '' : '';
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const entry = JSON.parse(lines[i]);
          const payload = entry?.type === 'response_item' ? entry.payload : undefined;
          if (payload?.type !== 'message' || payload.role !== 'user') continue;
          const content = payload.content;
          if (typeof content === 'string' && content.trim()) return content;
          if (Array.isArray(content)) {
            const text = content.filter((part: any) => typeof part?.text === 'string').map((part: any) => part.text).join('\n');
            if (text.trim()) return text;
          }
        } catch {
          // Ignore a partial line or a malformed event and keep looking.
        }
      }
      end = start;
    }
  } finally {
    fs.closeSync(fd);
  }
  return undefined;
}

function sameWorkspace(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

function codexTranscriptFiles(root: string): string[] {
  const files: string[] = [];
  const dirs = [root];
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) dirs.push(file);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(file);
    }
  }
  return files;
}

// What each rollout file held when last read, so a repeated listing only stats the files
const codexMetaCache = new Map<string, { mtimeMs: number; size: number; meta?: CodexTranscriptMeta; label?: string }>();

function listCodexImportableSessions(cwd: string, bound: Set<string>): ImportableAgentSession[] {
  // The override keeps tests hermetic and also supports a deliberately relocated Codex home.
  const root = path.join(process.env.CODEPIT_CODEX_CONFIG_DIR || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  const candidates: ImportableAgentSession[] = [];
  const files = codexTranscriptFiles(root);
  for (const file of files) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    let cached = codexMetaCache.get(file);
    if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
      cached = { mtimeMs: stat.mtimeMs, size: stat.size, meta: readCodexTranscriptMeta(file) };
      codexMetaCache.set(file, cached);
    }
    const meta = cached.meta;
    if (!meta?.id || !isSafeImportedSessionId(meta.id) || bound.has(meta.id) || !meta.cwd || !sameWorkspace(meta.cwd, cwd)) continue;
    cached.label ??= importPreview(lastCodexHumanPrompt(file), 'Codex conversation');
    candidates.push({
      id: meta.id,
      agentId: 'codex',
      label: cached.label,
      updatedAt: stat.mtimeMs,
      transcriptPath: file,
    });
  }
  // Files that are gone do not stay cached
  if (codexMetaCache.size > files.length) {
    const present = new Set(files);
    for (const file of codexMetaCache.keys()) if (!present.has(file)) codexMetaCache.delete(file);
  }
  return candidates.sort((a, b) => b.updatedAt - a.updatedAt);
}

const isSlashCommand = (text: string) => text.trim().startsWith('/');

/** Claude's keywords due on this message; ultrathink is used up by it. */
function takeKeywords(s: AcpSession): string[] {
  if (s.agentId !== 'claude') return [];
  const keywords: string[] = [];
  if (s.ultrathinkNext) {
    keywords.push('ultrathink');
    s.ultrathinkNext = false;
  }
  if (s.ultracode) keywords.push('ultracode');
  return keywords;
}

/** Claude Code reads the keywords as bare words; outside quotes or code they take effect. */
function withKeywords(text: string, keywords: string[]): string {
  return keywords.length > 0 ? `${text}\n\n${keywords.join(' ')}` : text;
}

const claudeConfigDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

/** Claude Code's project folders for a cwd: it names them after the real path, so both are tried. */
function claudeProjectDirs(cwd: string): string[] {
  let real = cwd;
  try {
    real = fs.realpathSync(cwd);
  } catch {
    // folder gone; the recorded path is all there is
  }
  return [...new Set([real, cwd])].map((d) => path.join(claudeConfigDir(), 'projects', d.replace(/[^a-zA-Z0-9]/g, '-')));
}

/** Claude Code's folders of background command output for a cwd, those that exist: one per agent session. */
function claudeTaskDirs(cwd: string): string[] {
  let real = cwd;
  try {
    real = fs.realpathSync(cwd);
  } catch {
    // folder gone; the recorded path is all there is
  }
  let uid: number;
  try {
    uid = os.userInfo().uid;
  } catch {
    return [];
  }
  const root = path.join(process.env.CLAUDE_CODE_TMPDIR || '/tmp', `claude-${uid}`);
  const dirs: string[] = [];
  for (const d of new Set([real, cwd])) {
    const project = path.join(root, d.replace(/[^a-zA-Z0-9]/g, '-'));
    let sessions: string[];
    try {
      sessions = fs.readdirSync(project);
    } catch {
      continue;
    }
    for (const id of sessions) {
      const tasks = path.join(project, id, 'tasks');
      if (fs.existsSync(tasks)) dirs.push(tasks);
    }
  }
  return dirs;
}

/** Where Claude Code keeps a session's transcript (it may not exist before the first prompt). */
function claudeSessionTranscript(cwd: string, sessionId: string): string {
  const dirs = claudeProjectDirs(cwd);
  return dirs.map((d) => path.join(d, `${sessionId}.jsonl`)).find((f) => fs.existsSync(f)) ?? path.join(dirs[0], `${sessionId}.jsonl`);
}

/** The user's own text in a prompt CodePit sent: without the handoff history or attachment notes. */
function promptCore(text: string): string {
  const marker = '[Active User Request]\n';
  const at = text.lastIndexOf(marker);
  const own = at === -1 ? text : text.slice(at + marker.length);
  return own
    .split('\n')
    .filter((line) => !line.startsWith('[Attached '))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The last prompt a person sent in a Claude Code transcript, read from the end of the file. */
export function lastHumanPrompt(file: string): string | undefined {
  const CHUNK = 1 << 20;
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return undefined;
  }
  try {
    const size = fs.fstatSync(fd).size;
    let end = size;
    let carry = '';
    // Up to 16 MB back: a long turn can write a lot of tool output after its prompt
    while (end > 0 && size - end < 16 * CHUNK) {
      const start = Math.max(0, end - CHUNK);
      const buf = Buffer.alloc(end - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const lines = (buf.toString('utf8') + carry).split('\n');
      carry = start > 0 ? lines.shift() ?? '' : '';
      for (let i = lines.length - 1; i >= 0; i--) {
        let e: any;
        try {
          e = JSON.parse(lines[i]);
        } catch {
          continue;
        }
        if (e?.type !== 'user' || e.isMeta || e.isSidechain || e.message?.role !== 'user') continue;
        const content = e.message.content;
        const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
        if (blocks.some((b: any) => b?.type === 'tool_result')) continue;
        const text = blocks.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n');
        if (!text.trim() || /^(<task-notification|<command-|<local-command|\[Request interrupted)/.test(text.trim())) continue;
        return text;
      }
      end = start;
    }
  } finally {
    fs.closeSync(fd);
  }
  return undefined;
}

/**
 * Sessions from before CodePit kept agent sessions have no record of theirs. For Claude, find
 * it once: the recent transcript in this folder whose last prompt is the session's last message.
 */
export function adoptClaudeSession(s: AcpSession, excludeTurnId?: string): string | undefined {
  if (s.agentId !== 'claude' || s.skipClaudeAdoption || s.agentSessions?.length || s.agentResume) return undefined;
  const last = [...s.turns].reverse().find((t) => t.role === 'user' && t.id !== excludeTurnId && t.content?.trim());
  const want = last ? promptCore(last.content!).slice(0, 200) : '';
  if (want.length < 8) return undefined;
  for (const dir of claudeProjectDirs(s.cwd)) {
    let files: Array<{ file: string; mtime: number }>;
    try {
      files = fs
        .readdirSync(dir)
        .filter((f) => /^[0-9a-f-]{36}\.jsonl$/.test(f))
        .map((f) => ({ file: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }));
    } catch {
      continue;
    }
    for (const { file } of files.sort((a, b) => b.mtime - a.mtime).slice(0, 8)) {
      const prompt = lastHumanPrompt(file);
      if (prompt && promptCore(prompt).includes(want)) return path.basename(file, '.jsonl');
    }
  }
  return undefined;
}

/** The text of the latest agent reply, where a limit notice would be. */
/**
 * A session's last reply was a usage-limit notice, for sessions that stopped on one before
 * CodePit kept limitHit. The error form ("⚠️ Agent error: Internal error: You've hit …") counts too.
 */
function limitHitInLastTurn(s: AcpSession): LimitHit | null {
  const last = s.turns[s.turns.length - 1];
  if (!last || last.role !== 'agent') return null;
  const text = (last.content || '').replace(/^\s*⚠️\s*(?:(?:Agent|Internal) error:\s*)*/i, '');
  const hit = limitNoticeInText(text, last.timestamp);
  return hit ? { window: hit.window, message: hit.message, at: last.timestamp, ...(hit.resetsAt ? { resetsAt: hit.resetsAt } : {}) } : null;
}

function lastAgentText(s: AcpSession): string | undefined {
  for (let i = s.turns.length - 1; i >= 0; i--) {
    const t = s.turns[i];
    if (t.role === 'agent') return t.content;
    if (t.role === 'user') return undefined;
  }
  return undefined;
}

/** Claude's limits are the ones its rate-limit events and /usage describe. */
function isClaudeSession(s: AcpSession): boolean {
  return s.agentId === 'claude' || getAgent(s.agentId)?.provider === 'anthropic';
}
