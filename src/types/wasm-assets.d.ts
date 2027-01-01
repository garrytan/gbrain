/** `import p from './x.wasm' with { type: 'file' }`: the asset's path (source tree in dev, bundler path in a compiled binary). */
declare module '*.wasm' {
  const path: string;
  export default path;
}
