import type { JobOutcome, TemplateJob, TestMode } from "@encorto/domain";

export interface TemplateStore {
  insert(job: TemplateJob): Promise<void>;
  get(id: string): Promise<TemplateJob | null>;
  /** Atomically move one queued job of this mode to processing; never reclaim it. */
  claim(mode: TestMode, at: string): Promise<TemplateJob | null>;
  /** Persist an outcome without requeueing, including after a persistence error. */
  finish(id: string, outcome: JobOutcome, at: string): Promise<void>;
}
