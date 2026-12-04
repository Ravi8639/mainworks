// Real cgroup-v2/systemd host isolated in a disposable container. Docker's daemon and user
// unit are stand-ins; user creation, preparation writes, systemd and CPU scheduling are real.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { defaultChildRun } from '../../src/child-runner.js';
import { hostPrepareScript } from '../../src/hosts.js';
import { temporaryDirectory } from './temp-dirs.js';
import { until } from './until.js';

export async function buildSliceHost(t: { after(fn: () => unknown): void }) {
  const root = await temporaryDirectory('slice-systemd');
  const name = `mainworks-slice-${randomUUID()}`, image = `${name}:test`;
  const docker = async (args: string[], timeoutMs = 30_000) => String(await defaultChildRun('docker', args, { timeoutMs }));
  // Fail explicitly when the sandbox lacks Docker; no skip can count as this proof.
  await docker(['info']);
  await writeFile(join(root, 'Dockerfile'), `FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv dbus-user-session sudo python3 git uidmap openssh-client && rm -rf /var/lib/apt/lists/*
COPY docker dockerd-rootless-setuptool.sh slirp4netns /usr/local/bin/
RUN chmod +x /usr/local/bin/docker /usr/local/bin/dockerd-rootless-setuptool.sh /usr/local/bin/slirp4netns
ENV container=docker
CMD ["/sbin/init"]
`);
  await writeFile(join(root, 'docker'), '#!/bin/sh\ncase "$1" in compose) echo 2.fixture ;; esac\nexit 0\n');
  await writeFile(join(root, 'slirp4netns'), '#!/bin/sh\nexit 0\n');
  await writeFile(join(root, 'dockerd-rootless-setuptool.sh'), `#!/bin/sh
set -eu
mkdir -p "$HOME/.config/systemd/user"
cat > "$HOME/.config/systemd/user/docker.service" <<UNIT
[Service]
ExecStart=/bin/sleep infinity
[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now docker.service
`);
  await writeFile(join(root, 'prepare.sh'), hostPrepareScript('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFJpeHR1cmU fixture')
    .replaceAll('/sys/module/apparmor/parameters/enabled', '/fixture-apparmor-disabled'));
  await docker(['build', '-t', image, root], 300_000);
  t.after(async () => { await docker(['rm', '-f', name]).catch(() => {}); await docker(['image', 'rm', image]).catch(() => {}); });
  await docker(['run', '-d', '--name', name, '--privileged', '--cgroupns=private', '--network=host', '--tmpfs', '/run', '--tmpfs', '/run/lock',
    '-v', `${resolve('.')}:/workspace:ro`, '-v', `${root}:/fixture`, image]);
  const exec = (args: string[]) => docker(['exec', name, ...args]);
  const ready = () => until(async () => /running|degraded/.test(await exec(['sh', '-c', 'systemctl is-system-running || true']).catch(() => '')), 'fixture systemd starts', 30_000, 200);
  await ready();
  await exec(['test', '-f', '/sys/fs/cgroup/cgroup.controllers']);
  await exec(['env', 'GRAPHYARD_CPU_SYSFS=/fixture/no-cpu-sysfs', 'sh', '/fixture/prepare.sh']);
  const uid = (await exec(['id', '-u', 'gy-compute'])).trim();
  const weight = () => exec(['cat', `/sys/fs/cgroup/user.slice/user-${uid}.slice/cpu.weight`]).then(s => Number(s.trim()));
  return { root, name, uid, exec, weight, reboot: async () => { await docker(['restart', name]); await ready(); } };
}
