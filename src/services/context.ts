import { AsyncLocalStorage } from "async_hooks";

export interface UserContext {
  userId: number;
  channel?: string;
  backgroundTaskId?: string;
  backgroundMode?: boolean;
  approvedBy?: number;
  maxTokens?: number;
  abortSignal?: AbortSignal;
}

export const userContextStore = new AsyncLocalStorage<UserContext>();
