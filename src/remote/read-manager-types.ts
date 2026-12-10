import type { RemoteReadConfig } from "../config/index.js";
import type { HttpClient } from "../util/http-client.js";
import type { RemoteReadQuery } from "./read.js";

export const maxRemoteReadResponseBytes = 128 * 1024 * 1024;

export const maxRemoteReadErrorBytes = 4 * 1024;

export type RemoteReadEndpoint = Readonly<{
  config: RemoteReadConfig;
  identity: string;
  client: HttpClient;
}>;

export type PreparedRemoteQuery = Readonly<{
  query: RemoteReadQuery;
  stripLabelNames: ReadonlySet<string>;
}>;

export type RemoteReadMetrics = Readonly<{
  endpoints: number;
  queries: number;
  errors: number;
  series: number;
  samples: number;
  requestDurationSeconds: number;
}>;
