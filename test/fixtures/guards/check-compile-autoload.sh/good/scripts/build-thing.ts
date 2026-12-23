// Known-GOOD: spawn-array compile carrying the flag on the same line.
declare const spawnSync: (cmd: string, args: string[], opts: unknown) => unknown;
declare const binPath: string;
declare const ROOT: string;
spawnSync('bun', ['build', '--compile', '--no-compile-autoload-bunfig', '--no-compile-autoload-dotenv', '--define', 'GBRAIN_DOTENV_AUTOLOAD_OFF=true', '--outfile', binPath, 'src/cli.ts'], { cwd: ROOT });
export {};
