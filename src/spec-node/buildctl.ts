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
import { DockerResolverParameters, isBuildxCacheToInline } from './utils';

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
		await runBuildctl(params, toBuildctlArgs(invocation, { isTTY: params.isTTY }), output);
		return;
	}
	if (params.isTTY) {
		await dockerPtyCLI({ ...toPtyExecParameters(params), output: infoOutput }, invocation);
	} else {
		await dockerCLI({ ...toExecParameters(params), output: infoOutput, print: 'continuous' }, invocation);
	}
}

/** Runs `buildctl` with the given arguments. */
export async function runBuildctl(params: DockerResolverParameters, args: string[], output: Log = params.common.output) {
	const infoOutput = makeLog(output, LogLevel.Info);
	const cmd = params.buildctlPath || defaultBuildctlPath;
	const { cliHost } = params.common;
	if (params.isTTY) {
		await runCommand({ ptyExec: cliHost.ptyExec, cmd, args, env: params.dockerEnv, output: infoOutput });
	} else {
		await runCommandNoPty({ exec: cliHost.exec, cmd, args, env: params.dockerEnv, output: infoOutput, print: 'continuous' });
	}
}

/** A `docker buildx build` option as `[name]` or `[name, value]`, see `toBuildctlArgsFromOptions`. */
export type BuildxOption = readonly [name: string, value?: string];

/** The `buildctl build` arguments equivalent to a `docker buildx build` invocation. */
export function toBuildctlArgs(invocation: DockerBuildxBuildInvocation, options: BuildctlOptions): string[] {
	return toBuildctlArgsFromOptions([...invocation.options || []], invocation.userArgs || [], [...invocation.optionsAfterUserArgs || []], invocation.context, options);
}

/**
 * The `buildctl build` arguments equivalent to `docker buildx build` with the given options, user arguments (`build.options`,
 * checked against the supported options) and context. Also used for Docker Compose services, whose build settings have
 * `buildx build` options that the Docker CLI invocations of the CLI don't use (e.g. `--secret`).
 */
export function toBuildctlArgsFromOptions(optionsBefore: readonly BuildxOption[], userArgs: readonly string[], optionsAfter: readonly BuildxOption[], context: string, options: BuildctlOptions): string[] {
	const state: TranslationState = {
		args: ['build', '--frontend', 'dockerfile.v0'],
		names: [],
		push: false,
		outputs: [],
		dockerfile: undefined,
		hosts: [],
		hostNetwork: false,
	};
	for (const [name, value] of optionsBefore) {
		if (!addOption(state, name, value)) {
			throw new ContainerError({ description: `'${name}' is not supported with --build-tool buildctl.` });
		}
	}
	addUserArgs(state, userArgs);
	for (const [name, value] of optionsAfter) {
		if (!addOption(state, name, value)) {
			throw new ContainerError({ description: `'${name}' is not supported with --build-tool buildctl.` });
		}
	}

	const { args } = state;
	if (state.hosts.length) {
		// The Dockerfile frontend reads one `add-hosts` option with `host=ip` entries.
		args.push('--opt', `add-hosts=${toCsv(state.hosts)}`);
	}
	if (state.hostNetwork) {
		args.push('--allow', 'network.host');
	}
	args.push('--local', `context=${context}`);
	const dockerfile = state.dockerfile ?? path.join(context, 'Dockerfile');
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
	hosts: string[];
	hostNetwork: boolean;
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
		case '--add-host': {
			// `host:ip` or `host=ip` (IPv6 addresses contain ':').
			const separator = value!.includes('=') ? value!.indexOf('=') : value!.indexOf(':');
			state.hosts.push(separator === -1 ? value! : `${value!.slice(0, separator)}=${value!.slice(separator + 1)}`);
			return true;
		}
		case '--network':
			args.push('--opt', `force-network-mode=${value}`);
			state.hostNetwork = value === 'host';
			return true;
		case '--shm-size':
			args.push('--opt', `shm-size=${toBytes(value!)}`);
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
const userOptionsWithValue = new Set(['-f', '--file', '-t', '--tag', '--target', '--platform', '--build-arg', '--label', '--add-host', '--network', '--shm-size', '--secret', '--ssh', '--build-context', '--cache-from', '--cache-to', '-o', '--output']);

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
	return toCsv(attrs);
}

