// Minimal stand-in for @hermes/plugin-sdk: enough for plugin.js to import.
const mkAtom = v => {
  const subs = new Set()
  return {
    get: () => v,
    set: n => { v = n; subs.forEach(f => f(v)) },
    subscribe: f => { subs.add(f); f(v); return () => subs.delete(f) },
    listen: f => { subs.add(f); return () => subs.delete(f) }
  }
}
export const atom = mkAtom
export const computed = () => mkAtom(undefined)
export const Codicon = () => null
export const SearchField = () => null
export const ConfirmDialog = () => null
export const ContextMenu = () => null
export const ContextMenuContent = () => null
export const ContextMenuItem = () => null
export const ContextMenuSeparator = () => null
export const ContextMenuTrigger = () => null
export const PALETTE_AREA = 'palette'
export const KEYBINDS_AREA = 'keybinds'
export const ROUTES_AREA = 'routes'
export const SIDEBAR_NAV_AREA = 'sidebar.nav'
export const profileColor = name => (!name || name === 'default' ? null : `hsl(${name.length * 40} 68% 58%)`)
export const profileColorSoft = (c, p = 16) => `color-mix(in srgb, ${c} ${p}%, transparent)`
export const useQuery = () => ({})
export const useQueryClient = () => ({})
export const useValue = a => a.get()
export const host = {
  state: {
    focusedStoredSessionId: mkAtom(null),
    focusedSessionProfile: mkAtom('default'),
    profile: mkAtom('default'),
    connectionId: mkAtom('local')
  },
  sessions: { pin: () => {} },
  revealPane: () => {},
  paneVisibility: () => mkAtom(false),
  profileRoutes: async () => [],
  listPersistedSessions: async () => ({ sessions: [] }),
  requestProfile: async () => ({ sessions: [] }),
  openSession: async () => {}
}
