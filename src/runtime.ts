// D1 has no AbortSignal. Stop waiting without blocking the Discord response.
export async function bounded<T>(task: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Deadline exceeded")), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function remaining(deadline: number, cap: number): number {
  const ms = Math.min(cap, deadline - Date.now());
  if (ms <= 0) throw new Error("Deadline exceeded");
  return ms;
}

export interface Usage {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  total_input_tokens?: number;
  total_output_tokens?: number;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  cost?: number;
}

export function logUsage(
  stage: "decision" | "translation",
  usage?: Usage,
  report?: (usage: Usage) => void,
  meta?: Record<string, unknown>,
) {
  if (report) {
    if (usage) report(usage);
    return;
  }
  if (!usage && !meta) return;
  const number = (v?: number) => (Number.isFinite(v) ? v : undefined);
  const thoughtsTokens = number(usage?.thoughtsTokenCount);
  console.log({
    stage,
    ...meta,
    ...(usage && {
      inputTokens: number(
        usage.promptTokenCount ??
          usage.total_input_tokens ??
          usage.totalInputTokens ??
          usage.input_tokens ??
          usage.prompt_tokens,
      ),
      outputTokens: number(
        usage.candidatesTokenCount ??
          usage.total_output_tokens ??
          usage.totalOutputTokens ??
          usage.output_tokens ??
          usage.completion_tokens,
      ),
      ...(thoughtsTokens !== undefined && { thoughtsTokens }),
      ...(number(usage.cost) !== undefined && { cost: number(usage.cost) }),
    }),
  });
}
