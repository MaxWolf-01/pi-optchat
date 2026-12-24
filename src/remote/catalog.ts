export const REMOTE_PROTOCOL = 2;

/** The app keeps a local catalog socket and pipes a separate link per connected machine.
 * `computers` is the enabled and ready subset of `machines`; omission offers no remote desktops. */
export type Announcement = { kind: 'machines'; machines: string[]; computers?: string[] } | { kind: 'link'; machine: string; cwd?: string };
export type CatalogEvent = { kind: 'connect' | 'idle' | 'busy'; machine: string; useMemory?: boolean };
