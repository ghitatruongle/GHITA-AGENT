import Docker from 'dockerode';
import type {
  SandboxServiceConfig,
  ContainerInfo,
  PortMapping,
  VolumeMount,
  ResourceLimits,
  ContainerStats,
} from './types.js';
import {
  GHITA_SANDBOX_LABEL,
  DEFAULT_RESOURCE_LIMITS,
  DEFAULT_HEALTH_CHECK_INTERVAL_MS,
  DEFAULT_HEALTH_CHECK_RETRIES,
} from './types.js';
import { SandboxLogger } from './sandboxLogger.js';
import { randomBytes } from 'node:crypto';

/** Host paths that must never be mountable into a sandbox container. */
const FORBIDDEN_HOST_PATHS = [
  '/etc',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/root',
  '/var/run/docker.sock',
  '/run/docker.sock',
  '\\\\.\\pipe\\docker_engine',
  'c:/windows',
  'c:/windows/system32',
] as const;

/** Exact-string host roots that are refused (never prefix-matched). */
const FORBIDDEN_HOST_ROOTS = ['/', 'c:'] as const;

function assertSafeHostPath(hostPath: string): void {
  if (!hostPath || typeof hostPath !== 'string') {
    throw new Error('Sandbox volume mount requires a host path.');
  }
  // Traversal would let a tool escape whatever directory the caller intended.
  if (hostPath.includes('..')) {
    throw new Error(`Refusing sandbox mount with path traversal: ${hostPath}`);
  }
  const normalized = hostPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (normalized === '') {
    throw new Error('Refusing sandbox mount of the filesystem root.');
  }
  if ((FORBIDDEN_HOST_ROOTS as readonly string[]).includes(normalized)) {
    throw new Error(`Refusing sandbox mount of protected host path: ${hostPath}`);
  }
  for (const forbidden of FORBIDDEN_HOST_PATHS) {
    const f = forbidden.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (normalized === f || normalized.startsWith(`${f}/`)) {
      throw new Error(`Refusing sandbox mount of protected host path: ${hostPath}`);
    }
  }
}

function assertSafeContainerPath(containerPath: string): void {
  if (!containerPath || !containerPath.startsWith('/')) {
    throw new Error(`Sandbox mount target must be an absolute path: ${containerPath}`);
  }
  if (containerPath.includes('..')) {
    throw new Error(`Refusing sandbox mount target with traversal: ${containerPath}`);
  }
}

/**
 * DSO — Dynamic Sandbox Orchestrator
 *

 */
export class DSOOrchestrator {
  private docker: Docker;
  private logger: SandboxLogger;
  private sandboxId: string;
  private networks: Map<string, string> = new Map(); // name → networkId
  private containers: Map<string, ContainerInfo> = new Map(); // containerId → info

  constructor(dockerSocket?: string) {
    this.docker = dockerSocket ? new Docker({ socketPath: dockerSocket }) : new Docker();
    this.logger = new SandboxLogger();
    this.sandboxId = randomBytes(8).toString('hex');
  }

  /**

   * @returns Network ID
   */
  async createNetwork(name: string): Promise<string> {
    const networkName = `ghita-${this.sandboxId}-${name}`;

    const existing = this.networks.get(name);
    if (existing) {
      return existing;
    }

    try {
      // The sandbox network is for sandbox↔sandbox traffic only. It is NOT
      // bridged to the outside world: `Internal: true` removes the gateway, and
      // ICC stays off so one compromised container cannot reach its neighbours.
      // Containers that genuinely need egress get an explicit allowNetwork
      // container config, which is a separate reviewable decision.
      const network = await this.docker.createNetwork({
        Name: networkName,
        Driver: 'bridge',
        Internal: true,
        Labels: {
          [GHITA_SANDBOX_LABEL]: this.sandboxId,
          'ghita-network-role': name,
        },
        Options: {
          'com.docker.network.bridge.enable_icc': 'false',
          'com.docker.network.bridge.enable_ip_masquerade': 'false',
        },
      });

      const networkId = network.id;
      this.networks.set(name, networkId);
      this.logger.log({
        containerId: networkId,
        containerName: networkName,
        event: 'start',
        message: `Network "${networkName}" created successfully`,
        timestamp: new Date(),
      });

      return networkId;
    } catch (err: unknown) {
      const error = err as Error;
      if ((error as unknown as Record<string, unknown>).statusCode === 409) {
        const networks = await this.docker.listNetworks({
          filters: { name: [networkName] },
        });
        if (networks.length > 0) {
          const networkId = networks[0]?.Id || '';
          this.networks.set(name, networkId);
          return networkId;
        }
      }
      throw new Error(`Failed to create network "${name}": ${error.message}`);
    }
  }

