import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  containerCpuSeconds,
  containerDescriptorLimit,
  containerMemoryBytes,
  containerProcessLimit,
  hasSafeImageEnvironment,
  proxyVariables
} from './container';
import { readControl } from './protocol/control';

let commandTimeoutMs = 5_000;

export type Isolation = { mode: 'development' } | { mode: 'docker'; image: string };

export class TransportUnconfirmed extends Error {}

export type Transport = {
  stdin: Writable;
  stdout: Readable;
  exited: Promise<void>;
  stop: () => Promise<void>;
};

let spawnCommand = (command: string, args: string[], options: SpawnOptions) => {
  let child = spawn(command, args, options);
  let closed = new Promise<number | null>(resolve => {
    child.on('close', resolve);
    child.on('error', () => {});
  });
  return { child, closed };
};

let command = async (args: string[]) => {
  let { child, closed } = spawnCommand('docker', args, {
    stdio: ['ignore', 'pipe', 'ignore']
  });
  let output: Buffer[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  child.stdout?.on('data', (data: Buffer) => {
    size += data.length;
    if (size > 1024) child.kill('SIGKILL');
    else output.push(data);
  });

  try {
    let status = await Promise.race([
      closed,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Container command timed out')),
          commandTimeoutMs
        );
      })
    ]);
    if (status !== 0 || size > 1024) throw new Error('Container command failed');
    return Buffer.concat(output, size).toString('utf8').trim();
  } catch (error) {
    await terminate(child, closed);
    throw error;
  } finally {
    clearTimeout(timer);
  }
};

let terminate = async (child: ChildProcess, closed: Promise<number | null>) => {
  child.kill('SIGKILL');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closed,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new TransportUnconfirmed('Worker process exit could not be confirmed')),
          commandTimeoutMs
        );
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
};

export let containerOptions = () => [
  '--init',
  '--network=none',
  '--ipc=none',
  '--cgroupns=private',
  '--read-only',
  '--cap-drop=ALL',
  '--security-opt=no-new-privileges',
  '--user=65532:65532',
  `--memory=${containerMemoryBytes}`,
  `--memory-swap=${containerMemoryBytes}`,
  '--cpus=1',
  `--pids-limit=${containerProcessLimit}`,
  `--ulimit=nofile=${containerDescriptorLimit}:${containerDescriptorLimit}`,
  `--ulimit=cpu=${containerCpuSeconds}:${containerCpuSeconds}`,
  '--ulimit=core=0:0',
  '--log-driver=none',
  ...proxyVariables.flatMap(name => ['--env', `${name}=`])
];

export let openTransport = async (isolation: Isolation): Promise<Transport> => {
  let name: string | undefined;
  let remove = async () => {
    if (!name) return;

    try {
      await command(['rm', '-f', name]);
    } catch {
      try {
        let containers = await command(['ps', '-aq', '--filter', `name=^/${name}$`]);
        if (containers === '') return;
      } catch {
        // An unavailable daemon cannot confirm that a container is gone.
      }

      throw new TransportUnconfirmed('Worker container removal could not be confirmed');
    }
  };
  let start: ReturnType<typeof spawnCommand>;
  if (isolation.mode === 'development') {
    let worker = fileURLToPath(new URL('../worker.js', import.meta.url));
    start = spawnCommand(process.execPath, [worker], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {}
    });
  } else {
    let metadata = await command([
      'image',
      'inspect',
      '--format',
      '{{.Id}} {{if index .Config "Volumes"}}volumes{{else}}0{{end}} {{json .Config.Env}}',
      isolation.image
    ]);
    let fields = /^(sha256:[a-f0-9]{64}) 0 (.*)$/u.exec(metadata);
    let id = fields?.[1];
    let env = fields?.[2];
    if (!id || env === undefined || !hasSafeImageEnvironment(readControl(Buffer.from(env)))) {
      throw new Error('Worker image has incompatible environment or volume declarations');
    }
    name = `metorial-script-${randomBytes(12).toString('hex')}`;
    try {
      await command([
        'create',
        '--pull=never',
        '-i',
        '--name',
        name,
        ...containerOptions(),
        id
      ]);
    } catch (error) {
      await remove();
      throw error;
    }
    start = spawnCommand('docker', ['start', '-ai', name], {
      stdio: ['pipe', 'pipe', 'ignore']
    });
  }
  let { child, closed } = start;
  if (!child.stdin || !child.stdout) {
    try {
      await remove();
    } finally {
      await terminate(child, closed);
    }

    throw new Error('Worker transport unavailable');
  }

  return {
    stdin: child.stdin,
    stdout: child.stdout,
    exited: closed.then(() => undefined),
    stop: async () => {
      try {
        await remove();
      } finally {
        await terminate(child, closed);
      }
    }
  };
};
