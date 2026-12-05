import type { OpenAI } from "openai";
import { pushHistory, setHistoryFile } from "./history";
import { chat } from "./api";
import type { ToolName } from "./tools";
import toolset from "./tools";
import prompt from "./ui/prompt";
import { log } from "./ui/output";

export type AgentEvent =
  | { type: "prompt" }
  | { type: "start" }
  | { type: "context"; count: number }
  | { type: "tool"; tool: ToolName }
  | { type: "token" }
  | { type: "response"; text: string }
  | { type: "error"; message: string };

type AccumulatedToolCall = {
  id: string;
  name: string;
  arguments: string;
};

export default async function* run(): AsyncGenerator<AgentEvent> {
  let tool = false;
  let gotResponse = true;

  while (true) {
    if (!tool && gotResponse) {
      yield { type: "prompt" };
      let line: string | null = null;
      while (!line) {
        line = await prompt();
      }
      pushHistory({ role: "user", content: line });
    }
    gotResponse = false;

    yield { type: "start" };
    let response;
    try {
      response = await chat();
    } catch (e) {
      yield { type: "error", message: `Request failed.\n${e}` };
      tool = false;
      gotResponse = true;
      continue;
    }

    let fullResponse = "";
    tool = false;
    const toolCallAccum: AccumulatedToolCall[] = [];

    for await (const part of response) {
      if (part.prompt_eval_count !== undefined) {
        yield { type: "context", count: part.prompt_eval_count };
      }

      if (part.content) {
        fullResponse += part.content;
        yield { type: "token" };
      }

      if (part.reasoning) {
        yield { type: "token" };
      }

      if (part.tool_calls) {
        for (const tc of part.tool_calls) {
          const idx = tc.index;
          if (!toolCallAccum[idx]) {
            toolCallAccum[idx] = {
              id: tc.id || `call_${Date.now()}_${idx}`,
              name: tc.function.name || "",
              arguments: "",
            };
          }
          const acc = toolCallAccum[idx];
          if (tc.id) acc.id = tc.id;
          if (tc.function.name) acc.name = tc.function.name;
          acc.arguments += tc.function.arguments || "";
        }
      }
    }

    if (fullResponse.trim()) {
      pushHistory({ role: "assistant", content: fullResponse });
      gotResponse = true;
      yield { type: "response", text: fullResponse };

      setHistoryFile();
    }

    if (toolCallAccum.some((x) => x !== undefined)) {
      tool = true;
      const toolCalls: OpenAI.ChatCompletionMessageToolCall[] = toolCallAccum
        .filter((x) => x !== undefined)
        .map((tc) => ({
          id: tc.id,
          type: "function" as const,
          function: {
            name: tc.name,
            arguments: tc.arguments || "{}",
          },
        })) as OpenAI.ChatCompletionMessageToolCall[];

      pushHistory({
        role: "assistant",
        content: null,
        tool_calls: toolCalls,
      });

      for (const toolCall of toolCalls) {
        if (toolCall.type !== "function") continue;
        const toolDef = toolset[toolCall.function.name as ToolName];
        if (!toolDef) {
          yield {
            type: "error",
            message: `Attempted to call invalid tool: ${toolCall.function.name}`,
          };
          pushHistory({
            role: "tool",
            tool_call_id: toolCall.id,
            content: `Invalid tool: ${toolCall.function.name}`,
          });
          continue;
        }
        yield { type: "tool", tool: toolCall.function.name as ToolName };
        let parsedArgs: unknown;
        try {
          parsedArgs = JSON.parse(toolCall.function.arguments);
        } catch (e) {
          log(`Error: failed to parse tool call arguments for ${toolCall.function.name}:\n${toolCall.function.arguments}`);
          pushHistory({
            role: "tool",
            tool_call_id: toolCall.id,
            content: `Error: failed to parse tool call arguments.\n${e}`,
          });
          continue;
        }
        const toolResponse = await toolDef.run(parsedArgs);
        pushHistory({
          role: "tool",
          tool_call_id: toolCall.id,
          content: toolResponse,
        });
      }
    }
  }
}
