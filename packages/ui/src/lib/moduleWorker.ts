/**
 * Starts a module worker from a built asset. A browser starts no worker from
 * another origin, and in VS Code the page has its own while its files come from
 * the PiChamber server. There a worker of the page's own imports the file.
 */
export const createModuleWorker = (url: string): Worker => {
  const { href, origin } = new URL(url, document.baseURI);
  if (origin === window.location.origin) return new Worker(url, { type: 'module' });
  const source = new Blob([`import ${JSON.stringify(href)};`], { type: 'text/javascript' });
  return new Worker(URL.createObjectURL(source), { type: 'module' });
};
