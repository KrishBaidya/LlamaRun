import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Chat, ChatEvent, McpToolInfo } from "../src/shared/types";
import type {
  GenerateInput,
  GenerateOptions,
  HistoryMessage,
  ToolBridge,
} from "../src/main/llm/types";

const userData = mkdtempSync(join(tmpdir(), "llamarun-subagent-"));
vi.mock("electron", () => ({
  app: {
    getPath: () => userData,
    isPackaged: false,
    getAppPath: () => ".",
    getVersion: () => "0",
  },
  nativeImage: { createFromBuffer: () => ({ isEmpty: () => true }) },
}));

const { agents, agentTools, childTools, answerText } =
  await import("../src/main/chats/subagent");
const { chatStore } = await import("../src/main/chats/store");
const { allowedTools } = await import("../src/main/assistant/planMode");
const { recordChange } = await import("../src/main/assistant/fileChanges");

afterAll(() => rmSync(userData, { recursive: true, force: true }));

const tool = (name: string): McpToolInfo => ({
  name,
  server: "Llama Run",
  description: "",
  inputSchema: {},
});
const parentTools = [
  "read_file",
  "file_grep",
  "write_file",
  "run_command",
  "agent_run",
  "agent_message",
  "ask_user",
  "mcp_thing",
].map(tool);
const bridge: ToolBridge = {
  tools: parentTools,
  call: vi.fn(async (name: string) => ({
    content: [{ type: "text", text: `${name} ok` }],
  })),
};

let chatSeq = 0;
function newChat(): Chat {
  const chat: Chat = {
    id: `c${++chatSeq}`,
    title: "Test",
    model: "parent-model",
    createdAt: 0,
    updatedAt: 0,
    messages: [
      { id: "u", role: "user", content: "hi", status: "done", createdAt: 0 },
    ],
  };
  chatStore.save(chat);
  return chat;
}

type Generate = (
  input: GenerateInput,
  opts: GenerateOptions,
) => Promise<string>;
function ctx(
  chat: Chat,
  generate: Generate,
  extra: {
    readOnly?: boolean;
    signal?: AbortSignal;
    models?: string[];
    limits?: { typed: boolean; routine?: boolean; remote?: boolean };
  } = {},
) {
  return {
    chatId: chat.id,
    parentMessageId: "m1",
    bridge,
    model: "parent-model",
    readOnly: extra.readOnly ?? false,
    signal: extra.signal,
    generate,
    optionsFor: async () => ({ vision: false }),
    models: extra.models ?? ["parent-model", "small-model"],
    limits: extra.limits,
  };
}

const textOf = (r: { content: unknown[] }): string => answerText(r as never);
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe("the agent tools", () => {
  it("offer agent_run with a model list, agent_message and agent_stop", () => {
    const tools = agentTools(["a", "b"]);
    expect(tools.map((t) => t.name)).toEqual([
      "agent_run",
      "agent_message",
      "agent_stop",
    ]);
    expect(JSON.stringify(tools[0].inputSchema)).toContain("One of: a, b.");
  });

  it("give a sub-agent the chat's tools, never the agent tools or ask_user; read-only when asked", () => {
    expect(childTools(parentTools, false).map((t) => t.name)).toEqual([
      "read_file",
      "file_grep",
      "write_file",
      "run_command",
      "mcp_thing",
    ]);
    expect(childTools(parentTools, true).map((t) => t.name)).toEqual([
      "read_file",
      "file_grep",
    ]);
  });

  it("stay in plan mode", () => {
    const tools = [
      "read_file",
      "write_file",
      "ask_user",
      "agent_run",
      "agent_message",
      "agent_stop",
      "some_mcp_tool",
    ].map((name) => ({ name }));
    expect(allowedTools(tools, { plan: true }).map((t) => t.name)).toEqual([
      "read_file",
      "ask_user",
      "agent_run",
      "agent_message",
      "agent_stop",
    ]);
  });
});

