/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { ComposeServiceBuildctlInput, toBuildctlArgs, toComposeServiceBuildctlArgs } from '../spec-node/buildctl';
import { DockerBuildxBuildInvocation } from '../spec-shutdown/dockerCLITypes';
import { userArgs } from '../spec-shutdown/dockerUtils';

function invocation(options: DockerBuildxBuildInvocation['options'], extra: Partial<DockerBuildxBuildInvocation> = {}): DockerBuildxBuildInvocation {
	return { command: 'buildx build', options, context: '/ws', ...extra };
}

describe('toBuildctlArgs', () => {

	it('translates a Dockerfile build with Features', () => {
		const args = toBuildctlArgs(invocation([
			['--push'],
			['--build-arg', 'BUILDKIT_INLINE_CACHE=1'],
			['-f', '/tmp/features/Dockerfile-with-features'],
			['-t', 'registry:5000/a:1'],
			['-t', 'registry:5000/a:latest'],
			['--target', 'dev_containers_target_stage'],
			['--label', 'name=value'],
			['--platform', 'linux/amd64,linux/arm64'],
		], {
			optionsAfterUserArgs: [
				['--build-context', 'dev_containers_feature_content_source=/tmp/features'],
				['--build-arg', '_DEV_CONTAINERS_BASE_IMAGE=dev_container_auto_added_stage_label'],
				['--security-opt', 'label=disable'],
			],
		}), { isTTY: false });
		assert.deepStrictEqual(args, [
			'build', '--frontend', 'dockerfile.v0',
			'--opt', 'build-arg:BUILDKIT_INLINE_CACHE=1',
			'--opt', 'target=dev_containers_target_stage',
			'--opt', 'label:name=value',
			'--opt', 'platform=linux/amd64,linux/arm64',
			'--local', 'dev_containers_feature_content_source=/tmp/features',
			'--opt', 'context:dev_containers_feature_content_source=local:dev_containers_feature_content_source',
			'--opt', 'build-arg:_DEV_CONTAINERS_BASE_IMAGE=dev_container_auto_added_stage_label',
			'--local', 'context=/ws',
			'--local', 'dockerfile=/tmp/features',
			'--opt', 'filename=Dockerfile-with-features',
			'--output', 'type=image,"name=registry:5000/a:1,registry:5000/a:latest",push=true',
			'--progress', 'plain',
		]);
	});

	it('maps --output type=registry and adds the image names', () => {
		const args = toBuildctlArgs(invocation([
			['--output', 'type=registry,compression=zstd'],
			['-t', 'r/a'],
		]), { isTTY: true });
		assert.deepStrictEqual(args.slice(args.indexOf('--output'), args.indexOf('--output') + 2), ['--output', 'type=image,compression=zstd,name=r/a,push=true']);
		assert.ok(!args.includes('--progress'));
	});

	it('passes --output type=oci through with the image name', () => {
		const args = toBuildctlArgs(invocation([
			['--output', 'type=oci,dest=out.tar'],
			['-t', 'a'],
		]), { isTTY: false });
		assert.ok(args.includes('type=oci,dest=out.tar,name=a'));
	});

	it('translates caches, --no-cache and --pull', () => {
		const args = toBuildctlArgs(invocation([
			['--push'],
			['-t', 'a'],
			['--cache-to', 'type=registry,ref=r/cache,mode=max'],
			['--cache-from', 'r/cache'],
			['--cache-from', 'type=local,src=/c'],
			['--no-cache'],
			['--pull'],
		]), { isTTY: false });
		const joined = args.join(' ');
		assert.match(joined, /--export-cache type=registry,ref=r\/cache,mode=max/);
		assert.match(joined, /--import-cache type=registry,ref=r\/cache /);
		assert.match(joined, /--import-cache type=local,src=\/c /);
		assert.match(joined, /--no-cache /);
		assert.match(joined, /--opt image-resolve-mode=pull/);
	});

	it('translates build.options', () => {
		const args = toBuildctlArgs(invocation([['--push'], ['-t', 'a']], {
			userArgs: userArgs(['--build-arg', 'A=1', '--add-host=h:1.2.3.4', '--add-host', 'v6=::1', '--network', 'host', '--shm-size=1g', '--build-context', 'base=docker-image://alpine']),
		}), { isTTY: false });
		const joined = args.join(' ');
		assert.match(joined, /--opt build-arg:A=1/);
		assert.match(joined, /--opt add-hosts=h=1.2.3.4,v6=::1 /);
		assert.match(joined, /--opt force-network-mode=host/);
		assert.match(joined, /--allow network.host/);
		assert.match(joined, /--opt shm-size=1073741824 /);
		assert.match(joined, /--opt context:base=docker-image:\/\/alpine/);
		assert.ok(!joined.includes('--local base='));
	});

	it('rejects unsupported build.options', () => {
		assert.throws(() => toBuildctlArgs(invocation([['--push'], ['-t', 'a']], { userArgs: userArgs(['--ulimit', 'nofile=1024']) }), { isTTY: false }), /not supported with --build-tool buildctl/);
	});

	it('requires --push or --output', () => {
		assert.throws(() => toBuildctlArgs(invocation([['--load'], ['-t', 'a']]), { isTTY: false }), /requires --push or --output/);
		assert.throws(() => toBuildctlArgs(invocation([['-t', 'a']]), { isTTY: false }), /requires --push or --output/);
	});

	it('defaults the Dockerfile to the context', () => {
		const args = toBuildctlArgs(invocation([['--push'], ['-t', 'a']]), { isTTY: false });
		assert.match(args.join(' '), /--local dockerfile=\/ws --opt filename=Dockerfile/);
	});
});

