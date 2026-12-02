import { Effect, FileSystem, Path, type PlatformError } from 'effect';

export const sourceFiles = Effect.fn('test.sourceFiles')(function* (
	directory: string
): Effect.fn.Return<string[], PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const files: string[] = [];
	for (const entry of yield* fs.readDirectory(directory)) {
		const entryPath = path.join(directory, entry);
		const stat = yield* fs.stat(entryPath);
		if (stat.type === 'Directory') files.push(...(yield* sourceFiles(entryPath)));
		else if (stat.type === 'File' && entryPath.endsWith('.ts')) files.push(entryPath);
	}
	return files.sort();
});
