import { AsyncLocalStorage } from "async_hooks";

export interface UserContext {
  userId: number;
  channel?: string;
}

export const userContextStore = new AsyncLocalStorage<UserContext>();