describe('toComposeServiceBuildctlArgs', () => {

	const features = {
		dockerfilePath: '/tmp/features/Dockerfile-with-features',
		target: 'dev_containers_target_stage',
		buildArgs: { _DEV_CONTAINERS_BASE_IMAGE: 'dev', A: 'from-features' },
		buildKitContexts: { dev_containers_feature_content_source: '/tmp/features' },
	};
	function input(extra: Partial<ComposeServiceBuildctlInput>): ComposeServiceBuildctlInput {
		return { service: 'app', emptyContext: '/tmp/empty', imageNames: [], push: true, cacheFrom: [], labels: [], noCache: false, isTTY: false, ...extra };
	}

	it('translates a service build with Features', () => {
		const { args, imageNames } = toComposeServiceBuildctlArgs(input({
			image: 'r/app:dev',
			build: {
				context: '/ws/ctx',
				dockerfile: 'Dockerfile.dev',
				target: 'dev',
				args: { A: '1', B: '2' },
				labels: { 'com.example': 'x' },
				cache_from: ['r/cache'],
				additional_contexts: { base: 'docker-image://alpine', other: '/ws/other' },
				extra_hosts: ['h=1.2.3.4'],
				network: 'host',
				shm_size: '1073741824',
				platforms: ['linux/amd64'],
				secrets: [{ source: 'mysecret', target: 'npmrc' }],
				ssh: ['default'],
				tags: ['r/app:extra'],
			},
			secrets: { mysecret: { file: '/ws/secret.txt' } },
			features,
			labels: ['cli=label'],
		}));
		assert.deepStrictEqual(imageNames, ['r/app:dev', 'r/app:extra']);
		const joined = args.join(' ');
		assert.match(joined, /--opt platform=linux\/amd64 /);
		assert.match(joined, /--opt filename=Dockerfile-with-features/);
		assert.match(joined, /--local dockerfile=\/tmp\/features /);
		assert.match(joined, /--local context=\/ws\/ctx /);
		assert.match(joined, /--opt target=dev_containers_target_stage /);
		assert.ok(!joined.includes('target=dev '));
		assert.match(joined, /--import-cache type=registry,ref=r\/cache /);
		// Features' build args after the service's, so they win.
		assert.ok(joined.indexOf('build-arg:A=1') < joined.indexOf('build-arg:A=from-features'));
		assert.match(joined, /--opt label:com.example=x --opt label:cli=label /);
		assert.match(joined, /--opt context:base=docker-image:\/\/alpine /);
		assert.match(joined, /--local other=\/ws\/other --opt context:other=local:other /);
		assert.match(joined, /--local dev_containers_feature_content_source=\/tmp\/features /);
		assert.match(joined, /--opt add-hosts=h=1.2.3.4 /);
		assert.match(joined, /--opt force-network-mode=host .*--allow network.host /);
		assert.match(joined, /--opt shm-size=1073741824 /);
		assert.match(joined, /--secret id=npmrc,src=\/ws\/secret.txt /);
		assert.match(joined, /--ssh default /);
		assert.match(joined, /--output type=image,"name=r\/app:dev,r\/app:extra",push=true /);
	});

	it('uses --image-name and --platform over the service', () => {
		const { args, imageNames } = toComposeServiceBuildctlArgs(input({
			image: 'r/app:dev',
			build: { context: '/ws', platforms: ['linux/amd64'] },
			features,
			imageNames: ['r/other:1'],
			platform: 'linux/arm64',
		}));
		assert.deepStrictEqual(imageNames, ['r/other:1']);
		assert.match(args.join(' '), /--opt platform=linux\/arm64 /);
	});

	it('builds the Dockerfile of a service without Features', () => {
		const { args } = toComposeServiceBuildctlArgs(input({ image: 'r/app', build: { context: '/ws', dockerfile: 'sub/Dockerfile', target: 'dev' } }));
		const joined = args.join(' ');
		assert.match(joined, /--local dockerfile=\/ws\/sub --opt filename=Dockerfile/);
		assert.match(joined, /--opt target=dev /);
	});

	it('extends an image service with the empty context and requires --image-name to push', () => {
		assert.throws(() => toComposeServiceBuildctlArgs(input({ image: 'mcr.microsoft.com/devcontainers/base', features })), /--push requires --image-name/);
		const { args } = toComposeServiceBuildctlArgs(input({ image: 'mcr.microsoft.com/devcontainers/base', features, imageNames: ['r/app:1'] }));
		assert.match(args.join(' '), /--local context=\/tmp\/empty /);
	});

	it('passes environment secrets', () => {
		const { args } = toComposeServiceBuildctlArgs(input({ image: 'r/app', build: { context: '/ws', secrets: ['token'] }, secrets: { token: { environment: 'TOKEN' } } }));
		assert.match(args.join(' '), /--secret id=token,env=TOKEN /);
	});

	it('rejects unsupported build options', () => {
		assert.throws(() => toComposeServiceBuildctlArgs(input({ image: 'r/app', build: { context: '/ws', privileged: true, ulimits: {} } })), /'privileged', 'ulimits' of service 'app' not supported/);
	});

	it('cancels the cache with --no-cache', () => {
		const { args } = toComposeServiceBuildctlArgs(input({ image: 'r/app', build: { context: '/ws', cache_from: ['r/cache'] }, noCache: true }));
		const joined = args.join(' ');
		assert.match(joined, /--no-cache /);
		assert.match(joined, /image-resolve-mode=pull/);
		assert.ok(!joined.includes('--import-cache'));
	});
});
