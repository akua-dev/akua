import { expect, layer, test } from '@effect/vitest';
import { BunCrypto, BunServices } from '@effect/platform-bun';
import { Config, Console, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from 'effect';
import { Digest } from 'effect/crypto';
import { Command } from 'effect/cli';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import * as release from '../scripts/release';
import packageJson from '../package.json';
import { RELEASE_TARGETS, releaseCommand } from '../scripts/release';
import { bytesToHex, ReleaseFailure, ReleaseHost } from '../scripts/runtime/release-services';
import { makeReleaseHostLive } from '../scripts/runtime/release-host-live';

const TEST_SOURCE_SHA = '0123456789abcdef0123456789abcdef01234567';

const releaseTestLayer = Layer.unwrap(
	Effect.gen(function* () {
		const zipperPath = Option.getOrUndefined(
			yield* Config.option(Config.String('PLATFORM_CLI_TEST_ZIPPER'))
		);
		return Layer.effect(
			ReleaseHost,
			ReleaseHost.use((host) =>
				Effect.succeed(
					ReleaseHost.of({
						...host,
						packageExistingExecutables: (input) =>
							host.packageExistingExecutables({
								...input,
								zipperPath: input.zipperPath ?? zipperPath
							})
					})
				)
			)
		).pipe(Layer.provide(makeReleaseHostLive(zipperPath)));
	})
);
const releaseTempDirectory = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const directory = path.resolve('dist', 'release');
	yield* fs.makeDirectory(directory, { recursive: true });
	return yield* fs.makeTempDirectoryScoped({ directory, prefix: '.tmp-akua-release-' });
});
layer(Layer.mergeAll(releaseTestLayer, BunServices.layer, BunCrypto.layer), {
	excludeTestServices: true
})('release target contract', (it) => {
	it.effect('renders the release matrix as JSON through the matrix subcommand', () =>
		Effect.gen(function* () {
			const stdout: string[] = [];

			const testConsole = {
				...globalThis.console,
				log: (value: string) => {
					stdout.push(value);
				}
			};

			yield* Command.runWith(releaseCommand, { version: 'test' })(['matrix']).pipe(
				Effect.provideService(Console.Console, testConsole)
			);

			expect(JSON.parse(stdout.join('\n'))).toEqual({
				include: RELEASE_TARGETS.map((target) => ({
					target: target.id,
					runner: target.runner
				}))
			});
		})
	);

	it.effect('public release operations preserve the injected host failure', () =>
		Effect.gen(function* () {
			const program: Effect.Effect<void, Error, ReleaseHost> =
				release.assertSafeOutputDirectory('/virtual/output');
			const failure = yield* program.pipe(
				Effect.provideService(ReleaseHost, {
					sha256: () => Effect.die('unused'),
					hostTargetId: Effect.die('unused'),
					planUploads: () => Effect.die('unused'),
					assertSafeOutputDirectory: (output) =>
						Effect.fail(new ReleaseFailure({ message: `injected host: ${output}` })),
					packageExistingExecutables: () => Effect.die('unused'),
					assembleReleasePackages: () => Effect.die('unused'),
					packageRelease: () => Effect.die('unused'),
					smokeReleaseArtifact: () => Effect.die('unused'),
					verifyReleaseDirectory: () => Effect.die('unused')
				}),
				Effect.flip
			);
			expect(failure.message).toBe('injected host: /virtual/output');
		})
	);

	test('defines the five tested Bun targets in stable order', () => {
		expect(release.RELEASE_TARGETS).toEqual([
			{
				id: 'darwin-arm64',
				bunTarget: 'bun-darwin-arm64',
				os: 'darwin',
				arch: 'arm64',
				archive: 'tar.gz',
				executable: 'akua',
				runner: 'macos-15',
				homebrew: { os: 'macos', arch: 'arm' }
			},
			{
				id: 'darwin-x64',
				bunTarget: 'bun-darwin-x64',
				os: 'darwin',
				arch: 'x64',
				archive: 'tar.gz',
				executable: 'akua',
				runner: 'macos-15-intel',
				homebrew: { os: 'macos', arch: 'intel' }
			},
			{
				id: 'linux-arm64',
				bunTarget: 'bun-linux-arm64',
				os: 'linux',
				arch: 'arm64',
				archive: 'tar.gz',
				executable: 'akua',
				runner: 'ubuntu-24.04-arm',
				homebrew: { os: 'linux', arch: 'arm' }
			},
			{
				id: 'linux-x64',
				bunTarget: 'bun-linux-x64-baseline',
				os: 'linux',
				arch: 'x64',
				archive: 'tar.gz',
				executable: 'akua',
				runner: 'ubuntu-24.04',
				homebrew: { os: 'linux', arch: 'intel' }
			},
			{
				id: 'windows-x64',
				bunTarget: 'bun-windows-x64-baseline',
				os: 'windows',
				arch: 'x64',
				archive: 'zip',
				executable: 'akua.exe',
				runner: 'windows-2025'
			}
		]);
	});

	test('derives the GitHub Actions matrix from the release target contract', () => {
		const releaseMatrix = release.releaseMatrix;

		expect(releaseMatrix()).toEqual({
			include: [
				{ target: 'darwin-arm64', runner: 'macos-15' },
				{ target: 'darwin-x64', runner: 'macos-15-intel' },
				{ target: 'linux-arm64', runner: 'ubuntu-24.04-arm' },
				{ target: 'linux-x64', runner: 'ubuntu-24.04' },
				{ target: 'windows-x64', runner: 'windows-2025' }
			]
		});
	});

	test('derives versioned archive and checksum names', () => {
		const targets = release.RELEASE_TARGETS;
		const artifactName = release.artifactName;

		expect(targets.map((target) => artifactName('1.2.3', target))).toEqual([
			'akua-v1.2.3-darwin-arm64.tar.gz',
			'akua-v1.2.3-darwin-x64.tar.gz',
			'akua-v1.2.3-linux-arm64.tar.gz',
			'akua-v1.2.3-linux-x64.tar.gz',
			'akua-v1.2.3-windows-x64.zip'
		]);
	});

	it.effect('renders standard SHA-256 checksum lines', () =>
		Effect.gen(function* () {
			const sha256 = release.sha256;
			const checksumLine = release.checksumLine;
			const bytes = new TextEncoder().encode('akua\n');
			const digest = bytesToHex(yield* (yield* Digest.Digest).digest(Digest.sha256, bytes));

			expect(yield* sha256(bytes)).toBe(digest);
			expect(checksumLine('akua-v1.2.3-linux-x64.tar.gz', digest)).toBe(
				`${digest}  akua-v1.2.3-linux-x64.tar.gz\n`
			);
		})
	);

	test('rejects zero-filled compiled outputs before release packaging', () => {
		const assertCompiledExecutable = release.assertCompiledExecutable;

		expect(() =>
			Effect.runSync(assertCompiledExecutable({ id: 'linux-x64', os: 'linux' }, new Uint8Array(64)))
		).toThrow('invalid linux header');
		expect(() =>
			Effect.runSync(
				assertCompiledExecutable(
					{ id: 'linux-x64', os: 'linux' },
					new Uint8Array([0x7f, 0x45, 0x4c, 0x46])
				)
			)
		).not.toThrow();
	});

	it.effect('plans uploads for only release assets missing from an identical existing subset', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			expect(typeof release.planReleaseUploads).toBe('function');
			if (typeof release.planReleaseUploads !== 'function') {
				return;
			}
			const planReleaseUploads = release.planReleaseUploads;
			const releaseAssetNames = release.releaseAssetNames;
			const root = yield* releaseTempDirectory;
			const candidateDir = path.join(root, 'candidate');
			const existingDir = path.join(root, 'existing');
			const assetNames = yield* releaseAssetNames('1.2.3');
			yield* fs.makeDirectory(candidateDir, { recursive: true });
			yield* fs.makeDirectory(existingDir, { recursive: true });
			for (const name of assetNames) {
				yield* fs.writeFileString(path.join(candidateDir, name), `candidate ${name}\n`);
			}
			yield* fs.copyFile(
				path.join(candidateDir, assetNames[0]),
				path.join(existingDir, assetNames[0])
			);
			yield* fs.copyFile(
				path.join(candidateDir, assetNames[4]),
				path.join(existingDir, assetNames[4])
			);

			expect(yield* planReleaseUploads(candidateDir, existingDir, '1.2.3')).toEqual(
				assetNames
					.filter((_, index) => index !== 0 && index !== 4)
					.map((name) => path.join(candidateDir, name))
			);
		})
	);

	it.effect('rejects an existing release asset that differs from the candidate', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			expect(typeof release.planReleaseUploads).toBe('function');
			if (typeof release.planReleaseUploads !== 'function') {
				return;
			}
			const planReleaseUploads = release.planReleaseUploads;
			const releaseAssetNames = release.releaseAssetNames;
			const root = yield* releaseTempDirectory;
			const candidateDir = path.join(root, 'candidate');
			const existingDir = path.join(root, 'existing');
			const assetNames = yield* releaseAssetNames('1.2.3');
			yield* fs.makeDirectory(candidateDir, { recursive: true });
			yield* fs.makeDirectory(existingDir, { recursive: true });
			for (const name of assetNames) {
				yield* fs.writeFileString(path.join(candidateDir, name), `candidate ${name}\n`);
			}
			yield* fs.writeFileString(path.join(existingDir, assetNames[0]), 'different bytes\n');

			expect(
				(yield* Effect.flip(planReleaseUploads(candidateDir, existingDir, '1.2.3'))).message
			).toContain(`Existing release asset does not match candidate: ${assetNames[0]}`);
		})
	);

	it.effect('verifies immutable legacy releases and validates supplied projection provenance', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const zipperPath = Option.getOrUndefined(
				yield* Config.option(Config.String('PLATFORM_CLI_TEST_ZIPPER'))
			);
			const host = yield* ReleaseHost;
			const releaseRoot = path.resolve('dist', 'release');
			yield* fs.makeDirectory(releaseRoot, { recursive: true });
			const root = yield* fs.makeTempDirectoryScoped({
				directory: releaseRoot,
				prefix: '.tmp-akua-release-'
			});
			const executable = path.join(root, 'akua-fixture');
			const outputDir = path.join(root, 'release');
			yield* fs.writeFileString(executable, '#!/bin/sh\necho akua fixture\n');
			yield* fs.chmod(executable, 0o755);
			yield* host.packageExistingExecutables({
				version: '1.2.3',
				outputDir,
				binaries: Object.fromEntries(RELEASE_TARGETS.map((target) => [target.id, executable])),
				packageVersion: '0.9.6',
				sourceSha: TEST_SOURCE_SHA,
				zipperPath
			});
			const manifestPath = path.join(outputDir, 'akua-v1.2.3-manifest.json');
			const manifest = yield* Schema.decodeEffect(
				Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
			)(yield* fs.readFileString(manifestPath));
			const source = yield* Schema.decodeUnknownEffect(
				Schema.Struct({ repository: Schema.String, sha: Schema.String, subtree: Schema.String })
			)(manifest.source);
			const historicalManifest = JSON.stringify({
				...manifest,
				source: { ...source, subtree: 'oss/akua/cli' }
			});
			yield* fs.writeFileString(manifestPath, historicalManifest);
			yield* host.verifyReleaseDirectory(outputDir, '1.2.3');
			expect(yield* fs.readFileString(manifestPath)).toBe(historicalManifest);
			const projection = {
				sha: '2'.repeat(40),
				filter: ':[:/oss/akua,:/tools/akuapkg/source]',
				josh: `ghcr.io/josh-project/josh-proxy@sha256:${'3'.repeat(64)}`
			};
			yield* fs.writeFileString(manifestPath, JSON.stringify({ ...manifest, projection }));
			yield* host.verifyReleaseDirectory(outputDir, '1.2.3');
			for (const missing of ['sha', 'filter', 'josh']) {
				yield* fs.writeFileString(
					manifestPath,
					JSON.stringify({
						...manifest,
						projection: Object.fromEntries(
							Object.entries(projection).filter(([key]) => key !== missing)
						)
					})
				);
				const failure = yield* host.verifyReleaseDirectory(outputDir, '1.2.3').pipe(Effect.flip);
				expect(failure.message).toBe('Release projection is invalid');
			}
			for (const invalidSource of [
				{ ...source, subtree: 'oss/akua/unknown' },
				{ ...source, repository: 'other/repository', subtree: 'oss/akua/cli' }
			]) {
				yield* fs.writeFileString(
					manifestPath,
					JSON.stringify({ ...manifest, source: invalidSource })
				);
				const failure = yield* host.verifyReleaseDirectory(outputDir, '1.2.3').pipe(Effect.flip);
				expect(failure.message).toBe('Release manifest provenance is invalid');
			}
			yield* fs.writeFileString(manifestPath, historicalManifest);
			yield* fs.writeFileString(path.join(outputDir, 'akua-v1.2.3-linux-x64.tar.gz'), 'tampered');
			const failure = yield* host.verifyReleaseDirectory(outputDir, '1.2.3').pipe(Effect.flip);
			expect(failure.message).toMatch(/checksum/i);
		})
	);

	it.effect('packages each akua executable alone with its provenance', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			const targets = release.RELEASE_TARGETS;
			const packageExistingExecutables = release.packageExistingExecutables;
			const verifyReleaseDirectory = release.verifyReleaseDirectory;
			const root = yield* releaseTempDirectory;
			const source = path.join(root, 'akua-fixture');
			const outputDir = path.join(root, 'release');
			yield* fs.writeFileString(source, '#!/bin/sh\necho akua fixture\n');
			yield* fs.chmod(source, 0o755);
			yield* packageExistingExecutables({
				version: '1.2.3',
				outputDir,
				binaries: Object.fromEntries(targets.map((target) => [target.id, source])),
				packageVersion: '0.9.6',
				sourceSha: TEST_SOURCE_SHA
			});

			expect(yield* verifyReleaseDirectory(outputDir, '1.2.3')).toBeUndefined();
			const manifest = JSON.parse(
				yield* fs.readFileString(path.join(outputDir, 'akua-v1.2.3-manifest.json'))
			);
			expect(manifest).toMatchObject({
				schema_version: 1,
				executable: 'akua',
				version: '1.2.3',
				checksums: 'akua-v1.2.3-checksums.txt',
				homebrew_manifest: 'akua-v1.2.3-homebrew.json',
				source: {
					repository: 'akua-dev/cnap',
					sha: TEST_SOURCE_SHA,
					subtree: 'oss/akua/packages/cli'
				},
				dependencies: [{ name: 'akuapkg', version: '0.9.6' }]
			});
			expect(manifest.assets).toHaveLength(5);
			expect(manifest.assets.map((asset: { target: string }) => asset.target)).toEqual(
				targets.map((target) => target.id)
			);

			const homebrew = JSON.parse(
				yield* fs.readFileString(path.join(outputDir, 'akua-v1.2.3-homebrew.json'))
			);
			expect(homebrew).toMatchObject({
				schema_version: 1,
				formula: 'akua',
				version: '1.2.3',
				release: 'https://github.com/akua-dev/akua/releases/tag/v1.2.3'
			});
			expect(Object.keys(homebrew.platforms)).toEqual([
				'macos_arm',
				'macos_intel',
				'linux_arm',
				'linux_intel'
			]);
			expect(homebrew.platforms.linux_intel.url).toBe(
				'https://github.com/akua-dev/akua/releases/download/v1.2.3/akua-v1.2.3-linux-x64.tar.gz'
			);

			const extractDir = path.join(root, 'extract');
			yield* fs.makeDirectory(extractDir, { recursive: true });
			const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
			const child = yield* spawner.spawn(
				ChildProcess.make('tar', [
					'-xzf',
					path.join(outputDir, 'akua-v1.2.3-linux-x64.tar.gz'),
					'-C',
					extractDir
				])
			);
			expect(yield* child.exitCode).toBe(0);
			expect((yield* fs.stat(path.join(extractDir, 'akua'))).mode & 0o777).toBe(0o755);
			expect(yield* fs.readFileString(path.join(extractDir, 'akua'))).toEqual(
				yield* fs.readFileString(source)
			);
		})
	);

	it.effect('packages byte-identical release assets across repeated builds', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			const targets = release.RELEASE_TARGETS;
			const releaseAssetNames = release.releaseAssetNames;
			const packageExistingExecutables = release.packageExistingExecutables;
			const root = yield* releaseTempDirectory;
			const source = path.join(root, 'akua-fixture');
			const firstOutputDir = path.join(root, 'first');
			const secondOutputDir = path.join(root, 'second');
			const binaries = Object.fromEntries(targets.map((target) => [target.id, source]));
			yield* fs.writeFileString(source, '#!/bin/sh\necho akua fixture\n');
			yield* fs.chmod(source, 0o755);

			yield* packageExistingExecutables({
				version: '1.2.3',
				outputDir: firstOutputDir,
				binaries,
				packageVersion: '0.9.6',
				sourceSha: TEST_SOURCE_SHA
			});
			yield* Effect.sleep('2100 millis');
			yield* packageExistingExecutables({
				version: '1.2.3',
				outputDir: secondOutputDir,
				binaries,
				packageVersion: '0.9.6',
				sourceSha: TEST_SOURCE_SHA
			});

			for (const name of yield* releaseAssetNames('1.2.3')) {
				const [first, second] = yield* Effect.all([
					fs.readFileString(path.join(firstOutputDir, name)),
					fs.readFileString(path.join(secondOutputDir, name))
				]);
				expect(second, `Repeated release packaging changed ${name}`).toBe(first);
			}
		})
	);

	it.effect('verification rejects an archive changed after checksumming', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			const targets = release.RELEASE_TARGETS;
			const packageExistingExecutables = release.packageExistingExecutables;
			const verifyReleaseDirectory = release.verifyReleaseDirectory;
			const root = yield* releaseTempDirectory;
			const source = path.join(root, 'akua-fixture');
			const outputDir = path.join(root, 'release');
			yield* fs.writeFileString(source, '#!/bin/sh\necho akua fixture\n');
			yield* fs.chmod(source, 0o755);
			yield* packageExistingExecutables({
				version: '1.2.3',
				outputDir,
				binaries: Object.fromEntries(targets.map((target) => [target.id, source])),
				packageVersion: '0.9.6',
				sourceSha: TEST_SOURCE_SHA
			});
			yield* fs.writeFileString(path.join(outputDir, 'akua-v1.2.3-linux-x64.tar.gz'), 'tampered');

			expect((yield* Effect.flip(verifyReleaseDirectory(outputDir, '1.2.3'))).message).toContain(
				'checksum mismatch'
			);
		})
	);

	it.effect(
		'rejects release output directories that could erase the checkout or filesystem root',
		() =>
			Effect.gen(function* () {
				const path = yield* Path.Path;
				const assertSafeOutputDirectory = release.assertSafeOutputDirectory;

				expect((yield* Effect.flip(assertSafeOutputDirectory(process.cwd()))).message).toContain(
					'Unsafe release output directory'
				);
				expect(
					(yield* Effect.flip(assertSafeOutputDirectory(path.parse(process.cwd()).root))).message
				).toContain('Unsafe release output directory');
				expect(
					(yield* Effect.flip(assertSafeOutputDirectory(path.join(process.cwd(), 'src')))).message
				).toContain('Unsafe release output directory');
				expect(
					(yield* Effect.flip(assertSafeOutputDirectory(path.join(process.cwd(), 'docs')))).message
				).toContain('Unsafe release output directory');
				expect(
					(yield* Effect.flip(assertSafeOutputDirectory(path.join(process.cwd(), 'dist', 'js'))))
						.message
				).toContain('Unsafe release output directory');
				expect(
					yield* assertSafeOutputDirectory(path.join(process.cwd(), 'dist', 'release'))
				).toBeUndefined();
			})
	);

	it.effect('rejects release output paths beneath a symlinked ancestor', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			const assertSafeOutputDirectory = release.assertSafeOutputDirectory;
			const root = yield* releaseTempDirectory;
			const target = yield* fs.makeTempDirectoryScoped();
			const linkedDirectory = path.join(root, 'linked-output');
			yield* fs.symlink(target, linkedDirectory);
			expect(
				(yield* Effect.flip(assertSafeOutputDirectory(path.join(linkedDirectory, 'release'))))
					.message
			).toContain('symlink');
		})
	);

	it.effect('verification rejects a Homebrew manifest that does not match verified assets', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			const targets = release.RELEASE_TARGETS;
			const packageExistingExecutables = release.packageExistingExecutables;
			const verifyReleaseDirectory = release.verifyReleaseDirectory;
			const root = yield* releaseTempDirectory;
			const source = path.join(root, 'akua-fixture');
			const outputDir = path.join(root, 'release');
			yield* fs.writeFileString(source, '#!/bin/sh\necho akua fixture\n');
			yield* fs.chmod(source, 0o755);
			yield* packageExistingExecutables({
				version: '1.2.3',
				outputDir,
				binaries: Object.fromEntries(targets.map((target) => [target.id, source])),
				packageVersion: '0.9.6',
				sourceSha: TEST_SOURCE_SHA
			});
			const manifestPath = path.join(outputDir, 'akua-v1.2.3-homebrew.json');
			const homebrew = JSON.parse(yield* fs.readFileString(manifestPath));
			homebrew.platforms.linux_intel.sha256 = '0'.repeat(64);
			yield* fs.writeFileString(manifestPath, `${JSON.stringify(homebrew, null, 2)}\n`);

			expect((yield* Effect.flip(verifyReleaseDirectory(outputDir, '1.2.3'))).message).toContain(
				'Homebrew manifest mismatch'
			);
		})
	);

	test('maps supported native hosts to release target IDs', () => {
		const releaseTargetIdForHost = release.releaseTargetIdForHost;

		expect(Effect.runSync(releaseTargetIdForHost('darwin', 'arm64'))).toBe('darwin-arm64');
		expect(Effect.runSync(releaseTargetIdForHost('darwin', 'x64'))).toBe('darwin-x64');
		expect(Effect.runSync(releaseTargetIdForHost('linux', 'arm64'))).toBe('linux-arm64');
		expect(Effect.runSync(releaseTargetIdForHost('linux', 'x64'))).toBe('linux-x64');
		expect(Effect.runSync(releaseTargetIdForHost('win32', 'x64'))).toBe('windows-x64');
		expect(() => Effect.runSync(releaseTargetIdForHost('win32', 'arm64'))).toThrow(
			'Unsupported release host'
		);
	});

	test('extracts Windows zip archives with native PowerShell', () => {
		const archiveExtractCommand = release.archiveExtractCommand;

		expect(
			archiveExtractCommand('zip', "D:\\a\\Robin's build\\akua.zip", 'C:\\install dir', 'win32')
		).toEqual([
			'powershell.exe',
			'-NoLogo',
			'-NoProfile',
			'-NonInteractive',
			'-Command',
			"Expand-Archive -LiteralPath 'D:\\a\\Robin''s build\\akua.zip' -DestinationPath 'C:\\install dir'"
		]);
	});

	it.effect('forwards the expected digest through the release smoke command', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
			const root = yield* fs.makeTempDirectoryScoped();
			const source = yield* path.fromFileUrl(new URL('..', import.meta.url));
			const output = path.join(root, 'dist', 'release');
			yield* fs.makeDirectory(output, { recursive: true });
			const host = yield* release.hostTargetId;
			const target = RELEASE_TARGETS.find((candidate) => candidate.id === host);
			if (target === undefined) return yield* Effect.die('Missing native release target');
			yield* fs.writeFileString(
				path.join(output, release.artifactName(packageJson.version, target)),
				'not an archive: the task must reject this digest before extraction'
			);
			const child = yield* spawner.spawn(
				ChildProcess.make(
					process.execPath,
					[
						path.join(source, 'scripts', 'release.ts'),
						'smoke',
						'--version',
						packageJson.version,
						'--output',
						output,
						'--archive-sha256',
						'0'.repeat(64)
					],
					{
						cwd: root,
						detached: false,
						extendEnv: true
					}
				)
			);
			const [stdout, stderr, exitCode] = yield* Effect.all(
				[
					child.stdout.pipe(Stream.decodeText(), Stream.mkString),
					child.stderr.pipe(Stream.decodeText(), Stream.mkString),
					child.exitCode
				],
				{ concurrency: 'unbounded' }
			);
			expect(exitCode).not.toBe(0);
			expect(stdout + stderr).toContain('Release smoke archive checksum mismatch');
		})
	);

	it.effect('rejects the wrong archive digest before extraction or execution', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			const root = yield* fs.makeTempDirectoryScoped();
			const targetId = yield* release.hostTargetId;
			const target = RELEASE_TARGETS.find((candidate) => candidate.id === targetId);
			expect(target).toBeDefined();
			if (target === undefined) return yield* Effect.die('Missing native release target');
			const archivePath = path.join(root, release.artifactName('1.2.3', target));
			yield* fs.writeFileString(archivePath, 'not an archive: must never be extracted');
			const failure = yield* release
				.smokeReleaseArtifact({
					version: '1.2.3',
					outputDir: root,
					targetId,
					archiveSha256: '0'.repeat(64)
				})
				.pipe(Effect.flip);
			expect(failure.message).toBe('Release smoke archive checksum mismatch');
		})
	);

	it.effect('rejects a foreign native target before reading its archive', () =>
		Effect.gen(function* () {
			const host = yield* release.hostTargetId;
			const foreign = host === 'windows-x64' ? 'linux-x64' : 'windows-x64';
			const failure = yield* release
				.smokeReleaseArtifact({
					version: '1.2.3',
					outputDir: '/does-not-exist',
					targetId: foreign,
					archiveSha256: '0'.repeat(64)
				})
				.pipe(Effect.flip);
			expect(failure.message).toBe(
				`Release smoke target ${foreign} does not match native host ${host}`
			);
		})
	);

	it.effect('reports a failed native check after resolving pinned dependencies', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const fs = yield* FileSystem.FileSystem;
			const zipper = yield* Config.option(Config.String('PLATFORM_CLI_TEST_ZIPPER'));
			const targets = release.RELEASE_TARGETS;
			const releaseRoot = path.join(process.cwd(), 'dist', 'release');
			yield* fs.makeDirectory(releaseRoot, { recursive: true });
			const root = yield* fs.makeTempDirectoryScoped({
				directory: releaseRoot,
				prefix: '.tmp-native-smoke-'
			});

			const source = path.join(root, 'akua-fixture');
			const outputDir = path.join(root, 'release');
			const smokeLog = path.join(root, 'smoke.log');
			yield* fs.writeFileString(
				source,
				`#!/bin/sh\nprintf '%s\\n' "$*" >> '${smokeLog}'\ncase "$1" in\n  --version) echo '{"status":"ok","data":{"version":"1.2.3"}}' ;;\n  --help) echo 'Usage: akua' ;;\n  commands) echo 'commands[1]' ;;\n  pkg)\n    case "$2" in\n      version) echo '{"version":"0.8.26"}' ;;\n      init) mkdir -p "$3"; echo fixture > "$3/inputs.example.yaml"; echo '{}' ;;\n      lock) test "$3" = --check || exit 2; touch dependencies-ready; echo '{}' ;;\n      check) if test -f '${smokeLog}.fail-check'; then echo '{"status":"fail","checks":[{"error":"fixture check failed"}]}'; echo 'fixture stderr diagnostic' >&2; exit 1; fi; test -f dependencies-ready || exit 1; test -f inputs.example.yaml || exit 2; echo '{}' ;;\n      render) test -f dependencies-ready || exit 1; test -f inputs.example.yaml || exit 2; mkdir -p deploy; echo manifest > deploy/manifest.yaml; echo '{}' ;;\n      *) exit 2 ;;\n    esac\n    ;;\n  *) exit 2 ;;\nesac\n`
			);
			yield* fs.chmod(source, 0o755);
			yield* release.packageExistingExecutables({
				version: '1.2.3',
				outputDir,
				binaries: Object.fromEntries(targets.map((target) => [target.id, source])),
				packageVersion: '0.9.6',
				sourceSha: TEST_SOURCE_SHA,
				zipperPath: Option.getOrUndefined(zipper)
			});

			const targetId = yield* release.hostTargetId;
			const target = RELEASE_TARGETS.find((candidate) => candidate.id === targetId);
			if (target === undefined) return yield* Effect.die('Missing native release target');
			const archiveSha256 = yield* release.sha256(
				yield* fs.readFile(path.join(outputDir, release.artifactName('1.2.3', target)))
			);
			yield* release.smokeReleaseArtifact({
				version: '1.2.3',
				outputDir,
				targetId,
				archiveSha256
			});
			expect((yield* fs.readFileString(smokeLog)).trim().split('\n')).toEqual([
				'--version --json',
				'--help',
				'commands --limit 1',
				'pkg version --json',
				'pkg init demo --json',
				'pkg lock --check --json',
				'pkg check --json',
				'pkg render --inputs inputs.example.yaml --out deploy --json'
			]);

			yield* fs.writeFileString(`${smokeLog}.fail-check`, '');
			const failure = yield* release
				.smokeReleaseArtifact({
					version: '1.2.3',
					outputDir,
					targetId,
					archiveSha256
				})
				.pipe(Effect.flip);
			expect(failure.message).toContain(',"pkg","check","--json"] failed (1):');
			expect(failure.message).toContain(
				'{"status":"fail","checks":[{"error":"fixture check failed"}]}'
			);
			expect(failure.message).toContain('fixture stderr diagnostic');
		})
	);

	it.effect(
		'rejects an install-smoke executable whose longer version contains the expected version',
		() =>
			Effect.gen(function* () {
				const path = yield* Path.Path;
				const fs = yield* FileSystem.FileSystem;
				const targets = release.RELEASE_TARGETS;
				const hostTargetId = release.hostTargetId;
				const packageExistingExecutables = release.packageExistingExecutables;
				const smokeReleaseArtifact = release.smokeReleaseArtifact;
				const root = yield* releaseTempDirectory;
				const source = path.join(root, 'akua-fixture');
				const outputDir = path.join(root, 'release');
				yield* fs.writeFileString(
					source,
					'#!/bin/sh\ncase "$1" in\n  --version) echo \'{"status":"ok","data":{"version":"11.2.3"}}\' ;;\n  --help) echo \'Usage: akua\' ;;\n  commands) echo \'commands[1]\' ;;\n  *) exit 2 ;;\nesac\n'
				);
				yield* fs.chmod(source, 0o755);
				yield* packageExistingExecutables({
					version: '1.2.3',
					outputDir,
					binaries: Object.fromEntries(targets.map((target) => [target.id, source])),
					packageVersion: '0.9.6',
					sourceSha: TEST_SOURCE_SHA
				});

				const targetId = yield* hostTargetId;
				expect(
					(yield* Effect.flip(
						smokeReleaseArtifact({
							version: '1.2.3',
							outputDir,
							targetId,
							archiveSha256: yield* Effect.gen(function* () {
								const fs = yield* FileSystem.FileSystem;
								const target = RELEASE_TARGETS.find((candidate) => candidate.id === targetId);
								if (target === undefined) return yield* Effect.die('Missing native release target');
								return yield* release.sha256(
									yield* fs.readFile(path.join(outputDir, release.artifactName('1.2.3', target)))
								);
							})
						})
					)).message
				).toContain('unexpected version');
			})
	);
});
