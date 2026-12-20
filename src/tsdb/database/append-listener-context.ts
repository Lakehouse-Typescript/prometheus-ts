import { AsyncLocalStorage } from 'node:async_hooks';

const listenerContext = new AsyncLocalStorage<{
  state: object;
  active: boolean;
}>();

export function runAppendListener(
  state: object,
  listener: () => void | Promise<void>,
): Promise<void> {
  const context = { state, active: true };
  return listenerContext.run(context, async () => {
    try {
      await listener();
    } finally {
      context.active = false;
    }
  });
}

export function isAppendListener(state: object): boolean {
  const context = listenerContext.getStore();
  return context?.state === state && context.active;
}
