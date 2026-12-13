export interface ReleaseManifest {
  name: string;
  version: string;
  tag: string;
  sourceRevision: string;
  package: { file: string; sha256: string; size: number };
}

export interface CommandResult {
  status: number;
  stdout: string;
  stderr: string;
  error?: Error;
}

/** Decoded result envelopes from each certified CLI invocation. */
export type ConsumerOutputs = Record<
  "version" | "help" | "home" | "initPlan" | "initCreate" | "initRepeat" | "build",
  Record<string, unknown>
>;

export const repositoryRoot: string;
export const packageName: string;
export const version: string;
export const sourceTag: string;
export const tarballName: string;
export const bundleFiles: string[];
export const releaseRepository: string;
export function releaseAssetUrl(name: string): string;
export function digest(bytes: Uint8Array): string;
export function run(
  command: string,
  args: string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv },
): CommandResult;
export function revision(): string;
export function readTarball(bytes: Uint8Array): Map<string, Buffer>;
export function inspectTarball(bytes: Uint8Array): string[];
export function verifyBundle(
  directory: string,
  sourceSha?: string,
): { manifest: ReleaseManifest; files: string[] };
export function assembleBundle(
  directory: string,
  options?: { allowDirty?: boolean },
): { manifest: ReleaseManifest; files: string[] };
export function certifyConsumer(
  directory: string,
  consumerRoot: string,
  options?: { specifier?: string; sourceSha?: string; reactVersion?: string },
): { manifest: ReleaseManifest; tarball: string; outputs: ConsumerOutputs };
export function downloadRelease(directory: string): Promise<void>;
