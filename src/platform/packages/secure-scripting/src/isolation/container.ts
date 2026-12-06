import { readFileSync, readdirSync } from 'node:fs';

export let containerMemoryBytes = 192 * 1024 * 1024;
export let containerProcessLimit = 32;
export let containerCpuSeconds = 600;
export let containerDescriptorLimit = 64;

let imageEnvironment = new Set(['PATH', 'NODE_VERSION', 'YARN_VERSION']);
let runtimeEnvironment = new Set([...imageEnvironment, 'HOME', 'HOSTNAME', 'PWD']);
let imagePath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

export let hasSafeImageEnvironment = (value: unknown): boolean => {
  if (!Array.isArray(value) || value.length > imageEnvironment.size) return false;

  let seen = new Set<string>();
  for (let entry of value) {
    if (typeof entry !== 'string') return false;
    let separator = entry.indexOf('=');
    let name = entry.slice(0, separator);
    let payload = entry.slice(separator + 1);
    if (separator <= 0 || !imageEnvironment.has(name) || seen.has(name)) return false;
    if (name === 'PATH' ? payload !== imagePath : !/^[0-9]+\.[0-9]+\.[0-9]+$/u.test(payload))
      return false;

    seen.add(name);
  }

  return true;
};

export let proxyVariables = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'FTP_PROXY',
  'NO_PROXY',
  'ALL_PROXY'
].flatMap(name => [name, name.toLowerCase()]);

export let checkContainer = () => {
  let cgroup = (name: string) => readFileSync(`/sys/fs/cgroup/${name}`, 'utf8').trim();
  let status = readFileSync('/proc/self/status', 'utf8');
  let limits = readFileSync('/proc/self/limits', 'utf8');
  let checkLimit = (label: string, maximum: number) => {
    let line = limits.split('\n').find(value => value.startsWith(label + ' '));
    let [soft, hard] = line?.slice(label.length).trim().split(/\s+/u).map(Number) ?? [];
    return (
      soft !== undefined &&
      hard !== undefined &&
      Number.isSafeInteger(soft) &&
      Number.isSafeInteger(hard) &&
      soft > 0 &&
      soft <= hard &&
      hard <= maximum
    );
  };
  let cpu = cgroup('cpu.max').split(' ').map(Number);
  let [quota, period] = cpu;
  let memory = Number(cgroup('memory.max'));
  let processes = Number(cgroup('pids.max'));
  let mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n');
  let root = mounts.find(line => line.split(' ')[4] === '/');
  let network = readdirSync('/sys/class/net');

  if (
    process.platform !== 'linux' ||
    process.getuid?.() !== 65532 ||
    process.getgid?.() !== 65532 ||
    !checkLimit('Max cpu time', containerCpuSeconds) ||
    !checkLimit('Max open files', containerDescriptorLimit) ||
    !/^Max core file size\s+0\s+0\s/m.test(limits) ||
    !Number.isSafeInteger(memory) ||
    memory <= 0 ||
    memory > containerMemoryBytes ||
    cgroup('memory.swap.max') !== '0' ||
    !Number.isSafeInteger(processes) ||
    processes <= 0 ||
    processes > containerProcessLimit ||
    quota === undefined ||
    period === undefined ||
    !Number.isSafeInteger(quota) ||
    !Number.isSafeInteger(period) ||
    quota <= 0 ||
    period <= 0 ||
    quota > period ||
    !/^NoNewPrivs:\s+1$/m.test(status) ||
    !/^Seccomp:\s+2$/m.test(status) ||
    !['Inh', 'Prm', 'Eff', 'Bnd', 'Amb'].every(kind =>
      new RegExp(`^Cap${kind}:[ \t]+0+$`, 'm').test(status)
    ) ||
    !root?.split(' ')[5]?.split(',').includes('ro') ||
    network.length !== 1 ||
    network[0] !== 'lo' ||
    proxyVariables.some(name => Boolean(process.env[name])) ||
    Object.keys(process.env).some(
      name => !runtimeEnvironment.has(name) && !proxyVariables.includes(name)
    )
  )
    throw new Error('Required container restrictions are unavailable');
};
