#!/usr/bin/env node
/**
 * A scripted ACP agent for scripts/test-effort.ts. It advertises model and effort
 * config options the way Claude's adapter does (a "default" effort row, levels per
 * model, none on the small model) and answers every prompt with its process id,
 * its current model and effort, and how many prompts it has seen, so a test can
 * tell whether a change kept the process and its conversation. It also takes
 * `_session/steering`: a "slow-turn" prompt waits for a steered message and answers it.
 * With EFFORT_TEST_STATE_DIR set it keeps each session in a file there and offers
 * session/resume, so a new process can continue it; EFFORT_TEST_NO_STEER=1 turns steering off.
 * Like Codex, set_config_option refuses a model it does not list, but a `model` in the
 * EFFORT_TEST_CONFIG JSON (read at launch, as Codex reads CODEX_CONFIG) runs whatever it names.
 */
import * as acp from '@agentclientprotocol/sdk';
import { Readable, Writable } from 'node:stream';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const STATE_DIR = process.env.EFFORT_TEST_STATE_DIR;
const NO_STEER = process.env.EFFORT_TEST_NO_STEER === '1';
const LAUNCH_MODEL: string | undefined = (() => {
  try {
    return JSON.parse(process.env.EFFORT_TEST_CONFIG || '{}').model;
  } catch {
    return undefined;
  }
})();

const EFFORTS: Record<string, string[]> = {
  big: ['low', 'medium', 'high', 'xhigh', 'max'],
  'big[1m]': ['low', 'medium', 'high', 'xhigh', 'max'],
  small: [],
};

interface State {
  model: string;
  effort: string;
  mode: string;
  fast: boolean;
  prompts: string[];
  resumed?: boolean;
}

const stateFile = (id: string) => path.join(STATE_DIR!, `${id}.json`);

function persist(id: string, s: State): void {
  if (STATE_DIR) fs.writeFileSync(stateFile(id), JSON.stringify({ ...s, resumed: undefined }));
}

const MODES = [
  { value: 'default', name: 'Manual', description: 'Always ask', _meta: { kind: 'standard' } },
  { value: 'acceptEdits', name: 'Accept edits', description: 'Accept file edits', _meta: { kind: 'standard' } },
  { value: 'bypassPermissions', name: 'Bypass permissions', description: 'Accept everything', _meta: { kind: 'full_access' } },
];

const sessions = new Map<string, State>();
// A running "slow-turn" prompt per session, waiting for a steered message (or a cancel)
const steerWaiters = new Map<string, (text: string) => void>();
const cancelled = new Set<string>();

function configOptions(s: State) {
  const options: any[] = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: s.model,
      options: [
        { value: 'default', name: 'Default (recommended)' },
        { value: 'big', name: 'Big', description: 'The capable one' },
        { value: 'big[1m]', name: 'Big (1M context)', description: 'Big with a 1M window' },
        { value: 'small', name: 'Small', description: 'No effort setting' },
        // Like Codex: a launch model it does not list is shown as the current one
        ...(s.model in EFFORTS ? [] : [{ value: s.model, name: s.model }]),
      ],
    },
  ];
  options.unshift({ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: s.mode, options: MODES });
  // Like Claude, fast mode only on the models that offer it
  if (s.model.startsWith('big')) {
    options.push({
      id: 'fast',
      name: 'Fast mode',
      description: 'Faster responses',
      category: 'model_config',
      type: 'select',
      currentValue: s.fast ? 'on' : 'off',
      options: [
        { value: 'on', name: 'On' },
        { value: 'off', name: 'Off' },
      ],
    });
  }
  const levels = EFFORTS[s.model] ?? [];
  if (levels.length > 0) {
    options.push({
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: s.effort,
      options: [{ value: 'default', name: 'Default' }, ...levels.map((l) => ({ value: l, name: l }))],
    });
  }
  return options;
}

