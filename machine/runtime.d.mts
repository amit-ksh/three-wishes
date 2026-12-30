export interface State { html: string; data: unknown }
export interface Runtime {
  state: State;
  handle(method: string, path: string, body?: string): Promise<{ status: number; type: string; body: string }>;
}
export function withHelper(html: string): string;
export function createRuntime(options?: {
  html?: string;
  data?: unknown;
  changed?: (state: State) => unknown;
  check?: (state: State) => Promise<string[]>;
}): Runtime;
