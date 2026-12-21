// Vite's `?raw` suffix inlines a file as a string at build time. Tests run inside
// workerd (no `fs`), so this is how the sample logs reach them.
declare module "*?raw" {
  const content: string;
  export default content;
}