describe("agent_run", () => {
  it("waits for the answer, with the chat's model and tools, and keeps the transcript with the chat", async () => {
    const chat = newChat();
    const events: ChatEvent[] = [];
    const listen = (e: ChatEvent): void => void events.push(e);
    agents.on("event", listen);
    let seen: GenerateOptions | undefined;
    const generate = vi.fn(
      async (_input: GenerateInput, opts: GenerateOptions) => {
        seen = opts;
        opts.onToken?.("Looking. ");
        opts.onTool?.({
          id: "1",
          name: "write_file",
          server: "Llama Run",
          args: { path: "a.txt" },
        });
        await opts.tools!.call("write_file", { path: "a.txt" });
        opts.onToolResult?.("1", {
          content: [{ type: "text", text: "written" }],
        });
        // A tool it doesn't have is refused even if the model asks.
        expect(
          (await opts.tools!.call("agent_run", { task: "more" })).isError,
        ).toBe(true);
        opts.onToken?.("Wrote a.txt");
        return "Looking. Wrote a.txt";
      },
    );
    const result = await agents.call(
      "agent_run",
      { task: "write x", name: "Writer" },
      ctx(chat, generate),
    );
    agents.off("event", listen);

    expect(textOf(result)).toContain("Wrote a.txt");
    // Only its last message goes back, not what it said before its tool call.
    expect(textOf(result)).not.toContain("Looking.");
    expect(result.steps).toEqual([
      { name: "write_file", status: "done", hint: "a.txt" },
    ]);
    expect(seen!.model).toBe("parent-model");
    expect(seen!.vision).toBe(false);
    expect(seen!.tools!.tools.map((t) => t.name)).toEqual([
      "read_file",
      "file_grep",
      "write_file",
      "run_command",
      "mcp_thing",
    ]);

    const [agent] = chat.agents!;
    expect(result.agent).toBe(agent.id);
    expect(agent).toMatchObject({
      name: "Writer",
      model: "parent-model",
      status: "done",
      parentMessageId: "m1",
    });
    expect(agent.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(agent.messages[1].parts?.map((p) => p.type)).toEqual([
      "text",
      "tool",
      "text",
    ]);
    expect(agent.messages[1]).toMatchObject({
      status: "done",
      content: "Looking.\n\nWrote a.txt",
    });
    expect(
      events.every((e) => e.type === "agent" && e.chatId === chat.id),
    ).toBe(true);
    expect(events.at(-1)).toMatchObject({ agent: { status: "done" } });
  });

  it("starts stopped when the reply was stopped before it got going (a slow hook)", async () => {
    const chat = newChat();
    const stop = new AbortController();
    stop.abort();
    let signal: AbortSignal | undefined;
    const generate = vi.fn(
      async (_input: GenerateInput, opts: GenerateOptions) => {
        signal = opts.signal;
        return "";
      },
    );
    await agents.call(
      "agent_run",
      { task: "write x" },
      ctx(chat, generate, { signal: stop.signal }),
    );
    expect(signal?.aborted ?? true).toBe(true);
    expect(chat.agents![0].status).toBe("stopped");
  });

  it("uses the model it names, and refuses one the user does not have", async () => {
    const chat = newChat();
    const models: string[] = [];
    const generate = vi.fn(
      async (_i: GenerateInput, opts: GenerateOptions) => (
        models.push(opts.model),
        "ok"
      ),
    );
    await agents.call(
      "agent_run",
      { task: "x", model: "small-model" },
      ctx(chat, generate),
    );
    expect(models).toEqual(["small-model"]);
    const refused = await agents.call(
      "agent_run",
      { task: "x", model: "nope" },
      ctx(chat, generate),
    );
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("parent-model, small-model");
  });

  it("only reads in plan mode or when the model asks", async () => {
    const chat = newChat();
    const names: string[][] = [];
    const generate = vi.fn(
      async (_i: GenerateInput, opts: GenerateOptions) => (
        names.push(opts.tools!.tools.map((t) => t.name)),
        "ok"
      ),
    );
    await agents.call(
      "agent_run",
      { task: "x" },
      ctx(chat, generate, { readOnly: true }),
    );
    await agents.call(
      "agent_run",
      { task: "x", read_only: true },
      ctx(chat, generate),
    );
    expect(names).toEqual([
      ["read_file", "file_grep"],
      ["read_file", "file_grep"],
    ]);
  });

  it("in the background, returns at once and hands its answer back when it finishes", async () => {
    const chat = newChat();
    let finish!: () => void;
    const generate = vi.fn(async (_i: GenerateInput, opts: GenerateOptions) => {
      await new Promise<void>((r) => (finish = r));
      opts.onToken?.("All done");
      return "All done";
    });
    const finished = vi.fn();
    agents.on("finished", finished);
    const result = await agents.call(
      "agent_run",
      { task: "slow job", background: true },
      ctx(chat, generate),
    );
    expect(textOf(result)).toContain("in the background");
    expect(chat.agents![0].status).toBe("running");
    expect(agents.hasNotes(chat.id)).toBe(false);

    await tick();
    finish();
    await vi.waitFor(() => expect(finished).toHaveBeenCalledWith(chat.id));
    agents.off("finished", finished);
    const [note] = agents.takeNotes(chat.id);
    expect(note.agent.id).toBe(chat.agents![0].id);
    expect(note.text).toContain("finished]\nAll done");
    expect(agents.hasNotes(chat.id)).toBe(false);
  });

  it("keeps answers waiting for a chat on disk, so quitting doesn't lose them", async () => {
    const { Agents } = await import("../src/main/chats/subagent");
    const chat = newChat();
    const note = {
      agent: { id: "a1", name: "Research" },
      text: '[sub-agent a1 ("Research") finished]\nThree hotels.',
      limits: { typed: true },
    };
    // Held for the user's next message (they stopped the reply), then the app quits.
    agents.note(chat.id, note);
    const restarted = new Agents();
    expect(restarted.hasNotes(chat.id)).toBe(true);
    expect(restarted.takeNotes(chat.id)).toEqual([note]);
    // Taken once: the next start doesn't hand it over again.
    expect(new Agents().hasNotes(chat.id)).toBe(false);
    agents.takeNotes(chat.id);
    // An answer for a chat deleted while the app was closed is dropped.
    agents.note("deleted-chat", note);
    expect(new Agents().hasNotes("deleted-chat")).toBe(false);
    agents.takeNotes("deleted-chat");
  });

  it("stops with the reply that waits for it", async () => {
    const chat = newChat();
    const stop = new AbortController();
    const generate = vi.fn(
      (_i: GenerateInput, opts: GenerateOptions) =>
        new Promise<string>((resolve) =>
          opts.signal!.addEventListener("abort", () => resolve("")),
        ),
    );
    const pending = agents.call(
      "agent_run",
      { task: "x" },
      ctx(chat, generate, { signal: stop.signal }),
    );
    await tick();
    stop.abort();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(chat.agents![0].status).toBe("stopped");
  });

  it("runs every one asked for at once", async () => {
    const chat = newChat();
    let running = 0;
    let peak = 0;
    const generate = async (): Promise<string> => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 10));
      running--;
      return "ok";
    };
    await Promise.all(
      Array.from({ length: 7 }, () =>
        agents.call("agent_run", { task: "t" }, ctx(chat, generate)),
      ),
    );
    expect(peak).toBe(7);
  });
});

