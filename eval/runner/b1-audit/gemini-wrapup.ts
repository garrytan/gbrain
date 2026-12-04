/**
 * Google Gemini multi-turn wrap-up request helper (B1 Stage-0 lesson d).
 *
 * When a multi-turn Gemini tool loop reaches its final synthesis turn after one or more
 * functionCall / functionResponse turns exist in `contents`, stripping `tools` from the
 * generateContent payload causes Gemini's API to reject with:
 *   INVALID_ARGUMENT: Function call is not allowed when tools are not provided.
 *
 * Instead, keep `tools` present on the request and set `toolConfig.functionCallingConfig.mode`
 * to `'NONE'`, which cleanly forbids further tool calls while keeping prior functionCall /
 * functionResponse history valid.
 */
export interface GeminiContentPart {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
  [key: string]: unknown;
}

export interface GeminiContent {
  role: string;
  parts: GeminiContentPart[];
}

export interface GeminiToolConfig {
  functionCallingConfig?: {
    mode?: 'AUTO' | 'ANY' | 'NONE' | 'VALIDATED';
    allowedFunctionNames?: string[];
  };
  [key: string]: unknown;
}

export interface GeminiGenerateRequest {
  contents: GeminiContent[];
  tools?: unknown[];
  toolConfig?: GeminiToolConfig;
  systemInstruction?: unknown;
  generationConfig?: Record<string, unknown>;
  [key: string]: unknown;
}

export function hasGeminiToolHistory(contents: readonly GeminiContent[]): boolean {
  return contents.some(turn =>
    Array.isArray(turn.parts) && turn.parts.some(p => p.functionCall !== undefined || p.functionResponse !== undefined),
  );
}

/**
 * Return a copy of a Gemini generateContent request configured for a final no-tool wrap-up turn.
 * Fails closed if tool history exists without `tools` attached, so callers never silently emit
 * a malformed request that triggers a 400 INVALID_ARGUMENT round-trip.
 */
export function buildGeminiWrapUpRequest(
  req: GeminiGenerateRequest,
  toolsWhenMissing?: unknown[],
): GeminiGenerateRequest {
  const attachedTools = req.tools && req.tools.length > 0 ? req.tools : toolsWhenMissing;
  if (hasGeminiToolHistory(req.contents) && (!attachedTools || attachedTools.length === 0)) {
    throw new Error(
      'buildGeminiWrapUpRequest: contents include functionCall/functionResponse history; keep tools attached and set toolConfig.functionCallingConfig.mode="NONE" instead of stripping tools.',
    );
  }
  const next: GeminiGenerateRequest = {
    ...req,
    ...(attachedTools && attachedTools.length > 0 ? { tools: attachedTools } : {}),
    toolConfig: {
      ...(req.toolConfig ?? {}),
      functionCallingConfig: {
        ...(req.toolConfig?.functionCallingConfig ?? {}),
        mode: 'NONE',
      },
    },
  };
  if (next.toolConfig?.functionCallingConfig?.allowedFunctionNames !== undefined) {
    const { allowedFunctionNames: _drop, ...rest } = next.toolConfig.functionCallingConfig;
    next.toolConfig = { ...next.toolConfig, functionCallingConfig: rest };
  }
  return next;
}
