/** The part of Bun's bundler API the CLI bundle script uses. Bun supplies it at run time. */
declare namespace Bun {
  type BuildPluginResolveArgs = { path: string; importer: string };

  type BuildPlugin = {
    name: string;
    setup: (build: {
      onResolve: (
        options: { filter: RegExp },
        callback: (args: BuildPluginResolveArgs) => { path: string } | undefined,
      ) => void;
    }) => void;
  };

  type BuildConfig = {
    entrypoints: string[];
    outdir: string;
    root?: string;
    target: 'node' | 'bun' | 'browser';
    format: 'esm';
    splitting: boolean;
    sourcemap: 'external' | 'linked' | 'inline' | 'none';
    metafile: true;
    naming: { entry: string; chunk: string };
    external: string[];
    plugins: BuildPlugin[];
  };

  type BuildMetafile = {
    inputs: Record<string, { bytes: number }>;
    outputs: Record<string, { bytes: number; inputs: Record<string, { bytesInOutput: number }> }>;
  };

  type BuildOutput = {
    success: boolean;
    logs: unknown[];
    outputs: Array<{ path: string; kind: string }>;
    metafile: BuildMetafile;
  };

  function build(config: BuildConfig): Promise<BuildOutput>;
}