describe("agent_message and agent_stop", () => {
  it("continue a sub-agent with everything it did so far", async () => {
    const chat = newChat();
    const inputs: HistoryMessage[][] = [];
    const generate = vi.fn(
      async (input: GenerateInput, opts: GenerateOptions) => {
        inputs.push(input as HistoryMessage[]);
        const answer = inputs.length === 1 ? "Found 3 files" : "Deleted them";
        opts.onToken?.(answer);
        return answer;
      },
    );
    const first = await agents.call(
      "agent_run",
      { task: "find temp files" },
      ctx(chat, generate),
    );
    const second = await agents.call(
      "agent_message",
      { id: first.agent, message: "delete them" },
      ctx(chat, generate),
    );
    expect(textOf(second)).toContain("Deleted them");
    expect(inputs[1].map((m) => [m.role, m.content])).toEqual([
      ["user", "find temp files"],
      ["assistant", "Found 3 files"],
      ["user", "delete them"],
    ]);
    expect(chat.agents).toHaveLength(1);
    expect(chat.agents![0].messages).toHaveLength(4);
  });

  it("reach a working sub-agent before its next step", async () => {
    const chat = newChat();
    let release!: () => void;
    let steered: string | undefined;
    const generate = vi.fn(async (_i: GenerateInput, opts: GenerateOptions) => {
      await new Promise<void>((r) => (release = r));
      steered = opts.steer?.();
      return "ok";
    });
    const started = await agents.call(
      "agent_run",
      { task: "long job", background: true },
      ctx(chat, generate),
    );
    await tick();
    const sent = await agents.call(
      "agent_message",
      { id: started.agent, message: "also check logs" },
      ctx(chat, generate),
    );
    expect(textOf(sent)).toContain("before its next step");
    release();
    await vi.waitFor(() => expect(steered).toBe("also check logs"));
    expect(chat.agents![0].messages[1].parts).toContainEqual({
      type: "steer",
      text: "also check logs",
    });
    agents.takeNotes(chat.id);
  });

  it("stop a background sub-agent, and say when there is none", async () => {
    const chat = newChat();
    const generate = vi.fn(
      (_i: GenerateInput, opts: GenerateOptions) =>
        new Promise<string>((resolve) =>
          opts.signal!.addEventListener("abort", () => resolve("")),
        ),
    );
    const started = await agents.call(
      "agent_run",
      { task: "x", background: true },
      ctx(chat, generate),
    );
    await tick();
    expect(
      textOf(
        await agents.call(
          "agent_stop",
          { id: started.agent },
          ctx(chat, generate),
        ),
      ),
    ).toContain("Stopped");
    await vi.waitFor(() => expect(chat.agents![0].status).toBe("stopped"));
    expect(agents.takeNotes(chat.id)[0].text).toContain("was stopped");
    expect(
      (
        await agents.call(
          "agent_message",
          { id: "zzz", message: "hi" },
          ctx(chat, generate),
        )
      ).isError,
    ).toBe(true);
  });
});

