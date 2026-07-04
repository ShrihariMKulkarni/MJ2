/**
 * JARVIS AI OS — OpenAI-Compatible Provider
 * Supports Groq, OpenRouter, and standard OpenAI endpoints.
 */

import { AIProvider, registerProvider } from "./provider.js";
import { buildSystemPrompt } from "./gemini.js"; // Reuse the same system prompt generator

export class OpenAIProvider extends AIProvider {
  constructor(apiKey) {
    super("openai", apiKey);
    
    // Auto-detect endpoint and model based on key prefix
    if (apiKey.startsWith("gsk_")) {
      this.baseURL = "https://api.groq.com/openai/v1";
      this.model = "llama3-70b-8192";
    } else if (apiKey.startsWith("sk-or-v1-")) {
      this.baseURL = "https://openrouter.ai/api/v1";
      this.model = "meta-llama/llama-3-70b-instruct"; // OpenRouter fallback
    } else {
      this.baseURL = "https://api.openai.com/v1";
      this.model = "gpt-4o-mini";
    }
  }

  /**
   * Non-streaming chat request.
   */
  async chat(messages, tools = []) {
    const url = `${this.baseURL}/chat/completions`;
    const body = this._buildRequestBody(messages, tools, false);

    const headers = {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${this.apiKey}`
    };

    if (this.baseURL.includes("openrouter.ai")) {
      headers["HTTP-Referer"] = window.location.href;
      headers["X-Title"] = "JARVIS AI OS";
    }

    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(
        error?.error?.message || `API error: ${response.status} ${response.statusText}`
      );
    }

    const data = await response.json();
    return this._parseResponse(data);
  }

  /**
   * Streaming chat request.
   */
  async stream(messages, tools = [], onChunk = () => {}) {
    const url = `${this.baseURL}/chat/completions`;
    const body = this._buildRequestBody(messages, tools, true);

    const headers = {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${this.apiKey}`
    };

    if (this.baseURL.includes("openrouter.ai")) {
      headers["HTTP-Referer"] = window.location.href;
      headers["X-Title"] = "JARVIS AI OS";
    }

    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(
        error?.error?.message || `API error: ${response.status} ${response.statusText}`
      );
    }

    let fullText = "";
    let toolCalls = [];
    let usage = {};
    let currentToolCall = null;

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed === "data: [DONE]") continue;
        if (trimmed.startsWith("data: ")) {
          try {
            const chunk = JSON.parse(trimmed.slice(6));
            const delta = chunk.choices?.[0]?.delta;
            
            if (!delta) continue;

            if (delta.content) {
              fullText += delta.content;
              onChunk(delta.content);
            }

            if (delta.tool_calls) {
              for (const tc of delta.tool_calls) {
                if (tc.id) { // New tool call
                  if (currentToolCall) toolCalls.push(currentToolCall);
                  currentToolCall = {
                    id: tc.id,
                    name: tc.function.name,
                    argsString: tc.function.arguments || "",
                  };
                } else if (currentToolCall) { // Appending arguments
                  currentToolCall.argsString += tc.function.arguments || "";
                }
              }
            }
            
            if (chunk.usage) {
               usage = { input: chunk.usage.prompt_tokens, output: chunk.usage.completion_tokens };
            }
          } catch (e) {
            // Ignore malformed JSON chunk
          }
        }
      }
    }

    if (currentToolCall) toolCalls.push(currentToolCall);

    // Parse the arguments JSON strings
    const parsedToolCalls = toolCalls.map(tc => {
      let args = {};
      try {
        args = JSON.parse(tc.argsString || "{}");
      } catch (e) {}
      return {
        name: tc.name,
        args: args
      };
    });

    return { text: fullText, toolCalls: parsedToolCalls, usage };
  }

  /**
   * Build request body. OpenAI format is different from Gemini format.
   */
  _buildRequestBody(messages, tools, stream = false) {
    // 1. Convert Gemini message format to OpenAI format
    const openAIMessages = [];
    
    for (const msg of messages) {
      if (msg.role === "system") {
        openAIMessages.push({ role: "system", content: msg.parts[0].text });
      } else if (msg.role === "user") {
        const parts = msg.parts;
        // User could have text or function response
        if (parts[0].text) {
          openAIMessages.push({ role: "user", content: parts[0].text });
        } else if (parts[0].functionResponse) {
          openAIMessages.push({
            role: "tool",
            tool_call_id: "call_" + parts[0].functionResponse.name, // Mock ID
            name: parts[0].functionResponse.name,
            content: JSON.stringify(parts[0].functionResponse.response)
          });
        }
      } else if (msg.role === "model") {
        const parts = msg.parts;
        if (parts[0].text) {
          openAIMessages.push({ role: "assistant", content: parts[0].text });
        } else if (parts[0].functionCall) {
          openAIMessages.push({
             role: "assistant",
             content: null,
             tool_calls: [{
               id: "call_" + parts[0].functionCall.name,
               type: "function",
               function: {
                 name: parts[0].functionCall.name,
                 arguments: JSON.stringify(parts[0].functionCall.args)
               }
             }]
          });
        }
      }
    }

    const body = {
      model: this.model,
      messages: openAIMessages,
      stream: stream,
      temperature: 0.7,
      max_tokens: 1024
    };

    if (tools && tools.length > 0) {
      body.tools = tools.map(t => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters
        }
      }));
    }

    return body;
  }

  _parseResponse(data) {
    const choice = data.choices?.[0];
    if (!choice) throw new Error("No response from API");

    const message = choice.message;
    let text = message.content || "";
    let toolCalls = [];

    if (message.tool_calls) {
      toolCalls = message.tool_calls.map(tc => {
        let args = {};
        try { args = JSON.parse(tc.function.arguments); } catch(e){}
        return {
          name: tc.function.name,
          args: args
        };
      });
    }

    const usage = {
      input: data.usage?.prompt_tokens || 0,
      output: data.usage?.completion_tokens || 0,
    };

    return { text, toolCalls, usage };
  }
}

// Register the provider
registerProvider("openai", OpenAIProvider);
