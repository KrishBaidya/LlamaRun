import { createContext, useContext } from "react";
import type { SubAgent, ToolPart } from "@shared/types";

/** The chat's sub-agents and a way to open one in the side panel; null where there's no panel (the overlay). */
export const AgentPanel = createContext<{
  open: (id: string) => void;
  agents: SubAgent[];
} | null>(null);

export const useAgentPanel = (): {
  open: (id: string) => void;
  agents: SubAgent[];
} | null => useContext(AgentPanel);

/** The chat's sub-agents, for their pictures under the calls that ran them (also where there's no side panel). */
export const ChatAgents = createContext<SubAgent[]>([]);

export const useChatAgents = (): SubAgent[] => useContext(ChatAgents);

/** Opens another chat (a sub-session, or the chat that started this one); null where chats can't be switched. */
export const OpenChat = createContext<((id: string) => void) | null>(null);

export const useOpenChat = (): ((id: string) => void) | null =>
  useContext(OpenChat);

export const SESSION_TOOLS = ["session_start", "session_message", "session_stop"];

/** The sub-agent an agent_run or agent_message call started or talked to; while agent_run runs, found by its task. */
export function agentIdOf(
  part: ToolPart,
  agents: SubAgent[],
): string | undefined {
  if (part.agent) return part.agent;
  if (part.name === "agent_message" && typeof part.args?.id === "string")
    return agents.some((a) => a.id === part.args!.id)
      ? part.args.id
      : undefined;
  if (part.name !== "agent_run" || typeof part.args?.task !== "string")
    return undefined;
  const task = part.args.task.trim();
  return agents.findLast((a) => a.messages[0]?.content === task)?.id;
}

/** A background answer's first line, "[sub-agent 1a2b3c ("Name") finished]" or a parent chat's "[chat "Name" asks]", split from its text. */
export function agentNote(text: string): { verb: string; body: string } {
  const [first, ...rest] = text.split("\n");
  const verb = /^\[.*\b(finished|failed|was stopped|asks)\]$/.exec(first)?.[1];
  return verb
    ? { verb, body: rest.join("\n").trim() }
    : { verb: "answered", body: text.trim() };
}