describe("a background sub-agent, after the reply that started it", () => {
  const waitsForStop = () =>
    vi.fn(
      (_i: GenerateInput, opts: GenerateOptions) =>
        new Promise<string>((resolve) =>
          opts.signal!.addEventListener("abort", () => resolve("")),
        ),
    );

  it("all stop on the computer-use stop, background ones too, and answers already back stay", async () => {
    const chat = newChat();
    const quick = vi.fn(async () => "found it");
    await agents.call("agent_run", { task: "quick", background: true }, ctx(chat, quick));
    await vi.waitFor(() => expect(agents.hasNotes(chat.id)).toBe(true));
    const slow = waitsForStop();
    await agents.call("agent_run", { task: "slow", background: true }, ctx(chat, slow));
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    expect(agents.stopWorking(chat.id)).toBe(1);
    await vi.waitFor(() => expect(chat.agents![1].status).toBe("stopped"));
    const notes = agents.takeNotes(chat.id).map((n) => n.text);
    expect(notes[0]).toContain("found it");
    expect(notes[1]).toContain("was stopped");
    expect(agents.stopWorking(chat.id)).toBe(0);
  });

  it("does not start again on a message sent while it worked, once stopped", async () => {
    const chat = newChat();
    const generate = waitsForStop();
    const started = await agents.call(
      "agent_run",
      { task: "x", background: true },
      ctx(chat, generate),
    );
    await tick();
    await agents.call(
      "agent_message",
      { id: started.agent, message: "one more thing" },
      ctx(chat, generate),
    );
    agents.stop(chat.id, started.agent!);
    await vi.waitFor(() => expect(chat.agents![0].status).toBe("stopped"));
    await tick();
    await tick();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(agents.working()).toBe(0);
    agents.takeNotes(chat.id);
  });

  it("calls tools with its own stop signal, and its answer keeps the calling turn's limits", async () => {
    const chat = newChat();
    const parent = new AbortController();
    let release!: () => void;
    const generate = vi.fn(async (_i: GenerateInput, opts: GenerateOptions) => {
      await opts.tools!.call("read_file", { path: "a" });
      await new Promise<void>((r) => (release = r));
      return "done";
    });
    const limits = { typed: true, routine: true };
    const started = await agents.call(
      "agent_run",
      { task: "x", background: true },
      ctx(chat, generate, { signal: parent.signal, limits }),
    );
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const scope = vi.mocked(bridge.call).mock.calls.at(-1)![2] as {
      signal: AbortSignal;
    };
    expect(scope.signal).toBeInstanceOf(AbortSignal);
    expect(scope.signal).not.toBe(parent.signal);
    agents.stop(chat.id, started.agent!);
    expect(scope.signal.aborted).toBe(true);
    release();
    await vi.waitFor(() => expect(agents.hasNotes(chat.id)).toBe(true));
    expect(agents.takeNotes(chat.id)[0].limits).toEqual(limits);
  });

  it("saves into the copy sync put in place meanwhile, with its edits in its own change list", async () => {
    const chat = newChat();
    chat.messages.push({
      id: "m1",
      role: "assistant",
      content: "Started it.",
      status: "done",
      createdAt: 0,
    });
    chatStore.save(chat);
    let release!: () => void;
    // The chat's tools record an edit in the change list they're given, or the reply's (m1).
    let scope: { changes?: string } | undefined;
    vi.mocked(bridge.call).mockImplementationOnce(async (name, _args, s) => {
      scope = s;
      recordChange(chat.id, s?.changes ?? "m1", join(userData, "notes.txt"));
      return { content: [{ type: "text", text: `${name} ok` }] };
    });
    const generate = vi.fn(
      async (_input: GenerateInput, opts: GenerateOptions) => {
        await new Promise<void>((r) => (release = r));
        await opts.tools!.call("write_file", {
          path: "notes.txt",
          content: "x",
        });
        return "edited";
      },
    );
    await agents.call(
      "agent_run",
      { task: "edit notes", background: true },
      ctx(chat, generate),
    );
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    // Another computer's copy arrives while it works.
    const newer: Chat = structuredClone(chat);
    newer.messages.push({
      id: "u2",
      role: "user",
      content: "from the laptop",
      status: "done",
      createdAt: 1,
    });
    chatStore.save(newer, false);
    release();
    await vi.waitFor(() =>
      expect(chatStore.get(chat.id)!.agents?.[0].status).toBe("done"),
    );
    const saved = chatStore.get(chat.id)!;
    expect(saved.messages.map((m) => m.id)).toContain("u2");
    // Its own Undo: the reply that started it, long finished, isn't changed under the user.
    const turn = saved.agents![0].messages.at(-1)!;
    expect(scope?.changes).toBe(turn.id);
    expect(turn.changedFiles).toEqual([join(userData, "notes.txt")]);
    expect(
      saved.messages.find((m) => m.id === "m1")!.changedFiles,
    ).toBeUndefined();
    agents.takeNotes(chat.id);
  });

  it("puts the edits of one the reply waits for in the reply's change list", async () => {
    const chat = newChat();
    let scope: { changes?: string } | undefined;
    vi.mocked(bridge.call).mockImplementationOnce(async (name, _args, s) => {
      scope = s;
      return { content: [{ type: "text", text: `${name} ok` }] };
    });
    const generate = vi.fn(
      async (_input: GenerateInput, opts: GenerateOptions) => {
        await opts.tools!.call("write_file", { path: "a.txt", content: "x" });
        return "edited";
      },
    );
    await agents.call("agent_run", { task: "edit a" }, ctx(chat, generate));
    expect(scope).toBeDefined();
    expect(scope!.changes).toBeUndefined();
  });
});
