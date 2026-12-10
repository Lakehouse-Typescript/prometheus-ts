# Service discovery

Add a discovery source to a scrape job to find targets as they change.
Discovery supplies addresses and metadata labels. Target relabeling uses
those labels to choose what to scrape and how to label it. The same providers
can [find Alertmanagers](rules.md#send-alerts-to-alertmanager).

## Find a provider

- **Hosts and target lists** · [Static](#static-and-file-targets),
  [File](#file-based-service-discovery), [DNS](#dns-service-discovery),
  [HTTP](#http-service-discovery), [Consul](#consul-service-discovery)
- **Containers and schedulers** · [Kubernetes](#kubernetes-service-discovery),
  [Docker and Docker Swarm](#docker-service-discovery), [Nomad](#nomad-service-discovery),
  [Marathon](#marathon-service-discovery)
- **AWS** · [EC2](#aws-ec2-service-discovery), [ECS](#aws-ecs-service-discovery),
  [ElastiCache](#aws-elasticache-service-discovery), [Lightsail](#aws-lightsail-service-discovery),
  [MSK](#aws-msk-service-discovery), [MQ](#aws-mq-service-discovery), [RDS](#aws-rds-service-discovery)
- **Other cloud providers** · [Azure](#azure-service-discovery),
  [DigitalOcean](#digitalocean-service-discovery), [Google Compute Engine](#google-compute-engine-service-discovery),
  [Hetzner](#hetzner-service-discovery), [IONOS Cloud](#ionos-cloud-service-discovery),
  [Linode](#linode-service-discovery), [OpenStack](#openstack-service-discovery),
  [Oracle Cloud Infrastructure](#oracle-cloud-infrastructure-service-discovery),
  [Outscale](#outscale-service-discovery), [OVHcloud](#ovhcloud-service-discovery),
  [Scaleway](#scaleway-service-discovery), [STACKIT](#stackit-service-discovery),
  [Triton](#triton-service-discovery), [Vultr](#vultr-service-discovery)
- **Registries and control planes** · [Eureka](#eureka-service-discovery),
  [Kuma](#kuma-service-discovery), [PuppetDB](#puppetdb-service-discovery),
  [Uyuni](#uyuni-service-discovery), [ZooKeeper Nerve and Serverset](#zookeeper-nerve-and-serverset-discovery)

## Optional provider packages

Cloud provider SDKs are optional runtime packages. Install the packages used by
your configured providers in the application that runs the server.

| Provider | Packages |
| --- | --- |
| AWS EC2, ElastiCache, Lightsail, MSK, MQ, or RDS | `@aws-sdk/credential-providers` and the matching `@aws-sdk/client-*` package: `client-ec2`, `client-elasticache`, `client-lightsail`, `client-kafka`, `client-mq`, or `client-rds`. |
| AWS ECS | `@aws-sdk/credential-providers`, `@aws-sdk/client-ecs`, and `@aws-sdk/client-ec2`. |
| Azure | `@azure/identity` |
| Google Compute Engine | `google-auth-library` |
| Kubernetes | `@kubernetes/client-node` |
| Oracle Cloud Infrastructure | `oci-common` |
| Outscale | `@smithy/hash-node` and `@smithy/signature-v4` |

For example, EC2 discovery uses:

```sh
npm install @aws-sdk/credential-providers @aws-sdk/client-ec2
```

## Inspect a job

Use the discovery check before starting or reloading the server. Replace
`JOB` with a `job_name` in `prometheus.yml` and run this from a built checkout.

```sh
node dist/promtool.js check service-discovery prometheus.yml JOB --timeout 10s
```

Compare the discovered labels with the labels after relabeling. If no
targets remain, check the discovery errors and the job's keep and drop
rules. For an already running server, use the **Targets** page or the
[target inspection API](api.md#inspect-targets).

## Static and file targets

Use `static_configs` when addresses are known ahead of time. Each entry
contains a list of `targets` and optional shared `labels`.
[Add a static scrape job](configuration.md#scrape-metrics)

### File-based service discovery

File-based service discovery accepts JSON or YAML target-group files. Files
refresh on directory changes and at the configured `refresh_interval` (default
`5m`):

```yaml
scrape_configs:
  - job_name: application
    file_sd_configs:
      - files: [targets/*.yml]
        refresh_interval: 30s
```

Save the following in `targets/application.yml` to add a target to the job:

```yaml
- targets: ['localhost:9100']
  labels:
    environment: development
```

## DNS service discovery

DNS discovery resolves `A`, `AAAA`, `SRV`, `MX`, and `NS` records with a 30-second
default refresh. `SRV` is the default record type and supplies each target port.
`A`, `AAAA`, `MX`, and `NS` configurations set a `port` for their targets.
`__meta_dns_name` identifies each configured lookup name. SRV targets also include
their target and port metadata, while MX and NS targets include their record
target metadata.

```yaml
scrape_configs:
  - job_name: dns-services
    dns_sd_configs:
      - names: ['_metrics._tcp.example.net']
        type: SRV
        refresh_interval: 30s
```

## HTTP service discovery

HTTP discovery retrieves Prometheus target-group JSON on a 60-second default
refresh. Each group contains `targets` and optional string `labels`. `__meta_url`
exposes the configured discovery URL to target relabeling. Requests include JSON
negotiation headers and the configured refresh interval. The shared `http_config`
supports basic authentication, authorization credentials, bearer tokens, OAuth2,
TLS, HTTP/2, redirects, proxies, and custom request headers:

```yaml
scrape_configs:
  - job_name: http-services
    http_sd_configs:
      - url: https://discovery.example.net/prometheus/targets
        refresh_interval: 1m
        http_config:
          oauth2:
            client_id: prometheus
            client_secret_file: /etc/prometheus/discovery-secret
            token_url: https://auth.example.net/oauth2/token
            scopes: [service-discovery.read]
          tls_config:
            ca_file: /etc/prometheus/discovery-ca.pem
```

## Consul service discovery

Consul service discovery polls the Catalog and Health APIs every 30 seconds by
default. Configure a datacenter, namespace, or partition, then select services
directly or use catalog and health filters. ACL tokens and the shared HTTP client
settings support authenticated deployments, including TLS. Service tags, node
metadata, health state, addresses, and service metadata are available to target
relabeling.

~~~yaml
scrape_configs:
  - job_name: consul-services
    consul_sd_configs:
      - server: consul.example.net:8500
        scheme: https
        token: YOUR_CONSUL_ACL_TOKEN
        services: [api, worker]
        refresh_interval: 30s
        http_config:
          tls_config:
            ca_file: /etc/prometheus/consul-ca.pem
~~~

## Containers and schedulers

### Kubernetes service discovery

Kubernetes discovery uses the API server's list/watch interface to keep targets
aligned with cluster changes. The supported roles are `node`, `pod`, `service`,
`endpoints`, `endpointslice`, and `ingress`. `endpointslice` is the current
service endpoint API and is a strong default for cluster service targets.

In-cluster deployments use the pod service account, API server address, and
cluster CA automatically. A kubeconfig supports external deployments:

```yaml
scrape_configs:
  - job_name: cluster-services
    kubernetes_sd_configs:
      - role: endpointslice
        kubeconfig_file: /etc/prometheus/kubeconfig
        namespaces:
          names: [applications, monitoring]
        selectors:
          - role: endpointslice
            label: app.kubernetes.io/part-of=platform
        attach_metadata:
          namespace: true
```

`namespaces.own_namespace` selects the service account's namespace for in-cluster
discovery. Selectors apply to their named resource role. The `pod` role can
also use a `node` selector with `attach_metadata.node: true`. Namespace, node,
deployment, job, and CronJob metadata are attached when enabled. Kubernetes
credentials support kubeconfig auth providers, basic auth, authorization
credentials, bearer tokens, token files, OAuth2, and TLS certificates.
`http_config` also applies proxy, custom-header, and HTTP/2 settings with
`api_server`, kubeconfig, or in-cluster credentials. The service account or
kubeconfig identity needs `get`, `list`, and `watch` permission for each
discovered resource.

### Docker service discovery

Docker Engine discovery creates targets for each container network and exposed TCP
port, with a configurable fallback port when a container has no TCP ports.
Container, image, network, published-port, and Docker label metadata are available
during relabeling. The 60-second default refresh supports daemon filters,
deterministic first-network selection, and host-networked containers.

Connect through a Unix socket, Windows named pipe, or HTTP, HTTPS, or TCP
endpoint:

```yaml
scrape_configs:
  - job_name: docker-containers
    docker_sd_configs:
      - host: unix:///var/run/docker.sock
        refresh_interval: 1m
        match_first_network: true
        filters:
          - name: status
            values: [running]
```

Docker Swarm discovery supports `services`, `tasks`, and `nodes` roles. Targets
include service and task states, network assignments, published ports, node
platform details, and labels from services, containers, networks, and nodes. Swarm
discovery connects to a manager endpoint:

```yaml
scrape_configs:
  - job_name: swarm-tasks
    dockerswarm_sd_configs:
      - host: unix:///var/run/docker.sock
        role: tasks
        port: 9100
        refresh_interval: 1m
        filters:
          - name: desired-state
            values: [running]
```

HTTP and HTTPS endpoints use shared HTTP settings for TLS, proxies,
authentication, OAuth2, and custom headers. A TCP URL uses HTTPS when TLS settings
are configured. See the [Prometheus Docker configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#docker_sd_config),
[Docker Swarm configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#dockerswarm_sd_config),
and [Docker Engine API](https://docs.docker.com/reference/api/engine/) for filters
and endpoint details.

### Nomad service discovery

Nomad discovery lists service names and fetches each service's registrations every
60 seconds by default. Each target exposes the service address, port, ID,
namespace, datacenter, node ID, service name, and tags during relabeling.
Configure the Nomad server, namespace, region, stale consistency, and tag
separator to match the cluster:

```yaml
scrape_configs:
  - job_name: nomad-services
    nomad_sd_configs:
      - server: http://nomad.service.consul:4646
        namespace: default
        region: global
        allow_stale: true
        tag_separator: ','
        refresh_interval: 1m
```

Set `NOMAD_TOKEN` in the process environment for ACL authentication, or use shared
HTTP headers. The server defaults to `http://localhost:4646`, the namespace to
`default`, and the region to `global`. Shared HTTP settings also support TLS,
proxies, redirects, and custom headers. See the [Nomad Services
API](https://developer.hashicorp.com/nomad/api-docs/services) and [Prometheus
Nomad configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#nomad_sd_config)
for API and configuration details.

### Marathon service discovery

Marathon discovery refreshes running application tasks every 30 seconds by
default. It creates one target for each configured task port, including
dynamically allocated host ports and container-network addresses. Relabeling can
use the app ID, Docker image, task ID, app labels, port-definition or port-mapping
labels, and port index.

Configure one or more Marathon servers. Shared HTTP settings support TLS, proxies,
redirects, and custom headers. Supply a DC/OS token directly or through a file.

```yaml
scrape_configs:
  - job_name: marathon-apps
    marathon_sd_configs:
      - servers: [http://marathon.service.consul:8080]
        refresh_interval: 30s
        auth_token_file: /etc/prometheus/marathon-token
```

The token uses Marathon's `Authorization: token=<value>` format. It can be used on
its own or with non-authentication `http_config` settings. See the [Prometheus
Marathon configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#marathon_sd_config)
and [Marathon Apps
API](https://mesosphere.github.io/marathon/docs/rest-api.html#apps) for endpoint
and label details.

## AWS

### AWS EC2 service discovery

EC2 discovery refreshes instances every 60 seconds by default and accepts EC2 API
filters to keep large inventories efficient. It uses the AWS credential provider
chain, including environment credentials, shared profiles, SSO, container
credentials, instance roles, and optional role assumption with an external ID. Set
a region directly or use the selected AWS profile or EC2 instance metadata.
Targets default to the private IPv4 address, with the primary IPv6 address used
when a private IPv4 address is unavailable. Instance state, placement, networking,
lifecycle, and tags are available to relabeling.

Use the established `ec2_sd_configs` form:

```yaml
scrape_configs:
  - job_name: aws-ec2
    ec2_sd_configs:
      - region: us-east-1
        profile: production
        role_arn: arn:aws:iam::123456789012:role/PrometheusDiscovery
        external_id: monitoring-cluster
        refresh_interval: 1m
        port: 9100
        filters:
          - name: instance-state-name
            values: [running]
```

The unified AWS form selects the same EC2 discovery role:

```yaml
scrape_configs:
  - job_name: aws-ec2
    aws_sd_configs:
      - role: ec2
        region: us-east-1
        filters:
          - name: tag:Environment
            values: [production]
```

Both forms support a custom API endpoint and the shared HTTP settings for proxy,
TLS, and request headers. AWS request signing handles API authentication.
Availability zone IDs are populated when the AWS identity also has
`ec2:DescribeAvailabilityZones` permission.

### AWS ECS service discovery

ECS discovery refreshes running tasks every 60 seconds by default. It lists
clusters automatically or accepts selected cluster names and ARNs. Target metadata
includes cluster, service, task, launch and network details, task and service
tags, and EC2 host details for tasks running on EC2. Tasks using `awsvpc`
networking use the task network interface address. Bridge and host tasks use
their container instance address.

The dedicated form also supports `request_concurrency`, which defaults to 20 and
caps concurrent ECS API calls:

```yaml
scrape_configs:
  - job_name: aws-ecs
    ecs_sd_configs:
      - region: us-east-1
        profile: production
        clusters: [production]
        refresh_interval: 1m
        port: 9100
        request_concurrency: 20
```

The unified AWS form selects the ECS role and shares AWS credentials, region,
refresh, cluster, endpoint, and HTTP client settings:

```yaml
scrape_configs:
  - job_name: aws-ecs
    aws_sd_configs:
      - role: ecs
        region: us-east-1
        clusters: [production]
        port: 9100
```

ECS uses the same AWS credential provider chain, shared profiles, role assumption,
proxy, TLS, and signed request transport as EC2 discovery. The AWS identity needs
permission to list and describe clusters, services, and tasks. EC2-backed task
metadata also uses ECS container instance and EC2 instance or network interface
descriptions.

### AWS ElastiCache service discovery

ElastiCache discovery refreshes provisioned cache nodes and serverless cache
endpoints every 60 seconds by default. Each provisioned node uses its own AWS
endpoint address and port. Serverless caches use their primary endpoint. Cluster,
engine, encryption, node, usage-limit, and tag metadata is available for
relabeling. The `clusters` option can select cache resources by ARN, and
`request_concurrency` defaults to 10.

The dedicated form discovers resources in the configured region:

```yaml
scrape_configs:
  - job_name: aws-elasticache
    elasticache_sd_configs:
      - region: us-east-1
        profile: production
        refresh_interval: 1m
        request_concurrency: 10
```

The unified AWS form selects the ElastiCache role:

```yaml
scrape_configs:
  - job_name: aws-elasticache
    aws_sd_configs:
      - role: elasticache
        region: us-east-1
        clusters:
          - arn:aws:elasticache:us-east-1:123456789012:serverlesscache:production
```

The AWS identity needs permission to describe cache clusters and serverless caches
and list resource tags. ElastiCache shares the AWS credential chain, role
assumption, proxy, TLS, and signed transport used by the other AWS discovery
roles.

### AWS Lightsail service discovery

Lightsail discovery refreshes regional instances every 60 seconds by default.
Targets use each instance's private IPv4 address and include its availability
zone, blueprint, bundle, state, public IP, IPv6 addresses, and tags as relabelable
metadata.

Use `lightsail_sd_configs` for the dedicated form:

```yaml
scrape_configs:
  - job_name: aws-lightsail
    lightsail_sd_configs:
      - region: us-east-1
        profile: production
        refresh_interval: 1m
        port: 9100
```

The unified AWS form selects the Lightsail role:

```yaml
scrape_configs:
  - job_name: aws-lightsail
    aws_sd_configs:
      - role: lightsail
        region: us-east-1
        port: 9100
```

Lightsail shares the AWS credential provider chain, shared profiles, role
assumption, proxy, TLS, request headers, and signed request transport used by the
other AWS discovery roles.

### AWS MSK service discovery

MSK discovery refreshes provisioned Kafka cluster broker and controller endpoints
every 60 seconds by default. Targets use the configured port, which defaults to
`80`. Cluster versions, Kafka software configuration, open-monitoring status, node
details, endpoint indexes, and cluster tags are available as relabelable metadata.
Set `clusters` to a list of cluster ARNs to select specific clusters. By default,
discovery lists provisioned clusters in the configured region. Requests run with a
default concurrency of 10.

The dedicated form discovers clusters in the configured region:

```yaml
scrape_configs:
  - job_name: aws-msk
    msk_sd_configs:
      - region: us-east-1
        profile: production
        refresh_interval: 1m
        request_concurrency: 10
```

The unified AWS form selects the MSK role:

```yaml
scrape_configs:
  - job_name: aws-msk
    aws_sd_configs:
      - role: msk
        region: us-east-1
        clusters:
          - arn:aws:kafka:us-east-1:123456789012:cluster/production/abcd1234
```

The AWS identity needs permission to list clusters, describe selected clusters,
and list cluster nodes. MSK shares the AWS credential chain, role assumption,
proxy, TLS, and signed transport used by the other AWS discovery roles.

### AWS MQ service discovery

MQ discovery refreshes broker details every 60 seconds by default and creates one
target for each HTTPS broker endpoint. Set `scheme: https` on the scrape job so
Prometheus-compatible scrapes use the broker's metrics endpoint. Broker state,
engine, deployment, endpoint, encryption, replication, configuration, logging,
maintenance, and tag metadata are available for relabeling. Broker detail requests
use a default concurrency of 10.

The dedicated form discovers brokers in the configured region:

```yaml
scrape_configs:
  - job_name: aws-mq
    scheme: https
    mq_sd_configs:
      - region: us-east-1
        profile: production
        refresh_interval: 1m
        request_concurrency: 10
```

The unified AWS form selects the MQ role:

```yaml
scrape_configs:
  - job_name: aws-mq
    scheme: https
    aws_sd_configs:
      - role: mq
        region: us-east-1
```

The AWS identity needs permission to list brokers and describe broker details. MQ
shares the AWS credential chain, role assumption, proxy, TLS, and signed transport
used by the other AWS discovery roles.

### AWS RDS service discovery

RDS discovery refreshes DB clusters and their member instances every 60 seconds by
default. Each instance target uses the configured port (default `80`), and cluster
and instance endpoints, availability, engine, storage, monitoring, backup,
encryption, writer, and tag metadata are available for relabeling. Set `clusters`
to selected cluster ARNs and use `filters` to narrow the instances returned for
each cluster. Requests run with a default concurrency of 10.

The dedicated form discovers clusters in the configured region:

```yaml
scrape_configs:
  - job_name: aws-rds
    rds_sd_configs:
      - region: us-east-1
        profile: production
        refresh_interval: 1m
        port: 9100
        request_concurrency: 10
        filters:
          - name: engine
            values: [aurora-postgresql]
```

The unified AWS form selects the RDS role:

```yaml
scrape_configs:
  - job_name: aws-rds
    aws_sd_configs:
      - role: rds
        region: us-east-1
        clusters:
          - arn:aws:rds:us-east-1:123456789012:cluster:production
```

The AWS identity needs permission to describe DB clusters and instances. RDS
shares the AWS credential chain, role assumption, proxy, TLS, and signed transport
used by the other AWS discovery roles.

## Other cloud providers

### Azure service discovery

Azure discovery lists virtual machines and virtual machine scale set instances
every five minutes by default. It creates one target per allocated machine from
the private IP of its primary network interface. Relabeling can select a public IP
when that is the desired scrape route. Subscription, tenant, machine, operating
system, location, resource group, size, power state, scale set, tag, and IP
metadata are available during target relabeling.

The default `OAuth` method uses a service principal. Configure the subscription,
tenant, client, and secret, then choose a port or resource group as needed:

```yaml
scrape_configs:
  - job_name: azure-machines
    azure_sd_configs:
      - subscription_id: 00000000-0000-0000-0000-000000000000
        tenant_id: 11111111-1111-1111-1111-111111111111
        client_id: 22222222-2222-2222-2222-222222222222
        client_secret: application-secret
        resource_group: monitoring
        port: 9100
        refresh_interval: 5m
```

Azure discovery also supports `ManagedIdentity` with an optional user assigned
client ID, `WorkloadIdentity` for federated workloads, and `SDK` through the Azure
identity credential chain. `environment` selects `AzurePublicCloud` by default and
also accepts `AzureCloud`, `AzureChinaCloud`, `AzureGermanCloud`,
`AzureUSGovernment`, and `AzureUSGovernmentCloud`. The configured identity needs
read permissions for virtual machines, network interfaces, and virtual machine
scale sets. Shared HTTP settings support TLS, proxies, and custom headers. See the
[Azure identity
library](https://learn.microsoft.com/en-us/javascript/api/@azure/identity) and
[Azure Compute REST
API](https://learn.microsoft.com/en-us/rest/api/compute/virtual-machines/list-all)
for credential and API details.

### DigitalOcean service discovery

DigitalOcean discovery refreshes Droplets or Managed Databases every 60 seconds by
default. The `droplets` role uses each Droplet's public IPv4 address and exposes
its image, region, size, status, features, VPC, and tags for relabeling. The
`databases` role prefers the private connection host when one is available, and
exposes the cluster engine, version, region, size, node count, and tags. Both
roles use port `80` by default and support standard HTTP authentication, TLS,
proxies, and custom headers.

Use a read scoped DigitalOcean token through the shared authorization settings:

```yaml
scrape_configs:
  - job_name: digitalocean-droplets
    digitalocean_sd_configs:
      - role: droplets
        port: 9100
        refresh_interval: 1m
        authorization:
          credentials_file: /etc/prometheus/digitalocean-token
```

Managed Databases can be discovered in a separate job:

```yaml
scrape_configs:
  - job_name: digitalocean-databases
    digitalocean_sd_configs:
      - role: databases
        port: 9273
        authorization:
          credentials_file: /etc/prometheus/digitalocean-token
```

The token needs read access to Droplets and Managed Databases. See the
[DigitalOcean Droplet
API](https://docs.digitalocean.com/reference/api/reference/droplets/) and [Managed
Database API](https://docs.digitalocean.com/reference/api/reference/databases/)
for resource details.

### Google Compute Engine service discovery

GCE discovery lists instances in a project and zone every 60 seconds by default.
Each instance becomes a target at its primary network interface's private IPv4
address and the configured port. Relabeling can select the public IPv4 address
when that is the desired scrape route. Instance IDs, names, status, machine types,
network details, named interface addresses, project labels, metadata items, and
tags are available during target relabeling.

Configure the project and zone, then optionally filter the instance list and
choose a scrape port:

```yaml
scrape_configs:
  - job_name: gce-instances
    gce_sd_configs:
      - project: metrics-production
        zone: europe-west3-a
        filter: status = RUNNING
        port: 9100
        refresh_interval: 1m
        tag_separator: ","
```

GCE discovery uses Google Application Default Credentials with the Compute Engine
read-only scope. Local development can use `gcloud auth application-default
login`. Production workloads can use an attached service account with permission
to list Compute Engine instances. See [Application Default
Credentials](https://cloud.google.com/docs/authentication/application-default-credentials)
and the [Compute Engine instances
API](https://cloud.google.com/compute/docs/reference/rest/v1/instances/list) for
credential setup and filter syntax.

### Hetzner service discovery

Hetzner discovery supports both Cloud servers (`hcloud`) and dedicated Robot
servers (`robot`) with a 60-second refresh and port `80` by default. Cloud targets
use the public IPv4 address and include server, location, image, server type,
private network, and label metadata. Set `label_selector` to filter Cloud servers
at the API. Cloud authentication uses `HCLOUD_TOKEN` by default and also accepts
the shared HTTP authorization settings. Robot targets include server, data center,
product, cancellation, and IPv6 subnet metadata. Configure Robot credentials with
shared HTTP Basic authentication.

```yaml
scrape_configs:
  - job_name: hetzner-cloud
    hetzner_sd_configs:
      - role: hcloud
        port: 9100
        label_selector: "environment=production"
        bearer_token_file: /etc/prometheus/hetzner-cloud-token

  - job_name: hetzner-robot
    hetzner_sd_configs:
      - role: robot
        port: 9100
        http_config:
          basic_auth:
            username: robot-user
            password_file: /etc/prometheus/hetzner-robot-password
```

Both roles support shared TLS, proxies, redirects, and custom headers. See the
[Prometheus Hetzner configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#hetzner_sd_config),
[Hetzner Cloud API](https://docs.hetzner.cloud/reference/cloud), and [Robot
Webservice API](https://robot.hetzner.com/doc/webservice/en.html) for API details.

### IONOS Cloud service discovery

IONOS discovery lists the servers in one datacenter every 60 seconds by default
and creates one target for each server with configured NIC addresses. Targets use
the first NIC address and port `80` by default. Availability zone, server ID,
name, lifecycle, VM state, CPU family, server type, boot resources, all server
IPs, and IPs grouped by NIC name are available during relabeling. Server details
include NIC and volume data so target metadata covers network and boot
configuration.

Set the datacenter ID and choose a bearer token or Basic authentication through
the shared HTTP settings:

```yaml
scrape_configs:
  - job_name: ionos-servers
    ionos_sd_configs:
      - datacenter_id: 8feda53f-15f0-447f-badf-ebe32dad2fc0
        port: 9100
        refresh_interval: 1m
        bearer_token_file: /etc/prometheus/ionos-token
```

IONOS Cloud also accepts shared TLS, proxy, OAuth2, redirect, and custom-header
settings. See the [IONOS Cloud API
reference](https://api.ionos.com/docs/cloud/v6/), [IONOS Node SDK server
API](https://docs.ionos.com/nodejs-sdk/api/serversapi), and [Prometheus IONOS
configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#ionos_sd_config)
for API and authentication details.

### Linode service discovery

Linode discovery lists instances, IP details, and IPv6 ranges every 60 seconds by
default. Event polling avoids repeated inventory requests when the account has no
changes, with a complete refresh every ten quiet intervals. Each target uses the
first public IPv4 address and port `80` by default. Instance identity, image,
private and public IP addresses, reverse DNS names, region, type, state, tags,
group, GPU count, hypervisor, backups status, resource specifications, extra IPs,
and routed IPv6 ranges are available during relabeling.

Configure a token with `linodes:read_only` and `ips:read_only` permissions. Event
polling also uses `events:read_only`. When that scope is unavailable, discovery
refreshes the full inventory each interval. Set `LINODE_TOKEN` in the
process environment or provide a bearer token through shared HTTP settings:

```yaml
scrape_configs:
  - job_name: linode-instances
    linode_sd_configs:
      - region: us-east
        port: 9100
        refresh_interval: 1m
        tag_separator: ','
        bearer_token_file: /etc/prometheus/linode-api-token
```

Shared HTTP settings support TLS, proxies, redirects, OAuth2, and custom headers.
See the [Linode List Instances
API](https://techdocs.akamai.com/linode-api/reference/get-linode-instances), [List
IP Addresses API](https://techdocs.akamai.com/linode-api/reference/get-ips), [List
IPv6 Ranges
API](https://techdocs.akamai.com/linode-api/reference/get-ipv6-ranges), [List
Events API](https://techdocs.akamai.com/linode-api/reference/get-events), and
[Prometheus Linode configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#linode_sd_config)
for API and configuration details.

### OpenStack service discovery

OpenStack discovery supports Nova instances, Nova hypervisors, and Octavia load
balancers. Instance targets include each network-interface address, floating-IP
metadata, server labels, project, flavor, image, and status. Load balancers are
discovered when they expose a `PROMETHEUS` listener. The default refresh is 60
seconds, port is `80`, and endpoint selection uses the configured region and
availability interface.

Configure Keystone credentials directly or through the standard `OS_*` environment
variables. Password and application-credential secret files are supported. This
instance example selects the private service endpoints in one region:

```yaml
scrape_configs:
  - job_name: openstack-instances
    openstack_sd_configs:
      - identity_endpoint: https://identity.example.net/v3
        username: prometheus
        password_file: /etc/prometheus/openstack-password
        project_name: monitoring
        domain_name: Default
        role: instance
        region: RegionOne
        availability: internal
        all_tenants: false
        port: 9100
```

Use `role: hypervisor` for compute hosts or `role: loadbalancer` for Octavia
targets. TLS certificates and trust roots can be set with `tls_config`. See the
[Prometheus OpenStack configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#openstack_sd_config),
[Keystone Identity API](https://docs.openstack.org/api-ref/identity/v3/), [Nova
API](https://docs.openstack.org/api-ref/compute/), and [Octavia
API](https://docs.openstack.org/api-ref/load-balancer/v2/) for authentication,
resources, and metadata.

### Oracle Cloud Infrastructure service discovery

OCI discovery lists compute instances in configured compartments and resolves each
instance's primary VNIC. API-key authentication uses the OCI request signer.
Instance-principal authentication uses the credentials available to an OCI compute
instance. The default target port is `80` and the refresh interval defaults to 60
seconds.

```yaml
scrape_configs:
  - job_name: oci-compute
    oci_sd_configs:
      - auth: api_key
        tenancy: ocid1.tenancy.oc1..example
        user: ocid1.user.oc1..example
        fingerprint: 01:23:45:67:89:ab:cd:ef
        key_file: /etc/prometheus/oci-api-key.pem
        region: eu-frankfurt-1
        compartments:
          - ocid1.compartment.oc1..example
        refresh_interval: 1m
        port: 9100
```

Set `key_passphrase` or `key_passphrase_file` for an encrypted API key. Choose
`auth: instance_principal` with a region to use the compute instance's principal.
When `compartments` is empty, discovery walks the active compartments accessible
from the tenancy root. Set an explicit list to scan those compartments directly.

Targets prefer the primary VNIC's private IP, then its public IP, and then its
first sorted IPv6 address. Relabeling can select from `__meta_oci_private_ip`,
`__meta_oci_public_ip`, and the comma-wrapped `__meta_oci_ipv6_addresses` label.
Instance identity, state, shape, region, availability and fault domains, primary
VNIC metadata, freeform tags, and scalar defined tags are available through
`__meta_oci_*` labels. Shared HTTP settings support TLS, proxies, and custom
headers. See the [Prometheus OCI configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#oci_sd_config),
[OCI request-signing
guide](https://docs.oracle.com/en-us/iaas/Content/API/Concepts/signingrequests.htm),
and [instance-principal
guide](https://docs.oracle.com/en-us/iaas/Content/Identity/Tasks/callingservicesfrominstances.htm)
for authentication and API details.

### Outscale service discovery

Outscale discovery reads virtual machines from the regional API using Signature
Version 4 authentication. The default region is `eu-west-2`, the API endpoint is
derived from the region, and the refresh interval defaults to 60 seconds.
Configure an access key and either a secret key or a path to a secret key file.

```yaml
scrape_configs:
  - job_name: outscale-vms
    outscale_sd_configs:
      - region: eu-west-2
        access_key: replace-with-access-key
        secret_key_file: /etc/prometheus/outscale-secret
        refresh_interval: 1m
        port: 9100
```

VM targets prefer the private IP address and fall back to the public IP address.
Relabeling can select another address. Discovery exposes the instance ID, region,
state, placement subregion, available IPs, and sanitized VM tags as
`__meta_outscale_vm_*` labels. HTTP settings support TLS, proxies, and custom
headers. See the [Prometheus Outscale configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#outscale_sd_config)
and [Outscale signature
documentation](https://docs.outscale.com/en/userguide/About-Signatures-of-API-Requests.html)
for configuration and API details.

### OVHcloud service discovery

OVHcloud discovery supports `vps` and `dedicated_server` resources, using the
public IPv4 address by default and IPv6 when an IPv4 address is unavailable. The
endpoint defaults to `ovh-eu` and the refresh interval defaults to 60 seconds. API
calls use the application key, application secret, and consumer key, with
timestamp correction from OVHcloud's server time.

```yaml
scrape_configs:
  - job_name: ovh-vps
    ovhcloud_sd_configs:
      - endpoint: ovh-eu
        service: vps
        application_key: replace-with-application-key
        application_secret: replace-with-application-secret
        consumer_key: replace-with-consumer-key
        refresh_interval: 1m
```

VPS and dedicated server details are exposed through `__meta_ovhcloud_*` labels,
including service state, datacenter, model, storage, memory, network addresses,
and server identifiers. Shared HTTP settings provide TLS, proxy, and header
configuration. OVHcloud public cloud instances can be discovered with the
[OpenStack service discovery
configuration](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#openstack_sd_config).
See the [Prometheus OVHcloud configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#ovhcloud_sd_config)
and [OVHcloud API console](https://api.eu.ovhcloud.com/console/) for endpoint and
API details.

### Scaleway service discovery

Scaleway discovery supports the upstream `instance` and `baremetal` roles, with a
60-second refresh interval and port `80` by default. Both roles support a project,
zone, name filter, and tag filters. Instance targets use the first available
private IPv4, public IPv4, or public IPv6 address. If a private NIC only exposes
its address through IPAM, discovery resolves the address there. Bare metal targets
use public IPv4, then public IPv6. Labels expose each role's IDs, project, zone,
status, tags, and networking details, plus instance image, location, security
group, hardware type, and bare metal offer and operating system details.

Set the access key and secret key or secret key file for the Scaleway project:

```yaml
scrape_configs:
  - job_name: scaleway-instances
    scaleway_sd_configs:
      - role: instance
        project_id: 00000000-0000-0000-0000-000000000000
        zone: fr-par-1
        access_key: SCWXXXXXXXXXXXXXXXXX
        secret_key_file: /etc/prometheus/scaleway-secret-key
        name_filter: metrics
        tags_filter: [monitoring]
        port: 9100
        refresh_interval: 1m
  - job_name: scaleway-baremetal
    scaleway_sd_configs:
      - role: baremetal
        project_id: 00000000-0000-0000-0000-000000000000
        zone: fr-par-1
        access_key: SCWXXXXXXXXXXXXXXXXX
        secret_key_file: /etc/prometheus/scaleway-secret-key
```

The API URL defaults to `https://api.scaleway.com`. Shared HTTP settings support
TLS, proxies, redirects, OAuth2, and custom headers. See the [Scaleway Instance
API](https://www.scaleway.com/en/developers/api/instance), [Bare Metal
API](https://www.scaleway.com/en/developers/api/baremetal), [IPAM
API](https://www.scaleway.com/en/developers/api/ipam), and [Prometheus Scaleway
configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#scaleway_sd_config)
for request and label details.

### STACKIT service discovery

STACKIT discovery lists servers from one IaaS project. The region defaults to
`eu01`, the endpoint is derived from the region, the target port defaults to `80`,
and the refresh interval defaults to 60 seconds.

```yaml
scrape_configs:
  - job_name: stackit-servers
    stackit_sd_configs:
      - project: project-id
        region: eu01
        service_account_key_path: /etc/prometheus/stackit-service-account-key.json
        refresh_interval: 1m
        port: 9100
```

Service-account key JSON contains `credentials.kid`, `iss`, `sub`, and `aud`. A
generated key can also carry `credentials.privateKey`. Supply
`service_account_key` for inline JSON, `private_key` or `private_key_path` for a
separate signing key, or `credentials_file_path` for a STACKIT credentials file.
The existing `http_config` supports OAuth2 bearer tokens, TLS, proxies, and custom
headers.

Targets use the first available public IPv4 address or, when no public address is
available, the first private IPv4 address. Relabeling can select an individual
private address. The `__meta_stackit_*` labels include project, server identity
and state, availability zone, machine type, public and per-network private IPv4
addresses, and string-valued server labels. See the [Prometheus STACKIT
configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#stackit_sd_config),
the [STACKIT IaaS server-list
API](https://docs.api.eu01.stackit.cloud/documentation/iaas/version/v1#tag/Servers/operation/v1ListServersInProject),
and the [STACKIT service-account
documentation](https://docs.stackit.cloud/platform/access-and-identity/service-accounts/access-a-service-with-a-service-account/)
for configuration, API fields, and authentication.

### Triton service discovery

Triton discovery supports container and compute-node roles. It polls the
configured Container Monitor endpoint over HTTPS every 60 seconds by default. The
API port defaults to 9163 and the discovery API version defaults to 1.

```yaml
scrape_configs:
  - job_name: triton-containers
    triton_sd_configs:
      - account: monitoring
        role: container
        endpoint: cmon.us-east-3b.triton.zone
        dns_suffix: us-east-3b.triton.zone
        groups: [production, metrics]
        port: 9163
```

Container targets use their VM UUID under the configured DNS suffix. Compute-node
targets use each server UUID with the same suffix. The metadata labels include
machine identity, alias, brand, image, server ID, and container groups where
available. Configure `tls_config` to use a custom CA or client certificate. See
the [Prometheus Triton configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#triton_sd_config)
for roles and endpoint settings.

### Vultr service discovery

Vultr discovery lists Cloud Compute instances every 60 seconds by default and
follows the API cursor to collect every page. Each target uses the main IPv4
address and port `80` by default. Instance ID, label, operating system, region,
plan, IPv4 and IPv6 addresses, internal address, hostname, server status, CPU,
memory, disk, bandwidth, features, and tags are available during relabeling.

Set `VULTR_API_KEY` in the process environment or provide the token through shared
HTTP settings:

```yaml
scrape_configs:
  - job_name: vultr-instances
    vultr_sd_configs:
      - port: 9100
        refresh_interval: 1m
        bearer_token_file: /etc/prometheus/vultr-api-token
```

Shared HTTP settings support TLS, proxies, redirects, OAuth2, and custom headers.
See the [Vultr List Instances
API](https://www.vultr.com/api/#tag/instances/operation/list-instances) and
[Prometheus Vultr configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#vultr_sd_config)
for request and response details.

## Registries and control planes

### Eureka service discovery

Eureka discovery reads the application registry every 30 seconds by default and
accepts JSON or XML responses. Each registered instance becomes a target at its
hostname and Eureka port, with port `80` as the fallback. Relabeling can use
application name, instance ID, hostname, IP and VIP addresses, instance status,
HTTP and HTTPS ports, data center information, and instance metadata.

Configure the Eureka server URL. Shared HTTP settings provide authentication, TLS,
proxies, OAuth2, and custom headers:

```yaml
scrape_configs:
  - job_name: eureka-services
    eureka_sd_configs:
      - server: http://localhost:8761/eureka
        refresh_interval: 30s
        http_config:
          basic_auth:
            username: prometheus
            password_file: /etc/prometheus/eureka-password
```

See the [Eureka REST
operations](https://github.com/Netflix/eureka/wiki/eureka-rest-operations) and
[Prometheus Eureka configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#eureka_sd_config)
for endpoint and label details.

### Kuma service discovery

Kuma discovery polls the Monitoring Assignment Discovery Service (MADS) over the
xDS v3 REST/JSON API. It asks the control plane for an updated view every 15
seconds by default and allows each fetch to wait up to two minutes.

```yaml
scrape_configs:
  - job_name: kuma-dataplanes
    kuma_sd_configs:
      - server: http://kuma-control-plane:5676
        client_id: prometheus-eu
        refresh_interval: 15s
        fetch_timeout: 2m
```

Every assigned metrics endpoint becomes a scrape target. Relabeling can use the
mesh, service, dataplane name, and sanitized assignment or target labels exposed
as `__meta_kuma_*` labels. Target-provided scheme and metrics path are honored.
Shared HTTP settings support authentication, TLS, proxies, and custom headers. See
the [Prometheus Kuma configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#kuma_sd_config)
and [Kuma observability guide](https://kuma.io/docs/3.0.x/explore/observability/)
for MADS setup and target details.

### PuppetDB service discovery

PuppetDB discovery runs a Puppet Query Language query against the v4 resource
endpoint every 60 seconds by default. Each result creates a target at
`certname:port`, with query, certname, resource hash, type, title, exported state,
tags, manifest file, and environment metadata. Configure standard HTTP
authentication and TLS with shared client settings:

```yaml
scrape_configs:
  - job_name: puppet-resources
    puppetdb_sd_configs:
      - url: https://puppetdb.example.net:8081
        query: 'resources[certname, type, title] { type = "Class" }'
        port: 9100
        refresh_interval: 1m
        http_config:
          basic_auth:
            username: prometheus
            password_file: /etc/prometheus/puppetdb-password
```

Set `include_parameters: true` to expose scalar values, lists, and nested resource
parameters as relabeling labels. The default is `false`. See the [Prometheus
PuppetDB configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#puppetdb_sd_config)
and [PuppetDB PQL
API](https://puppet.com/docs/puppetdb/latest/api/query/v4/pql.html) for query and
metadata details.

### Uyuni service discovery

Uyuni discovery logs in through the XML-RPC API, refreshes the system groups and
monitoring endpoints, and creates one target for each configured endpoint. It
renews the API token halfway through its 10-minute lifetime. The default refresh
is 60 seconds and the default entitlement is `monitoring_entitled`.

```yaml
scrape_configs:
  - job_name: uyuni-exporters
    uyuni_sd_configs:
      - server: https://uyuni.example.net
        username: prometheus
        password: replace-with-password
        separator: ","
        http_config:
          tls_config:
            ca_file: /etc/prometheus/uyuni-ca.pem
```

Targets expose the minion hostname, primary FQDN, system ID, system groups,
endpoint name, exporter, proxy module, metrics path, and HTTP scheme as
`__meta_uyuni_*` labels. Shared HTTP settings support authentication, TLS,
proxies, and custom headers. See the [Prometheus Uyuni configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#uyuni_sd_config)
and [Uyuni monitoring endpoint
API](https://www.uyuni-project.org/uyuni-docs-api/uyuni/api/system.monitoring.html)
for configuration and API details.

### ZooKeeper Nerve and Serverset discovery

Nerve and Serverset discovery read JSON member records from ZooKeeper paths. Paths
can name a single service or the root of a nested service tree. Child and data
watches keep scrape targets current as members change. The default connection
timeout is 10 seconds.

The ZooKeeper client is an optional runtime integration. Install it in the
application with `npm install zookeeper`; on Linux, its native build uses Python
3, `make`, and a C/C++ compiler.

```yaml
scrape_configs:
  - job_name: nerve-services
    nerve_sd_configs:
      - servers: [zk-1.example.net:2181, zk-2.example.net:2181]
        paths: [/nerve/services]
        timeout: 10s
  - job_name: finagle-serverset
    serverset_sd_configs:
      - servers: [zk-1.example.net:2181, zk-2.example.net:2181]
        paths: [/services/metrics]
        timeout: 10s
```

Nerve targets use each member's host and port and expose the node path, endpoint
host and port, and endpoint name as `__meta_nerve_*` labels. Serverset targets use
the default service endpoint and expose named additional endpoints, member status,
shard, and node path as `__meta_serverset_*` labels. IPv6 hosts are formatted as
bracketed host and port addresses. See the [Prometheus Nerve configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#nerve_sd_config),
[Prometheus Serverset configuration
reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#serverset_sd_config),
and [ZooKeeper programmer
guide](https://zookeeper.apache.org/doc/current/zookeeperProgrammers.html) for
member formats and watch behavior.
