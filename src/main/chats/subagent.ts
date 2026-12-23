import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type {
  AgentRef,
  Chat,
  ChatEvent,
  ChatMessage,
  McpToolInfo,
  SubAgent,
  ToolStep,
} from "@shared/types";
import { approvals } from "../assistant/approval";
import { READ_ONLY_TOOLS } from "../assistant/planMode";
import type { McpToolResult } from "../mcp/manager";
import type {
  GenerateInput,
  GenerateOptions,
  HistoryMessage,
  ToolBridge,
} from "../llm/types";
import { toolResultToText } from "../llm/types";
import {
  appendText,
  appendThinking,
  finalText,
  finishTool,
  replyForModel,
  roundsForModel,
  textOf,
  toolPart,
} from "./parts";
import { changedFiles } from "../assistant/fileChanges";
import { chatStore } from "./store";
import { keepToolImages } from "./toolImages";
import { readJson, writeJson } from "../jsonFile";
import { userDataPath } from "../paths";

/**
 * Sub-agents, like Claude Code's: the model starts one with agent_run to do a
 * task in its own conversation (a fresh context, any model, the chat's
 * tools), waits for its answer or lets it run in the background, keeps
 * talking to it with agent_message and stops it with agent_stop. Each one is
 * kept with the chat (Chat.agents) and streams to the side panel. A
 * background agent's answer comes back as a message: into the running reply
 * before its next step, or as a new turn once the chat is idle.
 */

export const AGENT_RUN = "agent_run";
export const AGENT_MESSAGE = "agent_message";
export const AGENT_STOP = "agent_stop";
export const AGENT_TOOLS = [AGENT_RUN, AGENT_MESSAGE, AGENT_STOP];

/** Tools a sub-agent never gets. */
const NEVER = new Set([
  ...AGENT_TOOLS,
  "session_start",
  "session_message",
  "session_stop",
  "ask_user",
  "routine_create",
  "routine_update",
  "run_code",
]);

const SYSTEM =
  "Another assistant gave you this task and sees only what you write after your last tool call, not your tool calls or earlier text: finish with everything it needs (what you did, findings, file paths, sources, what you could not do). It may send you follow-ups.";

export function agentTools(models: string[]): McpToolInfo[] {
  const list =
    models.length && models.length <= 40
      ? ` One of: ${models.join(", ")}.`
      : "";
  return [
    {
      name: AGENT_RUN,
      server: "Llama Run",
      description:
        "Start a sub-agent: a separate conversation that does a task with this chat's tools (not sub-agents or asking the user) and a fresh context (it doesn't see this chat). Waits for its answer, unless background is true: then it returns at once, works while you carry on, and its answer arrives as a message. Several calls at once run in parallel. Keep its id to continue it with agent_message.",
      inputSchema: {
        type: "object",
        properties: {
          task: {
            type: "string",
            description:
              "The whole task: what to do, where, and what to report back.",
          },
          name: {
            type: "string",
            description: "A few words the user will see it by.",
          },
          model: {
            type: "string",
            description: `Model id. Defaults to this chat's model.${list}`,
          },
          background: {
            type: "boolean",
            description: "Return at once; the answer arrives as a message.",
          },
          read_only: {
            type: "boolean",
            description:
              "Only reading and looking things up. Always on in plan mode.",
          },
        },
        required: ["task"],
      },
    },
    {
      name: AGENT_MESSAGE,
      server: "Llama Run",
      description:
        "Send a sub-agent a follow-up, correction or new task; it keeps everything it has done so far. If it's still working it reads the message before its next step; otherwise it answers (waits for it unless background is true).",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "The id agent_run gave." },
          message: { type: "string" },
          background: {
            type: "boolean",
            description: "Return at once; the answer arrives as a message.",
          },
        },
        required: ["id", "message"],
      },
    },
    {
      name: AGENT_STOP,
      server: "Llama Run",
      description: "Stop a sub-agent that is working.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    },
  ];
}

