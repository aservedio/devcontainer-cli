/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { toBuildctlArgs } from '../spec-node/buildctl';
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
			userArgs: userArgs(['--build-arg', 'A=1', '--add-host=h:1.2.3.4', '--network', 'host', '--build-context', 'base=docker-image://alpine']),
		}), { isTTY: false });
		const joined = args.join(' ');
		assert.match(joined, /--opt build-arg:A=1/);
		assert.match(joined, /--opt add-hosts=h:1.2.3.4/);
		assert.match(joined, /--opt force-network-mode=host/);
		assert.match(joined, /--opt context:base=docker-image:\/\/alpine/);
		assert.ok(!joined.includes('--local base='));
	});

	it('rejects unsupported build.options', () => {
		assert.throws(() => toBuildctlArgs(invocation([['--push'], ['-t', 'a']], { userArgs: userArgs(['--shm-size', '1g']) }), { isTTY: false }), /not supported with --build-tool buildctl/);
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
