// Reads a '1'-valued test flag from window.process.env without needing @types/node.
export function envFlag(name: string): boolean {
  return (window as Window & { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name] === '1';
}
