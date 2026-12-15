/** Child-process `UnitRunner`: spawn, messaging, exit tracking. */

import type { ChildProcess } from 'node:child_process';
import { warnedTsconfigs } from '../../config/tsconfig.ts';
import { InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import type { HostReservation, ReserveHost } from '@e2e-dev/core/lib/run/reservations';
import type { ServiceCaller } from '../services.ts';
import type { SpawnUnitRunner, UnitRunner, UnitRunnerEvents } from '../unit-runner.ts';
import { acquireWorker } from './prewarm.ts';
import type {
  ChildProcessInbound,
  ChildProcessOutbound,
  MainToWorker,
  WorkerBootstrap,
} from './protocol.ts';

/** Run-wide settings every child-process worker boots with. */
export type ChildProcessSpawnOptions = Omit<WorkerBootstrap, 'targetName' | 'workerSlot' | 'resource'> & {
  /** The environment every worker process is spawned with. */
  readonly env: NodeJS.ProcessEnv;
  /** The entry of what the target's engine prepared that the worker in `workerSlot` starts with; see `WorkerBootstrap.resource`. */
  readonly resourceFor: (targetName: string, workerSlot: number) => WorkerBootstrap['resource'];
  readonly reserveHost: ReserveHost;
  /** Handles a worker's call to a service function. */
  readonly callService: ServiceCaller;
};

/** Creates the spawn factory the scheduler uses for child-process execution. */
export function childProcessSpawner(options: ChildProcessSpawnOptions): SpawnUnitRunner {
  const { env, resourceFor, callService, reserveHost, ...bootstrap } = options;
  return (targetName, workerSlot, events) => {
    return new ChildProcessRunner(
      { ...bootstrap, targetName, workerSlot, resource: resourceFor(targetName, workerSlot) },
      { projectRoot: bootstrap.projectRoot, env, callService, reserveHost },
      events,
    );
  };
}

/** One live worker process bound to a single target. */
class ChildProcessRunner implements UnitRunner {
  readonly exit: Promise<void>;
  private readonly child: ChildProcess;
  private exited = false;

  constructor(
    bootstrap: WorkerBootstrap,
    spawn: Pick<ChildProcessSpawnOptions, 'projectRoot' | 'env' | 'callService' | 'reserveHost'>,
    events: UnitRunnerEvents,
  ) {
    const child = acquireWorker(spawn.projectRoot, spawn.env);
    if (child === undefined) throw new InfrastructureError('WORKER_ENTRY_MISSING', 'e2e worker entry module not found');
    this.child = child;
    const hosts = new Map<number, HostReservation>();
    this.child.on('message', (message) => {
      const outbound = message as ChildProcessOutbound;

      if (outbound.type === 'reserve-host') {
        const { id, engine, target } = outbound;
        const host = spawn.reserveHost(engine, target);
        hosts.set(id, host);
        void host.ready.then((held) => {
          if (hosts.has(id)) this.post({ type: 'host-ready', id, held });
        });
        return;
      }
      if (outbound.type === 'commit-host') {
        hosts.get(outbound.id)?.commit(outbound.allocation);
        return;
      }
      if (outbound.type === 'release-host') {
        hosts.get(outbound.id)?.release();
        hosts.delete(outbound.id);
        return;
      }
      if (outbound.type !== 'service-call') {
        events.onMessage(outbound);

        return;
      }

      // Handle service calls directly in the runner process so they don't reach the scheduler.
      void spawn
        .callService(outbound.call, outbound.args)
        .then((reply) => this.post({ type: 'service-reply', requestId: outbound.requestId, reply }));
    });
    this.exit = new Promise<void>((resolve) => {
      // 'close', not 'exit': it fires once the IPC channel has drained, so
      // every message the worker sent (its shutdown-done included) has been
      // delivered before the scheduler treats the worker as gone.
      this.child.once('close', (code, signal) => {
        this.exited = true;
        // A crashed worker may still hold a turn to provision, or a live device.
        for (const host of hosts.values()) host.release();
        hosts.clear();
        events.onExit(`code ${String(code)}, signal ${String(signal)}`, signal);
        resolve();
      });
    });
    // Spawn failures surface through the close event. A send the channel
    // could not take reports here too, on the next tick and once per send.
    this.child.on('error', () => undefined);
    this.post({ type: 'bootstrap', bootstrap: { ...bootstrap, warnedTsconfigs: warnedTsconfigs() } });
  }

  get alive(): boolean {
    return !this.exited;
  }

  send(message: MainToWorker): void {
    this.post(message);
  }

  private post(message: ChildProcessInbound): void {
    // The channel closes ahead of the process: a send after `disconnect`
    // would not arrive, and would raise an error event instead.
    if (this.exited || !this.child.connected) return;
    try {
      this.child.send(message);
    } catch {
      // channel already closed; the exit event handles cleanup
    }
  }

  kill(): void {
    if (!this.exited) this.child.kill('SIGKILL');
  }
}
