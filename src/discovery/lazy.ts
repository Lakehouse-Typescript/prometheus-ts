type DiscoveryProviderModules = {
  kubernetes: typeof import('./kubernetes.js');
  ec2: typeof import('./ec2.js');
  ecs: typeof import('./ecs.js');
  lightsail: typeof import('./lightsail.js');
  elasticache: typeof import('./elasticache.js');
  msk: typeof import('./msk.js');
  mq: typeof import('./mq.js');
  rds: typeof import('./rds.js');
  digitalocean: typeof import('./digitalocean.js');
  gce: typeof import('./gce.js');
  azure: typeof import('./azure.js');
  hetzner: typeof import('./hetzner.js');
  ionos: typeof import('./ionos.js');
  vultr: typeof import('./vultr.js');
  linode: typeof import('./linode.js');
  scaleway: typeof import('./scaleway.js');
  nomad: typeof import('./nomad.js');
  eureka: typeof import('./eureka.js');
  marathon: typeof import('./marathon.js');
  openstack: typeof import('./openstack.js');
  puppetdb: typeof import('./puppetdb.js');
  uyuni: typeof import('./uyuni.js');
  ovhcloud: typeof import('./ovhcloud.js');
  outscale: typeof import('./outscale.js');
  triton: typeof import('./triton.js');
  stackit: typeof import('./stackit.js');
  kuma: typeof import('./kuma.js');
  oci: typeof import('./oci.js');
  zookeeper: typeof import('./zookeeper.js');
  moby: typeof import('./moby.js');
};

const providerLoaders = {
  kubernetes: () => import('./kubernetes.js'),
  ec2: () => import('./ec2.js'),
  ecs: () => import('./ecs.js'),
  lightsail: () => import('./lightsail.js'),
  elasticache: () => import('./elasticache.js'),
  msk: () => import('./msk.js'),
  mq: () => import('./mq.js'),
  rds: () => import('./rds.js'),
  digitalocean: () => import('./digitalocean.js'),
  gce: () => import('./gce.js'),
  azure: () => import('./azure.js'),
  hetzner: () => import('./hetzner.js'),
  ionos: () => import('./ionos.js'),
  vultr: () => import('./vultr.js'),
  linode: () => import('./linode.js'),
  scaleway: () => import('./scaleway.js'),
  nomad: () => import('./nomad.js'),
  eureka: () => import('./eureka.js'),
  marathon: () => import('./marathon.js'),
  openstack: () => import('./openstack.js'),
  puppetdb: () => import('./puppetdb.js'),
  uyuni: () => import('./uyuni.js'),
  ovhcloud: () => import('./ovhcloud.js'),
  outscale: () => import('./outscale.js'),
  triton: () => import('./triton.js'),
  stackit: () => import('./stackit.js'),
  kuma: () => import('./kuma.js'),
  oci: () => import('./oci.js'),
  zookeeper: () => import('./zookeeper.js'),
  moby: () => import('./moby.js'),
} satisfies { [K in keyof DiscoveryProviderModules]: () => Promise<DiscoveryProviderModules[K]> };

export function loadDiscoveryProvider<K extends keyof DiscoveryProviderModules>(
  provider: K,
): Promise<DiscoveryProviderModules[K]> {
  return providerLoaders[provider]() as Promise<DiscoveryProviderModules[K]>;
}
