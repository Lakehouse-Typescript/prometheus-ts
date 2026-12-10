export type KubernetesObject = Readonly<{
  metadata?: Readonly<Record<string, unknown>>;
  [key: string]: unknown;
}>;

export type KubernetesListObject<T extends KubernetesObject = KubernetesObject> = Readonly<{
  items?: readonly T[];
  [key: string]: unknown;
}>;

export type Cluster = Readonly<{
  name?: string;
  server?: string;
  skipTLSVerify?: boolean;
  caData?: string;
  caFile?: string;
  tlsServerName?: string;
  proxyUrl?: string;
}>;

export type User = Readonly<{
  name: string;
  certFile?: string;
  keyFile?: string;
  certData?: string;
  keyData?: string;
}>;

export type KubernetesContext = Readonly<{ namespace?: string }>;
export type KubernetesDispatcherOptions =
  | Readonly<{ type: 'proxy'; uri: string; requestTls: Readonly<Record<string, unknown>>; connect: Readonly<Record<string, unknown>> }>
  | Readonly<{ type: 'socks'; uri: string; requestTls: Readonly<Record<string, unknown>> }>
  | Readonly<{ type: 'agent'; connect: Readonly<Record<string, unknown>> }>
  | Readonly<{ type: 'none' }>;

type KubernetesListCall = (params?: object) => Promise<unknown>;
export type KubernetesApiClient = Readonly<{
  listNode: KubernetesListCall;
  listNamespace: () => Promise<unknown>;
  listPodForAllNamespaces: KubernetesListCall;
  listNamespacedPod: KubernetesListCall;
  listServiceForAllNamespaces: KubernetesListCall;
  listNamespacedService: KubernetesListCall;
  listEndpointsForAllNamespaces: KubernetesListCall;
  listNamespacedEndpoints: KubernetesListCall;
  listEndpointSliceForAllNamespaces: KubernetesListCall;
  listNamespacedEndpointSlice: KubernetesListCall;
  listIngressForAllNamespaces: KubernetesListCall;
  listNamespacedIngress: KubernetesListCall;
  listReplicaSetForAllNamespaces: () => Promise<unknown>;
  listNamespacedReplicaSet: KubernetesListCall;
  listJobForAllNamespaces: () => Promise<unknown>;
  listNamespacedJob: KubernetesListCall;
}>;

export type KubernetesInformer<T extends KubernetesObject> = Readonly<{
  on(event: number, listener: (value: T) => void): void;
  on(event: number, listener: (error?: unknown) => void): void;
  off(event: number, listener: (value: T) => void): void;
  off(event: number, listener: (error?: unknown) => void): void;
  start(): Promise<unknown>;
  stop(): Promise<void>;
}>;

export type KubeConfig = {
  loadFromFile(file: string): void;
  loadFromCluster(): void;
  loadFromClusterAndUser(cluster: Cluster, user: User): void;
  getCurrentCluster(): Cluster | null;
  getCurrentContext(): string;
  getContextObject(name: string): KubernetesContext | null;
  createDispatcherOptions(cluster: Cluster | null, agentOptions: object): KubernetesDispatcherOptions;
  makeApiClient(apiClass: object): KubernetesApiClient;
  applySecurityAuthentication(context: Readonly<{
    getSignal(): AbortSignal;
    setHeaderParam(name: string, value: string): void;
  }>): Promise<void>;
};

export type KubernetesSdk = Readonly<{
  KubeConfig: new () => KubeConfig;
  CoreV1Api: object;
  AppsV1Api: object;
  BatchV1Api: object;
  DiscoveryV1Api: object;
  NetworkingV1Api: object;
  Watch: new (config: KubeConfig) => object;
  ListWatch: new <T extends KubernetesObject>(
    path: string,
    watch: object,
    list: () => Promise<KubernetesListObject<T>>,
    autoStart?: boolean,
    labelSelector?: string,
    fieldSelector?: string,
  ) => KubernetesInformer<T>;
  ADD: number;
  UPDATE: number;
  DELETE: number;
  ERROR: number;
}>;
