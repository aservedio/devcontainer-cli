/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Builds images with BuildKit's `buildctl` instead of `docker buildx build`, e.g. with a BuildKit daemon at `BUILDKIT_HOST`
// or daemonless with `buildctl-daemonless.sh`. The CLI assembles the same `buildx build` invocation for both and this
// module translates it to `buildctl build` arguments.

import * as path from 'path';

import { runCommand, runCommandNoPty } from '../spec-common/commonUtils';
import { ContainerError } from '../spec-common/errors';
import { DockerBuildxBuildInvocation } from '../spec-shutdown/dockerCLITypes';
import { CheckedInvocation } from '../spec-shutdown/dockerConditions';
import { dockerCLI, dockerPtyCLI, toExecParameters, toPtyExecParameters } from '../spec-shutdown/dockerUtils';
import { Log, LogLevel, makeLog } from '../spec-utils/log';
import { DockerResolverParameters } from './utils';

/** The tool that builds images: the Docker CLI (`docker build`, `docker buildx build`) or BuildKit's `buildctl`. */
export type BuildTool = 'docker' | 'buildctl';

export const buildToolChoices: BuildTool[] = ['docker', 'buildctl'];

export const defaultBuildctlPath = 'buildctl';

export interface BuildctlOptions {
	/** Whether output goes to a terminal, otherwise `--progress plain`. */
	isTTY: boolean;
}

/** The first `major.minor.patch` in the output of `buildctl --version`, like `dockerBuildKitVersion`. */
export async function buildctlVersion(params: { cliHost: { exec: DockerResolverParameters['common']['cliHost']['exec'] }; buildctlPath: string; env: NodeJS.ProcessEnv; output: Log }): Promise<{ versionString: string; versionMatch?: string }> {
	try {
		const result = await runCommandNoPty({
			exec: params.cliHost.exec,
			cmd: params.buildctlPath,
			args: ['--version'],
			env: params.env,
			output: params.output,
			print: true,
		});
		const versionString = result.stdout.toString().trim();
		const versionMatch = versionString.match(/(?<major>[0-9]+)\.(?<minor>[0-9]+)\.(?<patch>[0-9]+)/);
		return versionMatch ? { versionString, versionMatch: versionMatch[0] } : { versionString };
	} catch (err) {
		throw new ContainerError({ description: `Could not run '${params.buildctlPath} --version'. Check that buildctl is installed or set --buildctl-path.`, originalError: err });
	}
}

/** Runs an image build with the configured build tool. */
export async function runImageBuild(params: DockerResolverParameters, invocation: CheckedInvocation, output: Log = params.common.output) {
	const infoOutput = makeLog(output, LogLevel.Info);
	if (params.buildTool === 'buildctl') {
		if (invocation.command !== 'buildx build') {
			throw new ContainerError({ description: `'${invocation.command}' is not supported with --build-tool buildctl.` });
		}
		const cmd = params.buildctlPath || defaultBuildctlPath;
		const args = toBuildctlArgs(invocation, { isTTY: params.isTTY });
		const { cliHost } = params.common;
		if (params.isTTY) {
			await runCommand({ ptyExec: cliHost.ptyExec, cmd, args, env: params.dockerEnv, output: infoOutput });
		} else {
			await runCommandNoPty({ exec: cliHost.exec, cmd, args, env: params.dockerEnv, output: infoOutput, print: 'continuous' });
		}
		return;
	}
	if (params.isTTY) {
		await dockerPtyCLI({ ...toPtyExecParameters(params), output: infoOutput }, invocation);
	} else {
		await dockerCLI({ ...toExecParameters(params), output: infoOutput, print: 'continuous' }, invocation);
	}
}

/** The `buildctl build` arguments equivalent to a `docker buildx build` invocation. */
export function toBuildctlArgs(invocation: DockerBuildxBuildInvocation, options: BuildctlOptions): string[] {
	const state: TranslationState = {
		args: ['build', '--frontend', 'dockerfile.v0'],
		names: [],
		push: false,
		outputs: [],
		dockerfile: undefined,
	};
	for (const [name, value] of invocation.options || []) {
		addOption(state, name, value);
	}
	addUserArgs(state, invocation.userArgs || []);
	for (const [name, value] of invocation.optionsAfterUserArgs || []) {
		addOption(state, name, value);
	}

	const { args } = state;
	args.push('--local', `context=${invocation.context}`);
	const dockerfile = state.dockerfile ?? path.join(invocation.context, 'Dockerfile');
	args.push('--local', `dockerfile=${path.dirname(dockerfile)}`, '--opt', `filename=${path.basename(dockerfile)}`);

	if (state.outputs.length) {
		for (const output of state.outputs) {
			args.push('--output', toBuildctlOutput(output, state.names, state.push));
		}
	} else if (state.push) {
		if (!state.names.length) {
			throw new ContainerError({ description: '--push requires an image name with --build-tool buildctl.' });
		}
		args.push('--output', toBuildctlOutput('type=image', state.names, true));
	} else {
		throw new ContainerError({ description: '--build-tool buildctl requires --push or --output, it has no local image store to load the image into.' });
	}

	if (!options.isTTY) {
		args.push('--progress', 'plain');
	}
	return args;
}

interface TranslationState {
	args: string[];
	names: string[];
	push: boolean;
	outputs: string[];
	dockerfile: string | undefined;
}

