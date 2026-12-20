/**
 * @file web/src/hooks/viewCatalog.js
 * @description Single source of truth for the routable view ids (deep-link fix,
 * design §2.1 / review S1-2). urlState.constants.js derives VALID_VIEWS from it,
 * and test/view-catalog.test.js guards Header.jsx / CommandPalette.jsx / App.jsx
 * render branches against it so the view set can never drift again.
 *
 * 📖 Plain JS with zero imports so node --test can import it directly.
 */
export const VIEW_IDS = new Set([
  'dashboard',
  'settings',
  'analytics',
  'recommend',
  'router',
  'router-v2',
  'help',
  'changelog',
  'playground',
  'install-endpoints',
  'installed-models',
])
