import { memo, useMemo, useState } from "react";
import {
  AlertCircle,
  Bot,
  Check,
  ChevronLeft,
  CornerLeftUp,
  FileText,
  Folder,
  GitCompare,
  GitFork,
  Image,
  ListChecks,
  ListTodo,
  Loader2,
  RotateCcw,
  Square,
  SquareTerminal,
  type LucideIcon,
} from "lucide-react";
import type {
  ApprovalRequest,
  Chat,
  ChatMessage,
  ChatSummary,
  SubAgent,
} from "@shared/types";
import { Markdown } from "@/components/LazyMarkdown";
import { Button } from "@/components/ui/button";
import { MessageList, formatDuration, undoFileChanges } from "@/components/chat/MessageList";
import { modelName, useModelCatalog } from "@/components/chat/ModelPicker";
import { folderName } from "@/components/chat/ProjectPicker";
import { ToolImages } from "@/components/chat/ToolImages";
import { api } from "@/hooks/use-llamarun";
import { cn } from "@/lib/utils";
import { SHELL } from "@/components/shell/SplitBar";
import {
  commandsOf,
  filesOf,
  planOf,
  previewsOf,
  tasksOf,
  type StepStatus,
} from "@shared/planState";

export type PanelTab =
  "plan" | "agents" | "tasks" | "changes" | "files" | "terminal" | "previews";

export const PANEL_TABS: { id: PanelTab; label: string; icon: LucideIcon }[] = [
  { id: "plan", label: "Plan", icon: ListTodo },
  { id: "agents", label: "Agents", icon: Bot },
  { id: "tasks", label: "Tasks", icon: ListChecks },
  { id: "changes", label: "Changes", icon: GitCompare },
  { id: "files", label: "Files", icon: FileText },
  { id: "terminal", label: "Terminal", icon: SquareTerminal },
  { id: "previews", label: "Previews", icon: Image },
];

const Empty = ({ children }: { children: React.ReactNode }) => (
  <p className="text-[13px] text-muted-foreground">{children}</p>
);
const baseName = (p: string): string => p.split(/[\\/]/).pop() || p;
const dirName = (p: string): string =>
  p.slice(0, Math.max(0, p.length - baseName(p).length - 1));

function StepDot({ status, n }: { status: StepStatus; n: number }) {
  return (
    <span
      className={cn(
        "grid size-5 shrink-0 place-items-center rounded-full border-[1.5px] border-border text-[10.5px] font-semibold text-muted-foreground",
        status === "done" &&
          "border-primary bg-primary text-primary-foreground",
        status === "running" &&
          "step-running border-primary border-t-transparent",
      )}
    >
      {status === "done" ? (
        <Check className="size-3" strokeWidth={2.6} />
      ) : status === "pending" ? (
        n
      ) : null}
    </span>
  );
}

function Steps({ steps }: { steps: { text: string; status: StepStatus }[] }) {
  return (
    <ol className="flex flex-col gap-2.5">
      {steps.map((s, i) => (
        <li
          key={i}
          className="grid grid-cols-[20px_minmax(0,1fr)] gap-2.5 text-[13px]"
        >
          <StepDot status={s.status} n={i + 1} />
          <div
            className={cn(
              "min-w-0 leading-5",
              s.status === "running" && "font-medium",
              s.status === "done" && "text-muted-foreground",
            )}
          >
            {s.text}
          </div>
        </li>
      ))}
    </ol>
  );
}

function PlanTab({
  messages,
  approval,
  planMode,
}: {
  messages: ChatMessage[];
  approval: ApprovalRequest | null;
  planMode: boolean;
}) {
  const plan = useMemo(() => planOf(messages, approval), [messages, approval]);
  if (!plan)
    return (
      <Empty>
        {planMode ? "Planning…" : "No plan yet. Type /plan to make one."}
      </Empty>
    );
  const done = plan.steps.filter((s) => s.status === "done").length;
  const running = plan.steps.findIndex((s) => s.status === "running");
  const at = running >= 0 ? running + 1 : done;
  return (
    <>
      <div>
        <div className="mb-1.5 flex items-baseline justify-between gap-3 text-[12.5px]">
          <b className="min-w-0 text-sm font-semibold">{plan.title}</b>
          {plan.steps.length > 0 && (
            <span className="shrink-0 text-muted-foreground">
              {plan.pending
                ? `${plan.steps.length} steps`
                : `${at} of ${plan.steps.length}`}
            </span>
          )}
        </div>
        {plan.steps.length > 0 && (
          <div className="h-1.5 overflow-hidden rounded-full bg-border">
            <i
              className="block h-full rounded-full bg-primary transition-[width]"
              style={{ width: `${(done / plan.steps.length) * 100}%` }}
            />
          </div>
        )}
      </div>
      {plan.steps.length > 0 && <Steps steps={plan.steps} />}
      {plan.pending && plan.text && (
        <div className="border-t border-border pt-3">
          <Markdown text={plan.text} className="text-[13.5px] leading-[1.6]" />
        </div>
      )}
    </>
  );
}