/** The tools a sub-agent gets from the chat's: all of them, or only the read-only ones; never the NEVER ones. */
export function childTools(
  tools: McpToolInfo[],
  readOnly: boolean,
): McpToolInfo[] {
  return tools.filter(
    (t) =>
      !NEVER.has(t.name) && (!readOnly || READ_ONLY_TOOLS.includes(t.name)),
  );
}

/** What a call needs from the chat it was made in. */
export interface AgentContext {
  chatId: string;
  /** The main reply making the call. */
  parentMessageId: string;
  /** The chat's tools, without the agent tools. */
  bridge: ToolBridge | undefined;
  /** The chat's model: a sub-agent's unless the call names another. */
  model: string;
  /** The main reply's: stopping it stops the sub-agents it is waiting for. */
  signal?: AbortSignal;
  /** Plan mode: sub-agents only read. */
  readOnly: boolean;
  generate: (input: GenerateInput, opts: GenerateOptions) => Promise<string>;
  /** What a model's requests carry (context size, vision, thinking). */
  optionsFor: (model: string) => Promise<Partial<GenerateOptions>>;
  /** Model ids the user has, to check a named one. */
  models: string[];
  /** What the calling turn may do: the turn a background answer starts keeps to it. */
  limits?: TurnLimits;
}

/** What the turn that started a sub-agent or sub-session may do; the turns its answers start keep to it. */
export interface TurnLimits {
  /** The user typed it: it gets the shell and web tools. */
  typed: boolean;
  /** A routine's run: no computer use, and no new routines. */
  routine?: boolean;
  /** From a messaging app: no computer use. */
  remote?: boolean;
}

/** A finished background agent's answer (or a sub-session's, or a parent chat's message), waiting to go into a chat. */
export interface AgentNote {
  agent: AgentRef;
  text: string;
  /** The limits of the turn it came from (a turn it starts keeps to them). */
  limits?: TurnLimits;
}

interface Outcome {
  text: string;
  isError: boolean;
  steps: ToolStep[];
}

const plain = (text: string, isError = false): McpToolResult => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError } : {}),
});
const label = (a: SubAgent): string => `sub-agent ${a.id} ("${a.name}")`;

function nameOf(name: unknown, task: string): string {
  const given =
    typeof name === "string" ? name.replace(/\s+/g, " ").trim() : "";
  if (given) return given.slice(0, 48);
  const words = task
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .slice(0, 5)
    .join(" ");
  return words.length > 48 ? `${words.slice(0, 47)}…` : words;
}

/** What the sub-agent's model reads of its earlier turns: its replies with their tool results, as in the main chat. */
function historyOf(messages: ChatMessage[]): HistoryMessage[] {
  const out: HistoryMessage[] = [];
  for (const m of messages) {
    if (m.role === "user") out.push({ role: "user", content: m.content });
    else {
      const text = replyForModel(m, true);
      const rounds = roundsForModel(m, true);
      if (text.trim() || rounds) out.push({ role: "assistant", content: text, ...(rounds ? { rounds } : {}) });
    }
  }
  return out;
}

const stepHint = (
  args: Record<string, unknown> | undefined,
): string | undefined => {
  const value = Object.values(args ?? {}).find(
    (v) => typeof v === "string" && v.trim(),
  ) as string | undefined;
  return value ? value.replace(/\s+/g, " ").trim().slice(0, 60) : undefined;
};

/** Background answers not yet back in their chat: kept on disk, so one waiting for the user's next message outlives a quit. */
const inboxFile = (): string => userDataPath("agent-answers.json");

