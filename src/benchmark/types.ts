export const BENCHMARK_TOOLS = [
  "session_brief",
  "get_project_board",
  "search_context",
  "graph_neighbors",
  "graph_impact",
] as const;

export type BenchmarkToolName = (typeof BENCHMARK_TOOLS)[number];

export type BenchmarkVerdict = "strong" | "moderate" | "low";

export interface BenchmarkOptions {
  /** Project directory or subdirectory inside a Catenext repo (defaults to process.cwd()). */
  root?: string;
  /** Number of measured calls per tool (default: 3). */
  iterations?: number;
  /** Optional query override for search_context. */
  query?: string;
  /** Optional repo-relative file path override for graph_neighbors / graph_impact. */
  targetPath?: string;
}

export interface BenchmarkToolReport {
  tool: BenchmarkToolName;
  calls: number;
  okCalls: number;
  p50Ms: number;
  p95Ms: number;
  avgBytes: number;
  avgTokens: number;
  baselineTokens: number;
  savedPct: number;
}

export interface BenchmarkReport {
  root: string;
  repoName: string;
  iterations: number;
  tools: BenchmarkToolReport[];
  totalMcpTokens: number;
  totalBaselineTokens: number;
  totalSavedPct: number;
  verdict: BenchmarkVerdict;
}
