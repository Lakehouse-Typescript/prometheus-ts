export type StatusNotification = Readonly<{
  text: string;
  date: string;
  active: boolean;
}>;

export type StatusNotificationMetrics = Readonly<{
  activeSubscribers: number;
  updatesSentTotal: number;
  updatesDroppedTotal: number;
}>;

type NotificationSubscriber = {
  queue: StatusNotification[];
  closed: boolean;
  waiter: ((notification: StatusNotification | undefined) => void) | undefined;
};

export const CONFIGURATION_UNSUCCESSFUL_NOTIFICATION = 'Configuration reload has failed.';
export const STARTING_UP_NOTIFICATION = 'Prometheus is starting and bringing runtime services online.';
export const SHUTTING_DOWN_NOTIFICATION = 'Prometheus is shutting down and gracefully stopping all operations.';

const DEFAULT_MAX_SUBSCRIBERS = 16;
const SUBSCRIBER_QUEUE_CAPACITY = 64;

export class StatusNotifications {
  private readonly active = new Map<string, StatusNotification>();
  private readonly subscribers = new Set<NotificationSubscriber>();
  private closed = false;
  readonly shutdownController = new AbortController();
  private updatesSentTotal = 0;
  private updatesDroppedTotal = 0;

  constructor(private readonly maxSubscribers = DEFAULT_MAX_SUBSCRIBERS) {
    if (!Number.isSafeInteger(maxSubscribers) || maxSubscribers < 0) {
      throw new RangeError('The maximum notification subscriber count must be a non-negative safe integer');
    }
  }

  close(): void {
    if (this.closed) {return;}
    this.closed = true;
    this.shutdownController.abort();
    for (const subscriber of this.subscribers) {
      subscriber.closed = true;
      subscriber.queue.length = 0;
      subscriber.waiter?.(undefined);
      subscriber.waiter = undefined;
    }
    this.subscribers.clear();
  }

  add(text: string): void {
    const notification = Object.freeze({ text, date: new Date().toISOString(), active: true });
    this.active.set(text, notification);
    this.publish(notification);
  }

  delete(text: string): void {
    const notification = this.active.get(text);
    if (!notification) {return;}
    this.active.delete(text);
    this.publish(Object.freeze({ ...notification, active: false }));
  }

  get(): readonly StatusNotification[] {
    return Object.freeze([...this.active.values()]);
  }

  subscribe(): Readonly<{
    events: AsyncIterable<StatusNotification>;
    unsubscribe: () => void;
  }> | undefined {
    if (this.closed || this.subscribers.size >= this.maxSubscribers) {return undefined;}
    const subscriber: NotificationSubscriber = {
      queue: [...this.active.values()],
      closed: false,
      waiter: undefined,
    };
    this.subscribers.add(subscriber);
    const unsubscribe = (): void => {
      if (subscriber.closed) {return;}
      subscriber.closed = true;
      subscriber.queue.length = 0;
      this.subscribers.delete(subscriber);
      subscriber.waiter?.(undefined);
      subscriber.waiter = undefined;
    };
    const events = (async function* (owner: StatusNotifications): AsyncGenerator<StatusNotification> {
      try {
        while (true) {
          const notification = await owner.readNext(subscriber);
          if (!notification) {return;}
          yield notification;
        }
      } finally {
        unsubscribe();
      }
    })(this);
    return Object.freeze({ events, unsubscribe });
  }

  getMetrics(): StatusNotificationMetrics {
    return Object.freeze({
      activeSubscribers: this.subscribers.size,
      updatesSentTotal: this.updatesSentTotal,
      updatesDroppedTotal: this.updatesDroppedTotal,
    });
  }

  private readNext(subscriber: NotificationSubscriber): Promise<StatusNotification | undefined> {
    const notification = subscriber.queue.shift();
    if (notification) {return Promise.resolve(notification);}
    if (subscriber.closed) {return Promise.resolve(undefined);}
    return new Promise((resolve) => {
      subscriber.waiter = resolve;
    });
  }

  private publish(notification: StatusNotification): void {
    for (const subscriber of this.subscribers) {
      this.updatesSentTotal += 1;
      if (subscriber.waiter) {
        const waiter = subscriber.waiter;
        subscriber.waiter = undefined;
        waiter(notification);
      } else if (subscriber.queue.length < SUBSCRIBER_QUEUE_CAPACITY) {
        subscriber.queue.push(notification);
      } else {
        this.updatesDroppedTotal += 1;
      }
    }
  }
}