export class Agents extends EventEmitter<{
  event: [ChatEvent];
  finished: [chatId: string];
  /** A background agent stopped working and none is left in its chat. */
  idle: [chatId: string];
}> {
  /** Working agents, by `<chat>/<agent>`. */
  private controllers = new Map<string, AbortController>();
  /** Messages for working agents, read before their next step. */
  private steers = new Map<string, string[]>();
  /** Background answers not yet back in the main conversation, by chat (read from disk on first use). */
  private held?: Map<string, AgentNote[]>;

  private get inbox(): Map<string, AgentNote[]> {
    // Answers for chats deleted since are dropped.
    this.held ??= new Map(
      Object.entries(
        readJson<Record<string, AgentNote[]>>(inboxFile(), {}),
      ).filter(
        ([chatId, notes]) =>
          Array.isArray(notes) && notes.length > 0 && !!chatStore.get(chatId),
      ),
    );
    return this.held;
  }

  /** A chat's waiting answers, saved to disk as they change. */
  private setNotes(chatId: string, notes: AgentNote[]): void {
    if (notes.length) this.inbox.set(chatId, notes);
    else if (!this.inbox.delete(chatId)) return;
    writeJson(inboxFile(), Object.fromEntries(this.inbox));
  }

  call(
    name: string,
    args: Record<string, unknown>,
    ctx: AgentContext,
  ): Promise<McpToolResult> {
    if (name === AGENT_RUN) return this.run(args, ctx);
    if (name === AGENT_MESSAGE) return this.message(args, ctx);
    if (name === AGENT_STOP) {
      const id = String(args.id ?? "");
      const agent = chatStore.get(ctx.chatId)?.agents?.find((a) => a.id === id);
      if (!agent)
        return Promise.resolve(
          plain(`No sub-agent "${id}" in this chat.`, true),
        );
      return Promise.resolve(
        plain(
          this.stop(ctx.chatId, id)
            ? `Stopped ${label(agent)}.`
            : `${label(agent)} wasn't working.`,
        ),
      );
    }
    return Promise.resolve(plain(`${name} is not an agent tool.`, true));
  }

  /** Stops one agent; false when it wasn't working. */
  stop(chatId: string, agentId: string): boolean {
    const controller = this.controllers.get(`${chatId}/${agentId}`);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  /**
   * Stops every working agent of a chat, background ones too (the computer-use stop, which a
   * reply's own Stop doesn't do); answers already back stay to go into the chat. How many stopped.
   */
  stopWorking(chatId: string): number {
    let stopped = 0;
    for (const [key, controller] of this.controllers)
      if (key.startsWith(`${chatId}/`) && !controller.signal.aborted) {
        controller.abort();
        stopped++;
      }
    return stopped;
  }

  /** Stops every agent of a chat (it's being deleted). */
  stopAll(chatId: string): void {
    this.stopWorking(chatId);
    this.setNotes(chatId, []);
  }

  /** Background answers for the main conversation, taken (each goes back once). */
  takeNotes(chatId: string, max = Infinity): AgentNote[] {
    const notes = this.inbox.get(chatId) ?? [];
    if (!notes.length) return [];
    const taken = notes.slice(0, max);
    this.setNotes(chatId, notes.slice(taken.length));
    return taken;
  }

  /** A message for a chat from another (a sub-session's answer, a parent's request): it goes in like a background answer. */
  note(chatId: string, note: AgentNote): void {
    this.setNotes(chatId, [...(this.inbox.get(chatId) ?? []), note]);
    this.emit("finished", chatId);
  }

  /** Puts an answer back at the front (it couldn't be sent just now). */
  putBack(chatId: string, note: AgentNote): void {
    this.setNotes(chatId, [note, ...(this.inbox.get(chatId) ?? [])]);
  }

  /** Sub-agents working now, across chats. */
  working(): number {
    return this.controllers.size
  }

  hasNotes(chatId: string): boolean {
    return Boolean(this.inbox.get(chatId)?.length);
  }

  private async run(
    args: Record<string, unknown>,
    ctx: AgentContext,
  ): Promise<McpToolResult> {
    const task = typeof args.task === "string" ? args.task.trim() : "";
    if (!task) return plain("task is required", true);
    const model =
      typeof args.model === "string" && args.model.trim()
        ? args.model.trim()
        : ctx.model;
    if (
      model !== ctx.model &&
      ctx.models.length &&
      !ctx.models.includes(model)
    ) {
      return plain(
        `There's no model "${model}". Models: ${ctx.models.join(", ")}.`,
        true,
      );
    }
    const chat = chatStore.get(ctx.chatId);
    if (!chat) return plain("This chat is gone.", true);
    let id = randomBytes(3).toString("hex");
    while (chat.agents?.some((a) => a.id === id))
      id = randomBytes(3).toString("hex");
    const now = Date.now();
    const background = args.background === true;
    const agent: SubAgent = {
      id,
      name: nameOf(args.name, task),
      model,
      ...(ctx.readOnly || args.read_only === true ? { readOnly: true } : {}),
      ...(background ? { background } : {}),
      status: "running",
      messages: [],
      parentMessageId: ctx.parentMessageId,
      createdAt: now,
      updatedAt: now,
    };
    chat.agents = [...(chat.agents ?? []), agent];
    return this.answer(chat, agent, task, ctx, background);
  }

  private async message(
    args: Record<string, unknown>,
    ctx: AgentContext,
  ): Promise<McpToolResult> {
    const id = String(args.id ?? "").trim();
    const text = typeof args.message === "string" ? args.message.trim() : "";
    if (!text) return plain("message is required", true);
    const chat = chatStore.get(ctx.chatId);
    const agent = chat?.agents?.find((a) => a.id === id);
    if (!chat || !agent) {
      const ids = chat?.agents?.map((a) => `${a.id} (${a.name})`).join(", ");
      return plain(
        `No sub-agent "${id}" in this chat.${ids ? ` Sub-agents: ${ids}.` : ""}`,
        true,
      );
    }
    const key = `${chat.id}/${agent.id}`;
    if (this.controllers.has(key)) {
      this.steers.set(key, [...(this.steers.get(key) ?? []), text]);
      return plain(
        `Sent to ${label(agent)}: it reads it before its next step.`,
      );
    }
    if (ctx.readOnly) agent.readOnly = true;
    return this.answer(chat, agent, text, ctx, args.background === true);
  }

  /** Runs a turn: waits for it, or starts it in the background and says so. */
  private async answer(
    chat: Chat,
    agent: SubAgent,
    text: string,
    ctx: AgentContext,
    background: boolean,
  ): Promise<McpToolResult> {
    const turn = this.turn(chat, agent, text, ctx, background);
    if (background) {
      void turn.then((outcome) =>
        this.deliver(chat, agent, outcome, ctx.limits),
      );
      return {
        ...plain(
          `Started ${label(agent)} in the background. Its answer arrives as a message when it finishes; agent_message sends it more, agent_stop stops it.`,
        ),
        agent: agent.id,
      };
    }
    const outcome = await turn;
    const calls = outcome.steps.length;
    const head = `${label(agent)}, ${calls} tool call${calls === 1 ? "" : "s"}`;
    return {
      content: [
        {
          type: "text",
          text: outcome.isError
            ? `${head}: ${outcome.text}`
            : `${head}:\n${outcome.text}`,
        },
      ],
      ...(outcome.isError ? { isError: true } : {}),
      steps: outcome.steps,
      agent: agent.id,
    };
  }

  private deliver(
    chat: Chat,
    agent: SubAgent,
    outcome: Outcome,
    limits?: TurnLimits,
  ): void {
    if (!chatStore.get(chat.id)) return;
    const verb =
      agent.status === "stopped"
        ? "was stopped"
        : outcome.isError
          ? "failed"
          : "finished";
    const text = `[${label(agent)} ${verb}]\n${outcome.text}`;
    this.setNotes(chat.id, [
      ...(this.inbox.get(chat.id) ?? []),
      { agent: { id: agent.id, name: agent.name }, text, limits },
    ]);
    this.emit("finished", chat.id);
  }

  private async turn(
    chat: Chat,
    agent: SubAgent,
    text: string,
    ctx: AgentContext,
    background: boolean,
  ): Promise<Outcome> {
    const key = `${chat.id}/${agent.id}`;
    const controller = new AbortController();
    this.controllers.set(key, controller);
    // One the reply waits for stops with it; a background one has its own stop button.
    const parentStopped = (): void => controller.abort();
    if (!background) {
      // Stopped before it got here (a slow hook, say): it starts stopped.
      if (ctx.signal?.aborted) controller.abort();
      else ctx.signal?.addEventListener("abort", parentStopped);
    }

    const history = historyOf(agent.messages);
    const user: ChatMessage = {
      id: randomUUID(),
      role: "user",
      content: text,
      status: "done",
      createdAt: Date.now(),
    };
    const reply: ChatMessage = {
      id: randomUUID(),
      role: "assistant",
      content: "",
      status: "streaming",
      model: agent.model,
      parts: [],
      createdAt: Date.now(),
    };
    const parts = reply.parts!;
    agent.messages.push(user, reply);
    agent.status = "running";
    if (background) agent.background = true;
    else delete agent.background;
    agent.updatedAt = Date.now();
    this.changed(chat, agent, [user, reply]);

    // Text streams to the panel a few times a second; tool calls show at once.
    let timer: ReturnType<typeof setTimeout> | null = null;
    const now = (): void => {
      if (timer) clearTimeout(timer);
      timer = null;
      this.changed(chat, agent, [reply]);
    };
    const later = (): void => {
      timer ??= setTimeout(now, 150);
    };

    const steps: ToolStep[] = [];
    // Working for a routine, maybe after its run ended: its tools ask in the chat, and nobody is there to answer.
    const unwatched = Boolean(ctx.limits?.routine);
    if (unwatched) approvals.unattended.add(chat.id);
    try {
      if (controller.signal.aborted) throw new Error("Stopped");
      const tools = ctx.bridge
        ? childTools(ctx.bridge.tools, Boolean(agent.readOnly))
        : [];
      const allowed = new Set(tools.map((t) => t.name));
      const bridge: ToolBridge | undefined =
        ctx.bridge && tools.length
          ? {
              tools,
              sequential: ctx.bridge.sequential,
              call: (tool, a) =>
                allowed.has(tool)
                  ? // Its own stop signal: stopping it cancels its tool call and any approval it waits for.
                    // In the background its edits go in its own change list, with their own Undo; one the
                    // reply waits for is part of that reply, and its Undo covers both.
                    ctx.bridge!.call(tool, a, {
                      signal: controller.signal,
                      ...(background ? { changes: reply.id } : {}),
                    })
                  : Promise.resolve(
                      plain(
                        `${tool} is not available to this sub-agent.`,
                        true,
                      ),
                    ),
            }
          : undefined;
      const options = await ctx.optionsFor(agent.model).catch(() => ({}));
      const answer = await ctx.generate(
        [...history, { role: "user", content: text }],
        {
          ...options,
          model: agent.model,
          signal: controller.signal,
          tools: bridge,
          system: SYSTEM,
          onToken: (t) => {
            appendText(parts, t);
            later();
          },
          onThinking: (t) => {
            appendThinking(parts, t);
            later();
          },
          onTool: (call) => {
            parts.push(toolPart(call.id, call.name, call.server, call.args));
            steps.push({
              name: call.name,
              status: "done",
              hint: stepHint(call.args),
            });
            now();
          },
          onToolResult: (id, result, error) => {
            const part = parts.find((p) => p.type === "tool" && p.id === id);
            if (part?.type !== "tool") return;
            finishTool(part, result, error);
            // An agent of a chat kept off disk keeps its images off disk too.
            const images = chat.ephemeral ? [] : keepToolImages(result);
            if (images.length) part.images = images;
            const step =
              steps[parts.filter((p) => p.type === "tool").indexOf(part)];
            if (step) step.status = part.status === "error" ? "error" : "done";
            now();
          },
          steer: () => {
            const notes = this.steers.get(key);
            if (!notes?.length) return undefined;
            this.steers.delete(key);
            for (const note of notes) parts.push({ type: "steer", text: note });
            now();
            return notes.join("\n\n");
          },
        },
      );
      reply.content = textOf(parts) || answer.trim();
      if (controller.signal.aborted) {
        reply.status = "cancelled";
        reply.note = "Stopped";
        agent.status = "stopped";
        return {
          text: finalText(parts) || reply.content || "(stopped before it answered)",
          isError: true,
          steps,
        };
      }
      reply.status = "done";
      agent.status = "done";
      return {
        // Its last message (its summary), not the narration between tool calls.
        text: finalText(parts) || reply.content || "(the sub-agent gave no answer)",
        isError: false,
        steps,
      };
    } catch (err) {
      reply.content = textOf(parts);
      if (controller.signal.aborted) {
        reply.status = "cancelled";
        reply.note = "Stopped";
        agent.status = "stopped";
        return {
          text: finalText(parts) || reply.content || "(stopped before it answered)",
          isError: true,
          steps,
        };
      }
      reply.status = "error";
      reply.error = (err as Error)?.message ?? String(err);
      agent.status = "error";
      return { text: reply.error, isError: true, steps };
    } finally {
      if (unwatched) approvals.unattended.delete(chat.id);
      if (timer) clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", parentStopped);
      this.controllers.delete(key);
      const late = this.steers.get(key);
      this.steers.delete(key);
      if (background) {
        const files = changedFiles(chat.id, reply.id);
        if (files.length) reply.changedFiles = files;
        if (![...this.controllers.keys()].some((k) => k.startsWith(`${chat.id}/`))) this.emit("idle", chat.id);
      }
      agent.updatedAt = Date.now();
      this.changed(chat, agent, [reply]);
      const current = this.persist(chat, agent, ctx.parentMessageId);
      // A message that arrived as it finished goes into its next turn, unless it was stopped or its chat deleted.
      if (late?.length && current && !controller.signal.aborted) {
        void this.turn(current, agent, late.join("\n\n"), ctx, true).then(
          (outcome) => this.deliver(current, agent, outcome, ctx.limits),
        );
      }
    }
  }

  /**
   * Saves the agent into its chat as the chat is now (sync may have put a
   * newer copy in place while it worked), and shows its file changes on the
   * reply that asked, once that reply has finished. Null when the chat is gone.
   */
  private persist(chat: Chat, agent: SubAgent, replyId: string): Chat | null {
    const current = chatStore.get(chat.id);
    if (!current) return null;
    if (current !== chat) {
      const list = current.agents ?? [];
      current.agents = list.some((a) => a.id === agent.id)
        ? list.map((a) => (a.id === agent.id ? agent : a))
        : [...list, agent];
    }
    // Its edits are recorded under the reply that asked (Changes, Undo); a running reply collects them when it ends.
    const reply = current.messages.find((m) => m.id === replyId);
    if (reply && reply.status !== "streaming") {
      const files = changedFiles(current.id, reply.id);
      if (files.length && files.join("\n") !== (reply.changedFiles ?? []).join("\n")) {
        reply.changedFiles = files;
        this.emit("event", {
          type: "update",
          chatId: current.id,
          message: { ...reply },
        });
      }
    }
    chatStore.save(current, false);
    return current;
  }

  /** Shows changed messages of a sub-agent's transcript (its Undo, say) in the panel. */
  shown(chat: Chat, agent: SubAgent, messages: ChatMessage[]): void {
    this.changed(chat, agent, messages);
  }

  private changed(chat: Chat, agent: SubAgent, messages: ChatMessage[]): void {
    const { messages: _all, ...meta } = agent;
    this.emit("event", {
      type: "agent",
      chatId: chat.id,
      agent: meta,
      messages,
    });
  }
}

export const agents = new Agents();

/** For logs and tests: a result's text. */
export const answerText = (r: McpToolResult): string =>
  toolResultToText(r, Number.MAX_SAFE_INTEGER);
