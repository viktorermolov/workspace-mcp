import { SHELL_ICON } from './shell-icons.ts';

export const WORKSPACE_NAV_ICONS = {
  tasks: 'M4 5h3v3H4v-3Zm5 .5h11v2H9v-2ZM4 10.5h3v3H4v-3Zm5 .5h11v2H9v-2Zm-5 5h3v3H4v-3Zm5 .5h11v2H9v-2Z',
  routines: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16Zm-1 2h2v5.4l3.7 2.2-1 1.7-4.7-2.8V6Z',
  changes: 'M12 3a9 9 0 1 1-9 9h2a7 7 0 1 0 2.05-4.95L9 9H3V3l2.64 2.64A8.97 8.97 0 0 1 12 3Zm-1 4h2v5l3.5 2.1-1 1.7L11 13V7Z',
  overview: 'M3 3h8v8H3zm10 0h8v8h-8zM3 13h8v8H3zm10 0h8v8h-8z',
  home: 'M3 3h8v8H3zm10 0h8v8h-8zM3 13h8v8H3zm10 0h8v8h-8z',
  // Inbox: a tray with a slot, drawn as an outline (even-odd).
  inbox: 'M5 3h14l3 10v8H2v-8L5 3Zm1.5 2-2.4 8H9l1 2h4l1-2h4.9l-2.4-8h-11ZM4 15v4h16v-4h-3.8l-1 2H8.8l-1-2H4Z',
  projects: 'M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6Zm2 2v10h14V8H5Z',
  // Restored v0.9.0 Map tab glyph: three nodes joined by a branching line (team hierarchy).
  map: 'M12 3a3 3 0 1 1 0 6 3 3 0 0 1 0-6Zm-6 12a3 3 0 1 1 0 6 3 3 0 0 1 0-6Zm12 0a3 3 0 1 1 0 6 3 3 0 0 1 0-6ZM11 9h2v3l4 3-1.2 1.6L12 13.8l-3.8 2.8L7 15l4-3V9Z',
  more: 'M5 10a2 2 0 1 1 0 4 2 2 0 0 1 0-4Zm7 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4Zm7 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4Z',
  roles: 'M12 2a4 4 0 1 1 0 8 4 4 0 0 1 0-8Zm-7 18v-2a7 7 0 0 1 14 0v2H5Z',
  team: 'M12 2a4 4 0 1 1 0 8 4 4 0 0 1 0-8Zm-7 18v-2a7 7 0 0 1 14 0v2H5Z',
  // Documents hub (#357): open book matching the Reading shell glyph.
  documents: 'M3 4a2 2 0 0 0-2 2v13h8c1.2 0 2 .5 3 1.4 1-.9 1.8-1.4 3-1.4h8V6a2 2 0 0 0-2-2h-6c-1.2 0-2.2.4-3 1.1A4.6 4.6 0 0 0 9 4H3Zm0 2h6c.8 0 1.5.3 2 .9v10.5c-.6-.3-1.3-.4-2-.4H3V6Zm18 0v11h-6c-.7 0-1.4.1-2 .4V6.9c.5-.6 1.2-.9 2-.9h6Z',
  // Personal (#442): a heart, for the owner's own matters.
  personal: 'M12 21.2 10.6 20C5.4 15.4 2 12.3 2 8.5 2 5.4 4.4 3 7.5 3c1.7 0 3.4.8 4.5 2.1C13.1 3.8 14.8 3 16.5 3 19.6 3 22 5.4 22 8.5c0 3.8-3.4 6.9-8.6 11.5L12 21.2Z',
  activity: SHELL_ICON.log,
  // Settings: an eight-tooth gear with a hole (even-odd).
  settings: 'M21.8 9.9v4.2h-2.7l-.6 1.4 1.9 1.9-3 3-1.9-1.9-1.4.6v2.7H9.9v-2.7l-1.4-.6-1.9 1.9-3-3 1.9-1.9-.6-1.4H2.2V9.9h2.7l.6-1.4-1.9-1.9 3-3 1.9 1.9 1.4-.6V2.2h4.2v2.7l1.4.6 1.9-1.9 3 3-1.9 1.9.6 1.4h2.7ZM12 8.8a3.2 3.2 0 1 0 0 6.4 3.2 3.2 0 1 0 0-6.4Z',
  platforms: SHELL_ICON.platforms,
  access: SHELL_ICON.roles,
  github: SHELL_ICON.issues,
  webhooks: SHELL_ICON.webhooks,
  data: SHELL_ICON.data,
  passkeys: SHELL_ICON.passkeys,
  // Settings › Agents (0014): an outlined person, with the even-odd holes of the other Settings glyphs.
  agents: 'M12 2a4 4 0 1 1 0 8 4 4 0 0 1 0-8Zm0 2a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM5 20v-2a7 7 0 0 1 14 0v2H5Zm2-2h10a5 5 0 0 0-10 0Z',
  // Settings › Stuck tasks (0014): the bell of a flag that needs a look.
  stuck: SHELL_ICON.bell,
} as const;

/** Glyphs drawn as outlines: their holes need the even-odd fill rule. Every place that draws one uses it. */
export const OUTLINED_NAV_ICONS: ReadonlySet<string> = new Set([
  WORKSPACE_NAV_ICONS.inbox,
  WORKSPACE_NAV_ICONS.documents,
  WORKSPACE_NAV_ICONS.activity,
  WORKSPACE_NAV_ICONS.settings,
  WORKSPACE_NAV_ICONS.platforms,
  WORKSPACE_NAV_ICONS.access,
  WORKSPACE_NAV_ICONS.github,
  WORKSPACE_NAV_ICONS.webhooks,
  WORKSPACE_NAV_ICONS.data,
  WORKSPACE_NAV_ICONS.passkeys,
  WORKSPACE_NAV_ICONS.agents,
  SHELL_ICON.bell,
]);
