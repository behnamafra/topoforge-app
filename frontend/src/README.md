# Frontend source layout (9.8.0)

| Folder | What is in it |
|---|---|
| `App.jsx` | The page: state that several parts share, the layout, and the hooks below |
| `AppModals.jsx` | Every dialog of the page (opened and closed through App's state) |
| `api/` | `client.js` (fetch with the session token), `request.js` (`makeApi('/discovery')`, `getJson`) |
| `components/` | Shared pieces: `layout/` (top bar, sidebar, activity bar), `auth/`, `icons/`, `ui/styles.js` |
| `features/topology/` | The canvas (`canvas/`), its dialogs (`modals/`) and hooks (`hooks/`: mouse and keyboard, pan/zoom per site, layers, export, navigation, node actions) |
| `features/discovery/` | Device Discovery dialog and its tabs, `useDiscoveryUi` |
| `features/configs/` | Configuration archive tab |
| `features/zabbix/` | Zabbix settings, item mapping, `useZabbix` (snapshot, link traffic) |
| `features/ping/` | `usePing` (status, settings) |
| `features/netbox/` | NetBox settings |
| `features/admin/` | Users, audit log |
| `features/webssh/` | Web-SSH terminal and settings, `useWebSsh` |
| `hooks/` | App-wide hooks: auth, idle sign-out, topology data, undo/redo |
| `utils/` | Pure helpers: `time.js` (ago, when, day, timeLeft), geometry, layout, export |
| `constants/` | Sizes and colours of the canvas |

Checks: `npx oxlint src`, `npm run build`.