async function main() {
  const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>);
  acp
    .agent({ name: 'effort-test-agent' })
    .onRequest('initialize', () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: { loadSession: false, ...(STATE_DIR ? { sessionCapabilities: { resume: {} } } : {}) },
      _meta: NO_STEER ? {} : { steering: { supported: true } },
    }))
    .onRequest('session/resume', (ctx: any) => {
      const { sessionId } = ctx.params;
      if (!STATE_DIR || !fs.existsSync(stateFile(sessionId))) throw acp.RequestError.resourceNotFound(sessionId);
      const saved = JSON.parse(fs.readFileSync(stateFile(sessionId), 'utf8')) as State;
      // Like both real adapters: the conversation comes back, the approval mode and fast mode do not
      const s: State = { ...saved, ...(LAUNCH_MODEL ? { model: LAUNCH_MODEL } : {}), mode: 'default', fast: false, resumed: true };
      sessions.set(sessionId, s);
      return { configOptions: configOptions(s) };
    })
    .onRequest('_session/steering', { parse: (p: unknown) => p as any }, (ctx: any) => {
      const { sessionId, prompt } = ctx.params;
      const waiter = steerWaiters.get(sessionId);
      if (!waiter) return { outcome: 'promptRequired', reason: 'noRunningTurn' };
      steerWaiters.delete(sessionId);
      waiter((prompt as any[]).map((b) => b.text || '').join('\n'));
      return { outcome: 'injected' };
    })
    .onRequest('session/new', (ctx: any) => {
      const sessionId = crypto.randomUUID();
      const s: State = { model: LAUNCH_MODEL || 'big', effort: 'default', mode: 'default', fast: false, prompts: [] };
      sessions.set(sessionId, s);
      // Like Claude: the command list (skills included, plugin ones prefixed) follows the new session
      setTimeout(() => {
        void ctx.client.notify(acp.methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'review', description: 'Review the changes', input: { hint: '[pr-number]' } },
              { name: 'unstract:review-deep', description: 'Run the standard review', input: null },
            ],
          },
        });
      }, 50);
      return { sessionId, configOptions: configOptions(s) };
    })
    .onRequest('session/set_config_option', (ctx: any) => {
      const { sessionId, configId, value } = ctx.params;
      const s = sessions.get(sessionId);
      if (!s) throw acp.RequestError.invalidParams();
      if (configId === 'model') {
        if (!(value in EFFORTS)) throw acp.RequestError.invalidParams();
        s.model = value;
        if (!EFFORTS[value].includes(s.effort)) s.effort = 'default';
      } else if (configId === 'mode') {
        if (!MODES.some((m) => m.value === value)) throw acp.RequestError.invalidParams();
        s.mode = value;
      } else if (configId === 'fast') {
        if (value !== 'on' && value !== 'off') throw acp.RequestError.invalidParams();
        s.fast = value === 'on';
      } else if (configId === 'effort') {
        if (value !== 'default' && !(EFFORTS[s.model] ?? []).includes(value)) throw acp.RequestError.invalidParams();
        s.effort = value;
      } else {
        throw acp.RequestError.invalidParams();
      }
      persist(sessionId, s);
      return { configOptions: configOptions(s) };
    })
    .onRequest('session/prompt', async (ctx: any) => {
      const { sessionId, prompt } = ctx.params;
      const s = sessions.get(sessionId)!;
      const text = (prompt as any[]).map((b) => b.text || '').join('\n');
      s.prompts.push(text);
      persist(sessionId, s);
      // Like the real adapters, a slow turn takes a steered message from the moment it starts
      const steeredMessage = text.includes('slow-turn')
        ? new Promise<string>((resolve) => {
            steerWaiters.set(sessionId, resolve);
            setTimeout(() => resolve(''), 5_000);
          })
        : null;
      const send = (update: Record<string, unknown>) => ctx.client.notify(acp.methods.client.session.update, { sessionId, update });
      // Like Claude stopping on a usage limit: "hit-limit:<reset ms>" is the 5-hour one, with
      // its rate-limit event; "hit-weekly[:<reset ms>]" the weekly one, with no event; "hit-credits"
      // a limit that never resets on its own
      const limit = /hit-limit:(\d+)/.exec(text);
      if (limit) {
        await send({ sessionUpdate: 'usage_update', used: 1000, size: 200_000, _meta: { '_claude/rateLimit': { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Number(limit[1]) } } });
        throw acp.RequestError.internalError(undefined, "You've hit your session limit · resets 3:40pm (UTC)");
      }
      const weekly = /hit-weekly(?::(\d+))?/.exec(text);
      if (weekly) {
        const reset = weekly[1] ? new Date(Number(weekly[1])) : null;
        // Claude's own form, e.g. "Oct 18 at 3:30pm (Asia/Calcutta)"
        const when = reset
          ? `${reset.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} ${reset.getUTCDate()} at ${reset.getUTCHours() % 12 || 12}:${String(reset.getUTCMinutes()).padStart(2, '0')}${reset.getUTCHours() < 12 ? 'am' : 'pm'} (UTC)`
          : 'Oct 9, 10am (UTC)';
        throw acp.RequestError.internalError(undefined, `You've hit your weekly limit · resets ${when}`);
      }
      // Claude's error when its login has run out
      if (text.includes('hit-auth')) throw acp.RequestError.internalError(undefined, 'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again');
      if (text.includes('hit-credits')) throw acp.RequestError.internalError(undefined, "You're out of usage credits · purchase more to continue");
      // A limit notice as the reply of a turn that ends normally ("say-limit:<notice>"), or in a
      // turn the agent starts by itself a moment later ("later-limit:<notice>")
      const said = /say-limit:(.+)$/s.exec(text);
      if (said) {
        await send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: said[1] } });
        return { stopReason: 'end_turn' };
      }
      // A reply the agent gives on its own after this turn, as Claude does to a message from
      // another session: its text, then after <ms> the result's usage, which names its origin
      const own = /own-turn:(\d+)/.exec(text);
      if (own) {
        setTimeout(() => {
          void send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answering on my own' } });
        }, 200);
        setTimeout(() => {
          void send({ sessionUpdate: 'usage_update', used: 2000, size: 200_000, cost: { amount: 0.01, currency: 'USD' }, _meta: { '_claude/origin': { kind: 'peer' } } });
        }, Number(own[1]));
        return { stopReason: 'end_turn' };
      }
      const later = /later-limit:(.+)$/s.exec(text);
      if (later) {
        setTimeout(() => {
          void send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: later[1] } });
        }, 200);
        await send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'started a background task' } });
        return { stopReason: 'end_turn' };
      }
      await send({
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: `pid=${process.pid} model=${s.model} effort=${s.effort} mode=${s.mode} fast=${s.fast} seen=${s.prompts.length} resumed=${Boolean(s.resumed)} history=${text.includes('[Prior Conversation Context')} first=${s.prompts[0]} keywords=${(text.match(/\bultra(?:think|code)\b/g) || ['none']).join(',')}`,
        },
      });
      await send({ sessionUpdate: 'usage_update', used: 1000 * s.prompts.length, size: s.model.endsWith('[1m]') ? 1_000_000 : 200_000 });
      // A turn too far along to take a message: steering is refused as if it had ended
      if (text.includes('slow-refuse')) await new Promise((r) => setTimeout(r, 600));
      if (steeredMessage) {
        const steered = await steeredMessage;
        steerWaiters.delete(sessionId);
        if (cancelled.delete(sessionId)) return { stopReason: 'cancelled' };
        await send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: steered ? `steered: ${steered}` : 'no steer' } });
      }
      // Like Claude reporting a finished background task: a reply with no prompt behind it
      if (text.includes('report-later')) {
        setTimeout(() => {
          void send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'background report' } });
        }, 100);
      }
      return { stopReason: 'end_turn' };
    })
    // A cancel ends a waiting slow turn at once, as Claude does
    .onNotification('session/cancel', (ctx: any) => {
      const waiter = steerWaiters.get(ctx.params?.sessionId);
      if (!waiter) return;
      cancelled.add(ctx.params.sessionId);
      steerWaiters.delete(ctx.params.sessionId);
      waiter('');
    })
    .connect(stream);
}

main().catch((err) => {
  console.error('[effort-test-agent] Fatal error:', err);
  process.exit(1);
});