// Options of `buildx build` with their `buildctl build` equivalents. Also used for `build.options` from devcontainer.json.
function addOption(state: TranslationState, name: string, value: string | undefined): boolean {
	const { args } = state;
	switch (name) {
		case '-f':
		case '--file':
			state.dockerfile = value;
			return true;
		case '-t':
		case '--tag':
			state.names.push(value!);
			return true;
		case '--target':
			args.push('--opt', `target=${value}`);
			return true;
		case '--platform':
			args.push('--opt', `platform=${value}`);
			return true;
		case '--build-arg':
			args.push('--opt', `build-arg:${value}`);
			return true;
		case '--label':
			args.push('--opt', `label:${value}`);
			return true;
		case '--add-host':
			args.push('--opt', `add-hosts=${value}`);
			return true;
		case '--network':
			args.push('--opt', `force-network-mode=${value}`);
			return true;
		case '--secret':
			args.push('--secret', value!);
			return true;
		case '--ssh':
			args.push('--ssh', value!);
			return true;
		case '--build-context': {
			const separator = value!.indexOf('=');
			const contextName = value!.slice(0, separator);
			const source = value!.slice(separator + 1);
			if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
				// docker-image://, oci-layout://, https://, ...
				args.push('--opt', `context:${contextName}=${source}`);
			} else {
				args.push('--local', `${contextName}=${source}`, '--opt', `context:${contextName}=local:${contextName}`);
			}
			return true;
		}
		case '--cache-from':
			args.push('--import-cache', toBuildctlCache(value!));
			return true;
		case '--cache-to':
			args.push('--export-cache', toBuildctlCache(value!));
			return true;
		case '--no-cache':
			args.push('--no-cache');
			return true;
		case '--pull':
			args.push('--opt', 'image-resolve-mode=pull');
			return true;
		case '--push':
			state.push = true;
			return true;
		case '-o':
		case '--output':
			state.outputs.push(value!);
			return true;
		case '--load':
			throw new ContainerError({ description: '--build-tool buildctl requires --push or --output, it has no local image store to load the image into.' });
		case '--security-opt':
			// Only passed for Podman with SELinux, buildctl has no equivalent.
			return true;
		default:
			return false;
	}
}

// The options of `build.options` that take a value. Others are flags.
const userOptionsWithValue = new Set(['-f', '--file', '-t', '--tag', '--target', '--platform', '--build-arg', '--label', '--add-host', '--network', '--secret', '--ssh', '--build-context', '--cache-from', '--cache-to', '-o', '--output']);

function addUserArgs(state: TranslationState, userArgs: readonly string[]) {
	for (let i = 0; i < userArgs.length; i++) {
		const arg = userArgs[i];
		const equals = arg.startsWith('--') ? arg.indexOf('=') : -1;
		const name = equals === -1 ? arg : arg.slice(0, equals);
		let value: string | undefined;
		if (userOptionsWithValue.has(name)) {
			if (equals !== -1) {
				value = arg.slice(equals + 1);
			} else if (i + 1 < userArgs.length) {
				value = userArgs[++i];
			} else {
				throw new ContainerError({ description: `Missing value for '${name}' in build.options.` });
			}
		} else if (equals !== -1) {
			// --flag=value of an unknown option.
			value = arg.slice(equals + 1);
		}
		if (!addOption(state, name, value)) {
			throw new ContainerError({ description: `build.options '${arg}' is not supported with --build-tool buildctl.` });
		}
	}
}

/** `--output` of `buildx build` as `--output` of `buildctl build`. A bare destination is `type=local,dest=...` with both. */
function toBuildctlOutput(output: string, names: string[], push: boolean) {
	const attrs = output.includes('=') ? splitCsv(output) : [`type=local`, `dest=${output}`];
	let typeIndex = attrs.findIndex(attr => attr.startsWith('type='));
	if (typeIndex === -1) {
		attrs.unshift('type=local');
		typeIndex = 0;
	}
	const type = attrs[typeIndex].slice('type='.length);
	if (type === 'registry') {
		attrs[typeIndex] = 'type=image';
		push = true;
	}
	if (type === 'registry' || type === 'image' || type === 'docker' || type === 'oci') {
		if (names.length && !attrs.some(attr => attr.startsWith('name='))) {
			attrs.push(`name=${names.join(',')}`);
		}
		if (push && !attrs.some(attr => attr.startsWith('push='))) {
			attrs.push('push=true');
		}
	}
	return attrs.map(attr => attr.includes(',') || attr.includes('"') ? `"${attr.replace(/"/g, '""')}"` : attr).join(',');
}

/** `--cache-from`/`--cache-to` of `buildx build` as `--import-cache`/`--export-cache` of `buildctl build`. */
function toBuildctlCache(cache: string) {
	return cache.includes('=') ? cache : `type=registry,ref=${cache}`;
}

// Splits CSV like `type=image,"name=a,b",push=true` into fields, as buildx and buildctl parse these options.
function splitCsv(value: string) {
	const fields: string[] = [];
	let field = '';
	let quoted = false;
	for (let i = 0; i < value.length; i++) {
		const c = value[i];
		if (quoted) {
			if (c === '"' && value[i + 1] === '"') {
				field += '"';
				i++;
			} else if (c === '"') {
				quoted = false;
			} else {
				field += c;
			}
		} else if (c === '"') {
			quoted = true;
		} else if (c === ',') {
			fields.push(field);
			field = '';
		} else {
			field += c;
		}
	}
	fields.push(field);
	return fields.filter(f => f);
}
