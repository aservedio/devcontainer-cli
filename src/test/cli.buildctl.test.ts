/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { shellExec } from './testUtils';

const pkg = require('../../package.json');

// `devcontainer build --build-tool buildctl` against BuildKit (moby/buildkit) and a local registry, in three setups:
// a BuildKit daemon, a rootless BuildKit daemon and daemonless rootless BuildKit (`buildctl-daemonless.sh`) in a
// container without a Docker daemon, as in CI jobs that run in a BuildKit image.

const prefix = 'devcontainers-cli-buildctl-test';
const registryPort = 5055;
const registry = `localhost:${registryPort}`;
const buildkitImage = 'moby/buildkit:v0.35.2';
const rootlessOptions = '--security-opt seccomp=unconfined --security-opt apparmor=unconfined';

const manifestTypes = [
	'application/vnd.oci.image.index.v1+json',
	'application/vnd.oci.image.manifest.v1+json',
	'application/vnd.docker.distribution.manifest.list.v2+json',
	'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

async function getManifest(repository: string, reference: string) {
	const res = await fetch(`http://${registry}/v2/${repository}/manifests/${reference}`, { headers: { Accept: manifestTypes } });
	assert.equal(res.status, 200, `${repository}:${reference} not found in the registry`);
	return await res.json() as { manifests?: { digest: string; platform?: { os: string; architecture: string } }[]; config?: { digest: string } };
}

async function getImageConfig(repository: string, reference: string) {
	let manifest = await getManifest(repository, reference);
	if (manifest.manifests) {
		manifest = await getManifest(repository, manifest.manifests.find(m => m.platform?.os !== 'unknown')!.digest);
	}
	const res = await fetch(`http://${registry}/v2/${repository}/blobs/${manifest.config!.digest}`);
	return await res.json() as { config: { Labels?: Record<string, string> } };
}

// Ubuntu 23.10 and later restrict unprivileged user namespaces with AppArmor, rootlesskit can't start the rootless daemon then.
function restrictsUserNamespaces() {
	try {
		return fs.readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1';
	} catch {
		return false;
	}
}

function hasBinfmt(arch: string) {
	return fs.existsSync(`/proc/sys/fs/binfmt_misc/qemu-${arch}`);
}

describe('Dev Containers CLI with buildctl', function () {
	this.timeout('600s');

	const tmp = path.relative(process.cwd(), path.join(__dirname, 'tmp', 'buildctl'));
	const binFolder = path.resolve(tmp, 'bin');
	const cliScript = path.resolve(tmp, 'node_modules', '@devcontainers', 'cli', 'devcontainer.js');
	const configs = path.join(__dirname, 'configs');

	before('Install CLI and start registry', async () => {
		await shellExec(`rm -rf ${tmp} && mkdir -p ${binFolder}`);
		await shellExec(`npm --prefix ${tmp} install devcontainers-cli-${pkg.version}.tgz`);
		await shellExec(`docker rm -f ${prefix}-registry`, {}, true, true);
		await shellExec(`docker run -d --name ${prefix}-registry -p ${registryPort}:5000 registry:2`);
	});

	after('Remove containers', async () => {
		await shellExec(`docker rm -f ${prefix}-registry ${prefix}-buildkitd ${prefix}-buildkitd-rootless`, {}, true, true);
	});

	const daemons = [
		{ text: 'BuildKit daemon', name: `${prefix}-buildkitd`, run: `--privileged ${buildkitImage}` },
		{ text: 'rootless BuildKit daemon', name: `${prefix}-buildkitd-rootless`, run: `${rootlessOptions} ${buildkitImage}-rootless --oci-worker-no-process-sandbox`, skip: restrictsUserNamespaces() && 'kernel.apparmor_restrict_unprivileged_userns is 1' },
	];

	daemons.forEach(daemon => {
		(daemon.skip ? describe.skip : describe)(`with a ${daemon.text}${daemon.skip ? ` (skipped: ${daemon.skip})` : ''}`, () => {
			const env = () => ({ ...process.env, PATH: `${binFolder}:${process.env.PATH}`, BUILDKIT_HOST: `docker-container://${daemon.name}` });
			const build = (args: string) => shellExec(`node ${cliScript} build --build-tool buildctl ${args}`, { env: env() });

			before('Start BuildKit', async () => {
				await shellExec(`docker rm -f ${daemon.name}`, {}, true, true);
				await shellExec(`docker run -d --name ${daemon.name} --network host ${daemon.run}`);
				await shellExec(`docker cp ${daemon.name}:/usr/bin/buildctl ${binFolder}/buildctl`);
				for (let i = 0; ; i++) {
					const res = await shellExec(`buildctl debug workers`, { env: env() }, true, true);
					if (!res.error) {
						break;
					}
					const running = (await shellExec(`docker inspect -f '{{.State.Running}}' ${daemon.name}`, {}, true, true)).stdout.trim() === 'true';
					if (!running || i >= 30) {
						const logs = await shellExec(`docker logs ${daemon.name}`, {}, true, true);
						assert.fail(`BuildKit did not start (container running: ${running}): ${res.stderr}\n${logs.stdout}${logs.stderr}`);
					}
					await new Promise(resolve => setTimeout(resolve, 1000));
				}
			});

			after('Stop BuildKit', async () => {
				await shellExec(`docker rm -f ${daemon.name}`, {}, true, true);
			});

			it('should build and push a Dockerfile config with Features, target and build.options', async () => {
				const repository = `${daemon.name}/dockerfile`;
				const res = await build(`--workspace-folder ${configs}/buildctl-dockerfile --push --image-name ${registry}/${repository}:1 --image-name ${registry}/${repository}:latest`);
				const response = JSON.parse(res.stdout);
				assert.equal(response.outcome, 'success');
				assert.deepEqual(response.imageName, [`${registry}/${repository}:1`, `${registry}/${repository}:latest`]);
				const { config } = await getImageConfig(repository, '1');
				assert.equal(config.Labels?.test_build_options, 'success');
				assert.match(config.Labels?.['devcontainer.metadata'] || '', /feature-starter\/hello/);
				await getManifest(repository, 'latest');
			});

			it('should build and push an image config with Features and --label', async () => {
				const repository = `${daemon.name}/image`;
				const res = await build(`--workspace-folder ${configs}/buildctl-image-with-features --push --image-name ${registry}/${repository}:1 --label test_label=success`);
				const response = JSON.parse(res.stdout);
				assert.equal(response.outcome, 'success');
				const { config } = await getImageConfig(repository, '1');
				assert.equal(config.Labels?.test_label, 'success');
				assert.match(config.Labels?.['devcontainer.metadata'] || '', /feature-starter\/hello/);
			});

			it('should write an OCI tarball with --output', async () => {
				const dest = path.resolve(tmp, `${daemon.name}.tar`);
				const res = await build(`--workspace-folder ${configs}/buildctl-image-with-features --output type=oci,dest=${dest} --image-name test/output:1`);
				assert.equal(JSON.parse(res.stdout).outcome, 'success');
				assert.ok(fs.statSync(dest).size > 0);
			});

			(hasBinfmt('aarch64') ? it : it.skip)('should build and push multiple platforms', async () => {
				const repository = `${daemon.name}/multiarch`;
				const res = await build(`--workspace-folder ${configs}/buildctl-image-with-features --platform linux/amd64,linux/arm64 --push --image-name ${registry}/${repository}:1`);
				assert.equal(JSON.parse(res.stdout).outcome, 'success');
				const index = await getManifest(repository, '1');
				const platforms = (index.manifests || []).map(m => `${m.platform?.os}/${m.platform?.architecture}`);
				assert.ok(platforms.includes('linux/amd64'), platforms.join(', '));
				assert.ok(platforms.includes('linux/arm64'), platforms.join(', '));
			});

			it('should build and push a Docker Compose service with a Dockerfile, Features, secret and extra host', async () => {
				const repository = `${daemon.name}/compose-dockerfile`;
				// The service's `image` names the pushed image, the Dockerfile fails without the build arg, secret and extra host.
				const res = await shellExec(`node ${cliScript} build --build-tool buildctl --workspace-folder ${configs}/buildctl-compose-dockerfile --push --label cli_label=success`, { env: { ...env(), BUILDCTL_TEST_IMAGE: `${registry}/${repository}:1` } });
				const response = JSON.parse(res.stdout);
				assert.equal(response.outcome, 'success');
				assert.deepEqual(response.imageName, [`${registry}/${repository}:1`]);
				const { config } = await getImageConfig(repository, '1');
				assert.equal(config.Labels?.test_compose_label, 'success');
				assert.equal(config.Labels?.cli_label, 'success');
				assert.match(config.Labels?.['devcontainer.metadata'] || '', /feature-starter\/hello/);
			});

			it('should build and push a Docker Compose image service with Features', async () => {
				const repository = `${daemon.name}/compose-image`;
				const res = await build(`--workspace-folder ${configs}/buildctl-compose-image --push --image-name ${registry}/${repository}:1`);
				assert.equal(JSON.parse(res.stdout).outcome, 'success');
				const { config } = await getImageConfig(repository, '1');
				assert.match(config.Labels?.['devcontainer.metadata'] || '', /feature-starter\/hello/);
			});

			it('should require --image-name to push a Docker Compose image service', async () => {
				const res = await shellExec(`node ${cliScript} build --build-tool buildctl --workspace-folder ${configs}/buildctl-compose-image --push`, { env: env() }, false, true);
				assert.ok(res.error);
				assert.match(JSON.parse(res.stdout).message, /--push requires --image-name/);
			});

			it('should fail without --push or --output', async () => {
				const res = await shellExec(`node ${cliScript} build --build-tool buildctl --workspace-folder ${configs}/buildctl-image-with-features`, { env: env() }, false, true);
				assert.ok(res.error);
				assert.match(JSON.parse(res.stdout).message, /requires --push or --output/);
			});
		});
	});

	describe('with daemonless rootless BuildKit in a container without a Docker daemon', () => {
		const image = `${prefix}-node:rootless`;

		before('Build BuildKit image with Node.js', async () => {
			const dockerfile = `FROM ${buildkitImage}-rootless\nUSER root\nRUN apk add --no-cache nodejs docker-cli docker-cli-compose\nUSER user\n`;
			await shellExec(`printf '${dockerfile.replace(/\n/g, '\\n')}' | docker build -t ${image} -`);
		});

		it('should build and push with buildctl-daemonless.sh', async () => {
			const repository = `${prefix}-daemonless/image`;
			const cliFolder = path.resolve(tmp, 'node_modules', '@devcontainers', 'cli');
			const res = await shellExec(`docker run --rm --network host ${rootlessOptions} -e BUILDKITD_FLAGS=--oci-worker-no-process-sandbox -v ${cliFolder}:/cli:ro -v ${configs}:/configs:ro --entrypoint node ${image} /cli/devcontainer.js build --build-tool buildctl --buildctl-path buildctl-daemonless.sh --workspace-folder /configs/buildctl-image-with-features --push --image-name ${registry}/${repository}:1`);
			assert.equal(JSON.parse(res.stdout).outcome, 'success');
			const { config } = await getImageConfig(repository, '1');
			assert.match(config.Labels?.['devcontainer.metadata'] || '', /feature-starter\/hello/);
		});

		it('should build and push a Docker Compose service with buildctl-daemonless.sh and only the Docker CLI', async () => {
			const repository = `${prefix}-daemonless/compose`;
			const cliFolder = path.resolve(tmp, 'node_modules', '@devcontainers', 'cli');
			// `docker compose config` resolves the configuration without a Docker daemon.
			const res = await shellExec(`docker run --rm --network host ${rootlessOptions} -e BUILDKITD_FLAGS=--oci-worker-no-process-sandbox -e BUILDCTL_TEST_IMAGE=${registry}/${repository}:1 -v ${cliFolder}:/cli:ro -v ${configs}:/configs:ro --entrypoint node ${image} /cli/devcontainer.js build --build-tool buildctl --buildctl-path buildctl-daemonless.sh --workspace-folder /configs/buildctl-compose-dockerfile --push`);
			assert.equal(JSON.parse(res.stdout).outcome, 'success');
			const { config } = await getImageConfig(repository, '1');
			assert.equal(config.Labels?.test_compose_label, 'success');
		});
	});
});
