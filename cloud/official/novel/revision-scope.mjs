import { AsyncLocalStorage } from 'node:async_hooks';

export const assistantRevision = new AsyncLocalStorage();