// `1g`, `512m`, ... as bytes, as buildx passes `--shm-size` to BuildKit.
function toBytes(size: string) {
	const match = /^\s*(\d+(?:\.\d+)?)\s*([kmgt]?)i?b?\s*$/i.exec(size);
	if (!match) {
		throw new ContainerError({ description: `Invalid size '${size}'.` });
	}
	const exponent = ['', 'k', 'm', 'g', 't'].indexOf(match[2].toLowerCase());
	return String(Math.round(parseFloat(match[1]) * 1024 ** exponent));
}

function toCsv(fields: string[]) {
	return fields.map(field => field.includes(',') || field.includes('"') ? `"${field.replace(/"/g, '""')}"` : field).join(',');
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

/** The `build` of a Docker Compose service as `docker compose config` outputs it, with absolute paths. */
export interface ComposeServiceBuild {
	context?: string;
	dockerfile?: string;
	target?: string;
	args?: Record<string, string | null>;
	labels?: Record<string, string> | string[];
	cache_from?: string[];
	cache_to?: string[];
	additional_contexts?: Record<string, string>;
	platforms?: string[];
	secrets?: ({ source: string; target?: string } | string)[];
	ssh?: string[];
	extra_hosts?: string[] | Record<string, string | string[]>;
	network?: string;
	shm_size?: string | number;
	pull?: boolean;
	no_cache?: boolean;
	tags?: string[];
	[key: string]: unknown;
}

/** Top-level `secrets` of a Docker Compose configuration. */
export type ComposeSecrets = Record<string, { file?: string; environment?: string } | undefined>;

const supportedComposeBuildKeys = new Set(['context', 'dockerfile', 'target', 'args', 'labels', 'cache_from', 'cache_to', 'additional_contexts', 'platforms', 'secrets', 'ssh', 'extra_hosts', 'network', 'shm_size', 'pull', 'no_cache', 'tags']);

export interface ComposeServiceBuildctlInput {
	service: string;
	/** The service's `image`. */
	image?: string;
	/** The service's `build`, undefined for a service with only an `image`. */
	build?: ComposeServiceBuild;
	secrets?: ComposeSecrets;
	/** The build with Features (or the image metadata label), see `ImageBuildOptions`. */
	features?: { dockerfilePath: string; target: string; buildArgs: Record<string, string>; buildKitContexts: Record<string, string> };
	/** The context for a service with only an `image`. */
	emptyContext: string;
	/** `--image-name`. */
	imageNames: string[];
	platform?: string;
	push: boolean;
	output?: string;
	cacheTo?: string;
	cacheFrom: string[];
	labels: string[];
	noCache: boolean;
	isTTY: boolean;
}

/**
 * The `buildctl build` arguments for the image of a Docker Compose service (`devcontainer build`), instead of
 * `docker compose build` with an override file. Returns the image names: `--image-name`, otherwise the service's
 * `image` and `build.tags` when the service has a `build` (as `docker compose build` tags it).
 */
export function toComposeServiceBuildctlArgs(input: ComposeServiceBuildctlInput): { args: string[]; imageNames: string[] } {
	const { build, features } = input;
	const unsupported = Object.keys(build || {}).filter(key => !supportedComposeBuildKeys.has(key));
	if (unsupported.length) {
		throw new ContainerError({ description: `Docker Compose build option(s) ${unsupported.map(key => `'${key}'`).join(', ')} of service '${input.service}' not supported with --build-tool buildctl.` });
	}
	if (!build && !features) {
		throw new ContainerError({ description: `Service '${input.service}' has no build and no Features to build with --build-tool buildctl.` });
	}

	const imageNames = input.imageNames.length ? input.imageNames : build ? [input.image, ...build.tags || []].filter((name): name is string => !!name) : [];
	const context = build?.context || input.emptyContext;
	const options: BuildxOption[] = [];

	const platform = input.platform || build?.platforms?.join(',');
	if (platform) {
		options.push(['--platform', platform]);
	}
	if (input.push) {
		options.push(['--push']);
	} else if (input.output) {
		options.push(['--output', input.output]);
	}
	for (const cacheTo of input.cacheTo ? [input.cacheTo] : build?.cache_to || []) {
		options.push(['--cache-to', cacheTo]);
	}
	if (!isBuildxCacheToInline(input.cacheTo)) {
		options.push(['--build-arg', 'BUILDKIT_INLINE_CACHE=1']);
	}
	options.push(['-f', features?.dockerfilePath || path.resolve(context, build?.dockerfile || 'Dockerfile')]);
	imageNames.forEach(name => options.push(['-t', name]));
	const target = features ? features.target : build?.target;
	if (target) {
		options.push(['--target', target]);
	}
	if (input.noCache || build?.no_cache) {
		options.push(['--no-cache']);
	} else {
		[...build?.cache_from || [], ...input.cacheFrom].forEach(cacheFrom => options.push(['--cache-from', cacheFrom]));
	}
	if (build?.pull || input.noCache) {
		options.push(['--pull']);
	}
	for (const [key, value] of Object.entries(build?.args || {})) {
		if (value !== null && value !== undefined) {
			options.push(['--build-arg', `${key}=${value}`]);
		}
	}
	const labels = Array.isArray(build?.labels) ? build!.labels : Object.entries(build?.labels || {}).map(([key, value]) => `${key}=${value}`);
	[...labels, ...input.labels].forEach(label => options.push(['--label', label]));
	for (const [name, source] of Object.entries(build?.additional_contexts || {})) {
		options.push(['--build-context', `${name}=${source}`]);
	}
	const extraHosts = Array.isArray(build?.extra_hosts) ? build!.extra_hosts : Object.entries(build?.extra_hosts || {}).flatMap(([host, ips]) => (Array.isArray(ips) ? ips : [ips]).map(ip => `${host}=${ip}`));
	extraHosts.forEach(host => options.push(['--add-host', host]));
	if (build?.network) {
		options.push(['--network', build.network]);
	}
	if (build?.shm_size !== undefined) {
		options.push(['--shm-size', String(build.shm_size)]);
	}
	for (const secret of build?.secrets || []) {
		const { source, target: id } = typeof secret === 'string' ? { source: secret, target: undefined } : secret;
		const definition = input.secrets?.[source];
		const src = definition?.file ? `src=${definition.file}` : definition?.environment ? `env=${definition.environment}` : undefined;
		if (!src) {
			throw new ContainerError({ description: `Secret '${source}' of service '${input.service}' needs a 'file' or 'environment' with --build-tool buildctl.` });
		}
		options.push(['--secret', `id=${id || source},${src}`]);
	}
	(build?.ssh || []).forEach(ssh => options.push(['--ssh', ssh]));
	// Features last, so their build args override the service's.
	for (const [key, value] of Object.entries(features?.buildArgs || {})) {
		options.push(['--build-arg', `${key}=${value}`]);
	}
	for (const [name, source] of Object.entries(features?.buildKitContexts || {})) {
		options.push(['--build-context', `${name}=${source}`]);
	}
	if (input.push && !imageNames.length) {
		throw new ContainerError({ description: `--push requires --image-name for service '${input.service}' with --build-tool buildctl.` });
	}
	return { args: toBuildctlArgsFromOptions(options, [], [], context, { isTTY: input.isTTY }), imageNames };
}
