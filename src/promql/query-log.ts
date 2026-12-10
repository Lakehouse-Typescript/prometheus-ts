export type PromQLQueryLogContext = Readonly<{
  httpRequest?: Readonly<{
    clientIP: string;
    method: string;
    path: string;
  }>;
  ruleGroup?: Readonly<{
    file: string;
    name: string;
  }>;
}>;

export type PromQLQueryLogEntry = PromQLQueryLogContext & Readonly<{
  params: Readonly<Record<string, string | number>>;
  stats: Readonly<{
    timings: Readonly<Record<string, number>>;
  }>;
  ts: string;
  traceID?: string;
  spanID?: string;
  error?: string;
}>;

export interface PromQLQueryLogger {
  log(entry: PromQLQueryLogEntry): void;
}