function AgentStatus({ status }: { status: SubAgent["status"] }) {
  if (status === "running")
    return <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />;
  if (status === "error")
    return <AlertCircle className="size-3.5 shrink-0 text-destructive" />;
  if (status === "stopped")
    return <Square className="size-3 shrink-0 text-muted-foreground" />;
  return <Check className="size-3.5 shrink-0 text-(--ok)" />;
}

const toolCalls = (a: SubAgent): number =>
  a.messages.reduce(
    (n, m) => n + (m.parts?.filter((p) => p.type === "tool").length ?? 0),
    0,
  );

/** Sub-sessions: chats this one started, each a click away; in a sub-session, the chat that started it. */
function SessionList({
  chat,
  sessions,
  parent,
  onOpenChat,
}: {
  chat: Chat;
  sessions: ChatSummary[];
  parent?: ChatSummary;
  onOpenChat: (id: string) => void;
}) {
  const catalog = useModelCatalog();
  if (!sessions.length && !chat.parent) return null;
  return (
    <div className="flex flex-col gap-1">
      {chat.parent && (
        <button
          type="button"
          disabled={!parent}
          onClick={() => parent && onOpenChat(parent.id)}
          className="flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-default disabled:hover:bg-transparent"
        >
          <CornerLeftUp className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">
            Started by <b className="font-medium text-foreground">{parent?.title ?? chat.parent.title}</b>
            {!parent && " (deleted)"}
          </span>
        </button>
      )}
      {sessions.length > 0 && (
        <>
          <div className="px-2 pt-1 text-[11.5px] font-medium text-muted-foreground">Sub-sessions</div>
          <ul className="flex flex-col gap-1">
            {sessions.map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  onClick={() => onOpenChat(s.id)}
                  className="flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                >
                  {s.generating ? (
                    <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
                  ) : (
                    <GitFork className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium">{s.title}</span>
                    <span className="block truncate text-[11.5px] text-muted-foreground">
                      {modelName(catalog, s.model)} · {s.generating ? "working" : s.preview || `${s.messageCount} messages`}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function AgentList({
  agents,
  onOpen,
  quiet,
}: {
  agents: SubAgent[];
  onOpen: (id: string) => void;
  /** Sub-sessions are listed above: no "nothing yet" line. */
  quiet?: boolean;
}) {
  const catalog = useModelCatalog();
  if (!agents.length) return quiet ? null : <Empty>No sub-agents yet.</Empty>;
  return (
    <ul className="flex flex-col gap-1">
      {[...agents].reverse().map((a) => {
        const calls = toolCalls(a);
        return (
          <li key={a.id}>
            <button
              type="button"
              onClick={() => onOpen(a.id)}
              className="flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
            >
              <AgentStatus status={a.status} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium">
                  {a.name}
                </span>
                <span className="block truncate text-[11.5px] text-muted-foreground">
                  {modelName(catalog, a.model)}
                  {calls > 0 &&
                    ` · ${calls} tool call${calls === 1 ? "" : "s"}`}
                  {a.status !== "running" &&
                    ` · ${formatDuration(a.updatedAt - a.createdAt)}`}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** A sub-agent's whole conversation, drawn like the main chat. */
function AgentView({
  chatId,
  agent,
  onBack,
}: {
  chatId: string;
  agent: SubAgent;
  onBack: () => void;
}) {
  const catalog = useModelCatalog();
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-w-0 items-center gap-1.5 border-b border-border px-2 py-1.5">
        <button
          type="button"
          title="All agents"
          aria-label="All agents"
          onClick={onBack}
          className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ChevronLeft className="size-4" />
        </button>
        <AgentStatus status={agent.status} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium">
            {agent.name}
          </span>
          <span className="block truncate text-[11px] text-muted-foreground">
            {modelName(catalog, agent.model)}
          </span>
        </span>
        {agent.status === "running" && (
          <Button
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-xs"
            onClick={() => void api.chats.stopAgent(chatId, agent.id)}
          >
            <Square className="size-3" /> Stop
          </Button>
        )}
      </div>
      <MessageList
        undoChatId={chatId}
        messages={agent.messages}
        busy={agent.status === "running"}
        compact
        className="text-[13px]"
      />
    </div>
  );
}

function TasksTab({ messages }: { messages: ChatMessage[] }) {
  const tasks = useMemo(() => tasksOf(messages), [messages]);
  if (!tasks.length) return <Empty>No tasks yet.</Empty>;
  return <Steps steps={tasks} />;
}

function FileRow({
  chatId,
  path,
  changed,
}: {
  chatId: string;
  path: string;
  changed?: boolean;
}) {
  return (
    <button
      type="button"
      title={`Show ${path} in its folder`}
      onClick={() => void api.chats.revealFile(chatId, path)}
      className="flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-accent"
    >
      <FileText
        className={cn(
          "size-3.5 shrink-0",
          changed ? "text-primary" : "text-muted-foreground",
        )}
      />
      <span className="shrink-0 font-mono text-[12px]">{baseName(path)}</span>
      <span className="min-w-0 truncate text-[11.5px] text-muted-foreground">
        {dirName(path)}
      </span>
    </button>
  );
}

function ChangesTab({
  chatId,
  messages,
  agents,
}: {
  chatId: string;
  messages: ChatMessage[];
  agents: SubAgent[];
}) {
  const [error, setError] = useState<string | null>(null);
  // The replies' change lists, and those of background sub-agents' turns, newest first.
  const replies = [
    ...messages.map((m) => ({ m, by: "" })),
    ...agents.flatMap((a) => a.messages.map((m) => ({ m, by: a.name }))),
  ]
    .filter(({ m }) => m.changedFiles?.length)
    .sort((x, y) => y.m.createdAt - x.m.createdAt);
  if (!replies.length) return <Empty>No file changes yet.</Empty>;
  return (
    <div className="flex flex-col gap-3">
      {error && <p className="text-xs text-destructive">{error}</p>}
      {replies.map(({ m, by }) => (
        <div key={m.id} className="flex flex-col gap-0.5">
          <div className="flex items-center justify-between gap-2 text-[11.5px] text-muted-foreground">
            <span className="min-w-0 truncate">
              {new Date(m.createdAt).toLocaleString(undefined, {
                month: "short",
                day: "numeric",
                hour: "numeric",
                minute: "2-digit",
              })}
              {by && ` · ${by}`}
            </span>
            {m.undoneFiles ? (
              <span>Undone</span>
            ) : (
              <button
                type="button"
                className="inline-flex items-center gap-1 hover:text-foreground"
                onClick={() =>
                  undoFileChanges(chatId, m.id).catch((e: unknown) =>
                    setError(e instanceof Error ? e.message : String(e)),
                  )
                }
              >
                <RotateCcw className="size-3" /> Undo
              </button>
            )}
          </div>
          <div className={cn(m.undoneFiles && "opacity-50")}>
            {m.changedFiles!.map((f) => (
              <FileRow key={f} chatId={chatId} path={f} changed />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function FilesTab({
  chatId,
  messages,
  project,
}: {
  chatId: string;
  messages: ChatMessage[];
  project?: string;
}) {
  const files = useMemo(() => filesOf(messages).reverse(), [messages]);
  if (!files.length && !project) return <Empty>No files yet.</Empty>;
  return (
    <div className="flex flex-col">
      {project && (
        <div
          className="mb-1 flex min-w-0 items-center gap-2 px-1.5 text-[12.5px] font-medium"
          title={project}
        >
          <Folder className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">{folderName(project)}</span>
        </div>
      )}
      {files.map((f) => (
        <FileRow
          key={f.path}
          chatId={chatId}
          path={f.path}
          changed={f.changed}
        />
      ))}
    </div>
  );
}

function TerminalTab({ messages }: { messages: ChatMessage[] }) {
  const commands = useMemo(() => commandsOf(messages), [messages]);
  if (!commands.length) return <Empty>No commands yet.</Empty>;
  return (
    <div className="flex flex-col gap-2.5 font-mono text-[11.5px]">
      {commands.map((c) => (
        <div key={c.id} className="min-w-0">
          <div className="flex min-w-0 items-start gap-1.5">
            <span
              className={cn(
                "shrink-0",
                c.status === "error" ? "text-destructive" : "text-primary",
              )}
            >
              {c.status === "running" ? "…" : "$"}
            </span>
            <span className="min-w-0 break-words whitespace-pre-wrap text-foreground">
              {c.command}
            </span>
          </div>
          {c.output && (
            <pre className="mt-0.5 max-h-48 overflow-auto whitespace-pre-wrap break-words text-muted-foreground">
              {c.output}
            </pre>
          )}
        </div>
      ))}
    </div>
  );
}

function PreviewsTab({ messages }: { messages: ChatMessage[] }) {
  const parts = useMemo(() => previewsOf(messages), [messages]);
  if (!parts.length) return <Empty>No previews yet.</Empty>;
  return (
    <div className="flex flex-col gap-3">
      {parts.map((p) => (
        <div key={p.id} className="flex flex-col gap-1">
          <span className="font-mono text-[11px] text-muted-foreground">
            {p.name}
          </span>
          <ToolImages images={p.images!} large />
        </div>
      ))}
    </div>
  );
}

/**
 * The side panel on the right: the plan, sub-agents, the to-do list, file
 * changes, files, commands and pictures. It opens by itself on /plan and when
 * a sub-agent is opened.
 */
export const SidePanel = memo(function SidePanel({
  tab,
  onTab,
  chat,
  chats,
  approval,
  planMode,
  project,
  agentId,
  onAgent,
  onOpenChat,
}: {
  tab: PanelTab;
  onTab: (tab: PanelTab) => void;
  chat: Chat | null;
  /** Every chat, for this one's sub-sessions and the chat that started it. */
  chats: ChatSummary[];
  approval: ApprovalRequest | null;
  planMode: boolean;
  project?: string;
  agentId: string | null;
  onAgent: (id: string | null) => void;
  onOpenChat: (id: string) => void;
}) {
  const messages = useMemo(() => chat?.messages ?? [], [chat?.messages]);
  const agents = useMemo(() => chat?.agents ?? [], [chat?.agents]);
  const sessions = useMemo(
    () => (chat ? chats.filter((c) => c.parent === chat.id) : []),
    [chats, chat],
  );
  const parent = chat?.parent ? chats.find((c) => c.id === chat.parent!.chatId) : undefined;
  // Files, commands and pictures from the sub-agents too.
  const everything = useMemo(
    () => [...messages, ...agents.flatMap((a) => a.messages)],
    [messages, agents],
  );
  const agent =
    tab === "agents" && agentId
      ? agents.find((a) => a.id === agentId)
      : undefined;
  return (
    <aside
      className="glass-side flex min-h-0 shrink-0 flex-col"
      style={{ width: SHELL.panel }}
      aria-label="Side panel"
    >
      <div
        className="flex gap-0.5 border-b border-border px-2 pt-2"
        role="tablist"
      >
        {PANEL_TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            title={t.label}
            aria-label={t.label}
            aria-selected={tab === t.id}
            onClick={() =>
              tab === t.id && t.id === "agents" ? onAgent(null) : onTab(t.id)
            }
            className={cn(
              "-mb-px grid h-8 w-9 place-items-center border-b-2 border-transparent text-muted-foreground transition-colors hover:text-foreground",
              tab === t.id && "border-primary text-foreground",
            )}
          >
            <t.icon className="size-4" />
            {t.id === "agents" &&
              (agents.some((a) => a.status === "running") || sessions.some((s) => s.generating)) && (
                <span className="sr-only">(running)</span>
              )}
          </button>
        ))}
      </div>
      {agent && chat ? (
        <AgentView
          chatId={chat.id}
          agent={agent}
          onBack={() => onAgent(null)}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3.5">
          {tab === "plan" && (
            <PlanTab
              messages={messages}
              approval={approval}
              planMode={planMode}
            />
          )}
          {tab === "agents" && chat && (
            <SessionList chat={chat} sessions={sessions} parent={parent} onOpenChat={onOpenChat} />
          )}
          {tab === "agents" && (
            <AgentList
              agents={agents}
              onOpen={(id) => onAgent(id)}
              quiet={sessions.length > 0 || Boolean(chat?.parent)}
            />
          )}
          {tab === "tasks" && <TasksTab messages={messages} />}
          {tab === "changes" &&
            (chat ? (
              <ChangesTab chatId={chat.id} messages={messages} agents={agents} />
            ) : (
              <Empty>No file changes yet.</Empty>
            ))}
          {tab === "files" &&
            (chat ? (
              <FilesTab
                chatId={chat.id}
                messages={everything}
                project={project}
              />
            ) : (
              <Empty>No files yet.</Empty>
            ))}
          {tab === "terminal" && <TerminalTab messages={everything} />}
          {tab === "previews" && <PreviewsTab messages={everything} />}
        </div>
      )}
    </aside>
  );
});
