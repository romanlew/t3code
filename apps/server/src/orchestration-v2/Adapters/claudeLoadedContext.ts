import type { SDKControlGetContextUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import type { ContextAuditLoadedContext } from "@t3tools/contracts";

// Claude's summary estimates can be fractional.
const tokens = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0);

export function claudeLoadedContext(
  usage: SDKControlGetContextUsageResponse,
): ContextAuditLoadedContext {
  return {
    model: usage.model,
    totalTokens: tokens(usage.totalTokens),
    maxTokens: tokens(usage.maxTokens),
    categories: usage.categories
      .filter((category) => category.tokens > 0)
      .map((category) => ({
        name: category.name,
        tokens: tokens(category.tokens),
        kind: category.kind,
      })),
    instructionFiles: usage.memoryFiles.map((file) => ({
      path: file.path,
      scope: file.type,
      tokens: tokens(file.tokens),
    })),
    mcpTools: usage.mcpTools.map((tool) => ({
      name: tool.name,
      server: tool.serverName,
      tokens: tokens(tool.tokens),
      loaded: tool.isLoaded !== false,
    })),
    skills: (usage.skills?.skillFrontmatter ?? []).map((skill) => ({
      name: skill.name,
      source: skill.pluginName ?? skill.source,
      tokens: tokens(skill.tokens),
      ...(skill.path === undefined ? {} : { path: skill.path }),
    })),
    agents: usage.agents.map((agent) => ({
      name: agent.agentType,
      source: agent.source,
      tokens: tokens(agent.tokens),
    })),
  };
}
