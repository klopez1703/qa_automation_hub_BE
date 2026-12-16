export type PipelineRunState = 'queued' | 'inProgress' | 'completed' | 'canceling';

export type PipelineRunResult = 'succeeded' | 'failed' | 'canceled' | 'partiallySucceeded' | 'none';

export interface PipelineParameterOption {
  name: string;
  label: string;
  type: 'select' | 'text' | 'boolean';
  options?: string[];
  defaultValue: string;
  required?: boolean;
}

export interface TestCaseInventoryItem {
  id: string;
  title: string;
  file: string;
  tags: string[];
  avgDurationSec: number;
}

export interface AutomationSuite {
  pipelineId: number;
  pipelineName: string;
  folder: string;
  repositoryId: string;
  repositoryName: string;
  squad: string;
  displayName: string;
  description: string;
  category: 'Web E2E' | 'API' | 'Appian' | 'Performance' | 'Mobile' | string;
  stack: string[];
  estimatedDurationMin: number;
  lastRun?: {
    runId: number;
    state: PipelineRunState;
    result: PipelineRunResult;
    finishedAt: string;
  };
  parameters: PipelineParameterOption[];
  testCases: TestCaseInventoryItem[];
}

export interface CatalogResponse {
  suites: AutomationSuite[];
  agentsStatus: {
    total: number;
    available: number;
    busy: number;
  };
  cachedAt: string;
}

export interface TriggerRunRequest {
  pipelineId: number;
  branch: string;
  templateParameters: Record<string, string>;
}

export interface TriggerRunResponse {
  runId: number;
  pipelineId: number;
  state: PipelineRunState;
  webUrl: string;
  triggeredAt: string;
}

export interface RunStageProgress {
  name: string;
  state: PipelineRunState;
  result: PipelineRunResult;
}

export interface PipelineRun {
  runId: number;
  pipelineId: number;
  suiteName: string;
  branch: string;
  environment: string;
  suiteTag: string;
  triggeredBy: string;
  state: PipelineRunState;
  result: PipelineRunResult;
  createdAt: string;
  finishedAt?: string;
  durationSec?: number;
  stages: RunStageProgress[];
}

export interface ExecutedTestCaseResult {
  testCaseId?: string;
  title: string;
  outcome: 'Passed' | 'Failed' | 'Skipped' | 'Inconclusive';
  durationMs: number;
  errorMessage?: string;
  stackTrace?: string;
}

export interface RunDetailResponse extends PipelineRun {
  summary: {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
  };
  testResults: ExecutedTestCaseResult[];
  artifacts: {
    name: string;
    downloadUrl: string;
  }[];
}

export interface PipelineLogItem {
  logId: number;
  name: string;
  lineCount?: number;
}

export interface PipelineFailure {
  id: string;
  name: string;
  stage?: string;
  job?: string;
  task?: string;
  attempt?: number;
  finishedAt?: string;
  messages: string[];
  logId?: number;
}

export interface RunLogsResponse {
  runId: number;
  failures: PipelineFailure[];
  logs: PipelineLogItem[];
}

export interface RunLogPreviewResponse {
  runId: number;
  logId: number;
  text: string;
  truncated: boolean;
  errorAt?: string;
}