  /**

   * @returns ContainerInfo
   */
  async spawnContainer(config: SandboxServiceConfig): Promise<ContainerInfo> {
    const containerName = `ghita-${this.sandboxId}-${config.name}`;
    const limits = { ...DEFAULT_RESOURCE_LIMITS, ...config.limits };

    await this.pullImage(config.image);

    const hostConfig: Docker.HostConfig = {
      
      NanoCpus: Math.floor(limits.cpuCores * 1e9),
      Memory: limits.memoryMb * 1024 * 1024, // Convert MB → bytes
      MemorySwap: limits.memoryMb * 1024 * 1024, // Không dùng swap

      Binds: this.buildVolumeBinds(config.volumes),

      PortBindings: this.buildPortBindings(config.ports),

      AutoRemove: false, // Giữ lại để inspect logs

      RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },

      // Drop every Linux capability and forbid regaining them. A sandbox that
      // starts as root inside its own namespace still cannot chown/mount/…
      // the host or escape via setuid helpers.
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],

      // Read-only root filesystem is opt-out rather than opt-in so a container
      // that never asked for writes cannot scribble on its image layer.
      ReadonlyRootfs: config.readOnlyRootfs !== false,

      // No host PID/network/IPC namespaces. This is what actually contains a
      // container breakout attempt to the sandbox, not the network flags alone.
      PidMode: undefined,
      IpcMode: 'private',
      Privileged: false,
    };

    const container = await this.docker.createContainer({
      Image: config.image,
      name: containerName,
      Env: this.buildEnvVars(config.env),
      Cmd: config.command,
      Labels: {
        
        [GHITA_SANDBOX_LABEL]: this.sandboxId,
        'ghita-service-name': config.name,
        'ghita-created-at': new Date().toISOString(),
      },
      HostConfig: hostConfig,
      NetworkingConfig: {
        EndpointsConfig: {}, // Sẽ connect network sau
      },
    });

    // Start container
    await container.start();

    if (this.networks.size > 0) {
      const networkName = Array.from(this.networks.keys())[0];
      const networkId = networkName ? this.networks.get(networkName) || '' : '';
      if (networkId) {
        const network = this.docker.getNetwork(networkId);
        await network.connect({
          Container: container.id,
          EndpointConfig: {
            Aliases: [config.name], // Cho phép gọi bằng tên service
          },
        });
      }
    }

    const info: ContainerInfo = {
      id: container.id,
      name: containerName,
      image: config.image,
      status: 'running',
      ports: config.ports || [],
      networkId: Array.from(this.networks.values())[0],
      createdAt: new Date(),
      labels: {
        [GHITA_SANDBOX_LABEL]: this.sandboxId,
        'ghita-service-name': config.name,
      },
    };

    this.containers.set(container.id, info);

    // Log
    this.logger.log({
      containerId: container.id,
      containerName,
      event: 'start',
      message: `Container "${containerName}" started from image "${config.image}"`,
      metadata: { ports: config.ports, limits },
      timestamp: new Date(),
    });

    if (config.healthCheck) {
      await this.waitForHealthy(container.id, config);
    } else if (config.startupTimeoutMs) {
      
      await this.sleep(Math.min(config.startupTimeoutMs, 5000));
    }

    return info;
  }

  private buildVolumeBinds(volumes?: VolumeMount[]): string[] {
    if (!volumes || volumes.length === 0) return [];

    // Every bind is attacker-adjacent input (a tool call can suggest a mount).
    // Rules: absolute path, no traversal, no host-critical paths, no docker
    // socket, and read-only unless the caller explicitly asked otherwise.
    return volumes.map((v) => {
      assertSafeHostPath(v.hostPath);
      assertSafeContainerPath(v.containerPath);
      return `${v.hostPath}:${v.containerPath}${v.readOnly === false ? '' : ':ro'}`;
    });
  }

  private buildPortBindings(ports?: PortMapping[]): Docker.PortMap {
    if (!ports || ports.length === 0) return {};

    const bindings: Docker.PortMap = {};
    for (const p of ports) {
      const key = `${p.containerPort}/${p.protocol || 'tcp'}`;
      bindings[key] = [
        {
          // Loopback only: a sandbox port must never be reachable from the LAN
          // just because a tool asked to expose it.
          HostIp: '127.0.0.1',
          HostPort: String(p.hostPort || ''),
        },
      ];
    }
    return bindings;
  }

  async cleanupOrphans(): Promise<number> {
    try {
      const containers = await this.docker.listContainers({
        all: true,
        filters: {
          label: [GHITA_SANDBOX_LABEL],
        },
      });

      let cleaned = 0;
      for (const containerInfo of containers) {
        
        if (containerInfo.Labels[GHITA_SANDBOX_LABEL] === this.sandboxId) {
          continue;
        }

        try {
          const container = this.docker.getContainer(containerInfo.Id);

          if (containerInfo.State === 'running') {
            await container.stop({ t: 5 }); // Grace timeout 5s
          }

          await container.remove({ force: true, v: true });
          cleaned++;

          this.logger.log({
            containerId: containerInfo.Id,
            containerName: containerInfo.Names?.[0] || 'unknown',
            event: 'stop',
            message: `Orphan container cleaned up (sandbox ${
              containerInfo.Labels[GHITA_SANDBOX_LABEL]
            })`,
            timestamp: new Date(),
          });
        } catch (err: unknown) {
          this.logger.log({
            containerId: containerInfo.Id,
            containerName: containerInfo.Names?.[0] || 'unknown',
            event: 'error',
            message: `Failed to cleanup orphan: ${(err as Error).message}`,
            timestamp: new Date(),
          });
        }
      }

      // Cleanup orphan networks
      await this.cleanupOrphanNetworks();

      return cleaned;
    } catch (err: unknown) {
      this.logger.log({
        containerId: 'system',
        containerName: 'dso-orchestrator',
        event: 'error',
        message: `Orphan cleanup failed: ${(err as Error).message}`,
        timestamp: new Date(),
      });
      return 0;
    }
  }

  private async cleanupOrphanNetworks(): Promise<void> {
    try {
      const networks = await this.docker.listNetworks({
        filters: {
          label: [GHITA_SANDBOX_LABEL],
        },
      });

      for (const net of networks) {
        if (net.Labels && net.Labels[GHITA_SANDBOX_LABEL] === this.sandboxId) continue;

        try {
          const network = this.docker.getNetwork(net.Id);
          await network.remove();
        } catch {
          // Network đang được sử dụng bởi container khác — bỏ qua
        }
      }
    } catch {
      // Ignore network cleanup errors
    }
  }

  async getResourceLimits(containerId: string): Promise<ResourceLimits> {
    const container = this.docker.getContainer(containerId);
    const inspect = await container.inspect();

    return {
      cpuCores: (inspect.HostConfig.NanoCpus || 0) / 1e9,
      memoryMb: (inspect.HostConfig.Memory || 0) / (1024 * 1024),
    };
  }

  // Stats & Monitoring
  
  async getStats(containerId: string): Promise<ContainerStats> {
    const container = this.docker.getContainer(containerId);
    const stats = await container.stats({ stream: false });

    const cpuDelta =
      stats.cpu_stats.cpu_usage.total_usage - stats.precpu_stats.cpu_usage.total_usage;
    const systemDelta = stats.cpu_stats.system_cpu_usage - stats.precpu_stats.system_cpu_usage;
    const cpuCount = stats.cpu_stats.online_cpus || 1;
    const cpuPercent = systemDelta > 0 ? (cpuDelta / systemDelta) * cpuCount * 100 : 0;

    return {
      containerId,
      cpuPercent: Math.round(cpuPercent * 100) / 100,
      memoryUsageMb: Math.round(((stats.memory_stats.usage || 0) / (1024 * 1024)) * 100) / 100,
      memoryLimitMb: Math.round(((stats.memory_stats.limit || 0) / (1024 * 1024)) * 100) / 100,
      networkRxBytes: Object.values(stats.networks || {}).reduce(
        (sum: number, net: Record<string, unknown>) => sum + ((net.rx_bytes as number) || 0),
        0,
      ),
      networkTxBytes: Object.values(stats.networks || {}).reduce(
        (sum: number, net: Record<string, unknown>) => sum + ((net.tx_bytes as number) || 0),
        0,
      ),
      blockReadBytes:
        (stats.blkio_stats?.io_service_bytes_recursive?.find(
          (b: unknown) => (b as Record<string, unknown>).op === 'Read',
        )?.value as number) || 0,
      blockWriteBytes:
        (stats.blkio_stats?.io_service_bytes_recursive?.find(
          (b: unknown) => (b as Record<string, unknown>).op === 'Write',
        )?.value as number) || 0,
      timestamp: new Date(),
    };
  }

  getSandboxId(): string {
    return this.sandboxId;
  }

  async getSandboxStats(): Promise<{
    sandboxId: string;
    networkCount: number;
    containerCount: number;
    containers: ContainerInfo[];
    networks: string[];
  }> {
    const containers = Array.from(this.containers.values());
    const networks = Array.from(this.networks.keys());

    return {
      sandboxId: this.sandboxId,
      networkCount: this.networks.size,
      containerCount: this.containers.size,
      containers,
      networks,
    };
  }

  async listContainers(): Promise<unknown[]> {
    try {
      const containers = await this.docker.listContainers({
        all: true,
        filters: {
          label: [GHITA_SANDBOX_LABEL],
        },
      });
      return containers;
    } catch (err) {
      return [];
    }
  }

  getContainers(): ContainerInfo[] {
    return Array.from(this.containers.values());
  }

  getContainerByName(serviceName: string): ContainerInfo | undefined {
    for (const info of this.containers.values()) {
      if (info.labels['ghita-service-name'] === serviceName) {
        return info;
      }
    }
    return undefined;
  }

  // Destroy & Cleanup
  
  async destroy(containerId: string): Promise<void> {
    const info = this.containers.get(containerId);
    if (!info) return;

    try {
      const container = this.docker.getContainer(containerId);

      if (info.status === 'running') {
        await container.stop({ t: 5 }).catch(() => {});
      }

      // Remove container
      await container.remove({ force: true, v: true }).catch(() => {});

      info.status = 'stopped';
      this.containers.delete(containerId);

      this.logger.log({
        containerId,
        containerName: info.name,
        event: 'stop',
        message: `Container "${info.name}" destroyed`,
        timestamp: new Date(),
      });
    } catch (err: unknown) {
      this.logger.log({
        containerId,
        containerName: info.name,
        event: 'error',
        message: `Failed to destroy container: ${(err as Error).message}`,
        timestamp: new Date(),
      });
    }
  }

  async destroyAll(): Promise<void> {
    
    const containerIds = Array.from(this.containers.keys());
    for (const id of containerIds) {
      await this.destroy(id);
    }

    // Remove networks
    for (const [name, networkId] of this.networks) {
      try {
        const network = this.docker.getNetwork(networkId);
        await network.remove();
        this.logger.log({
          containerId: networkId,
          containerName: `network-${name}`,
          event: 'stop',
          message: `Network "${name}" removed`,
          timestamp: new Date(),
        });
      } catch {
        // Network đang được sử dụng
      }
    }

    this.networks.clear();
    this.containers.clear();
  }

  // Helpers
  
  private buildEnvVars(env?: Record<string, string>): string[] {
    if (!env) return [];
    return Object.entries(env).map(([key, value]) => `${key}=${value}`);
  }

  private async pullImage(image: string): Promise<void> {
    try {
      
      const images = await this.docker.listImages({
        filters: { reference: [image] },
      });

      if (images.length > 0) return;

      // Pull image
      const stream = await this.docker.pull(image);
      await new Promise<void>((resolve, reject) => {
        this.docker.modem.followProgress(stream, (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        });
      });
    } catch (err: unknown) {
      const error = err as Error;
      if (!error.message?.includes('No such image')) {
        throw new Error(`Failed to pull image "${image}": ${error.message}`);
      }
    }
  }

  private async waitForHealthy(containerId: string, config: SandboxServiceConfig): Promise<void> {
    const hc = config.healthCheck;
    if (!hc) throw new Error('Health check config is required');
    const interval = hc.intervalMs || DEFAULT_HEALTH_CHECK_INTERVAL_MS;
    const maxRetries = hc.retries || DEFAULT_HEALTH_CHECK_RETRIES;

    for (let i = 0; i < maxRetries; i++) {
      try {
        
        // container endpoint previously blocked spawnContainer forever.
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        let resp: Response;
        try {
          resp = await fetch(hc.url, { signal: controller.signal });
        } finally {
          clearTimeout(timer);
        }
        if (resp.ok) {
          this.logger.log({
            containerId,
            containerName: `ghita-${this.sandboxId}-${config.name}`,
            event: 'health',
            message: `Health check passed for "${config.name}" (attempt ${i + 1})`,
            timestamp: new Date(),
          });
          return;
        }
      } catch {
        // Container chưa sẵn sàng
      }
      await this.sleep(interval);
    }

    throw new Error(`Health check failed for "${config.name}" after ${maxRetries} attempts`);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
