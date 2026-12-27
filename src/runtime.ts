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
  prompt_tokens?: number;
  completion_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  cost?: number;
}

export function logUsage(
  stage: "decision" | "translation",
  usage?: Usage,
  report?: (usage: Usage) => void,
) {
  if (!usage) return;
  if (report) return report(usage);
  const number = (v?: number) => (Number.isFinite(v) ? v : undefined);
  console.log({
    stage,
    inputTokens: number(usage.prompt_tokens ?? usage.input_tokens),
    outputTokens: number(usage.completion_tokens ?? usage.output_tokens),
    cost: number(usage.cost),
  });
}
