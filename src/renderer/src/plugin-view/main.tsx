import * as React from 'react'
import * as ReactDOM from 'react-dom'
import * as JsxRuntime from 'react/jsx-runtime'
import * as ReactDOMClient from 'react-dom/client'
import { createRoot } from 'react-dom/client'
import '@/styles.css'
import * as UiKit from '@/plugin-kit/exports'
import { allIcons } from '@/plugin-kit/icons'
import { applySystemTheme } from '@/lib/utils'
import { panelReact } from '@shared/panelReact'
import { PluginViewApp } from './PluginViewApp'
import * as Runtime from './runtime'

// Some libraries carry their own copy of React's development reconciler (react-three-fiber does), which
// reads fields only React's development build has. They start as below there; production React never
// reads them, so adding them changes nothing else.
const internals = (React as unknown as Record<string, Record<string, unknown> | undefined>)
  .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
if (internals) {
  const devDefaults = {
    actQueue: null,
    asyncTransitions: 0,
    isBatchingLegacy: false,
    didScheduleLegacyUpdate: false,
    didUsePromise: false,
    thrownErrors: [],
    getCurrentStack: null,
    recentlyCreatedOwnerStacks: 0
  }
  for (const [name, value] of Object.entries(devDefaults)) if (!(name in internals)) internals[name] = value
}

// Modules a compiled panel bundle imports (PANEL_MODULES in src/main/plugins/ui/compile.ts): every library shares this React.
Object.assign(window, {
  __llamarun: {
    react: panelReact(React),
    'react/jsx-runtime': JsxRuntime,
    // Libraries built against the development runtime get the same elements (React's production build leaves jsxDEV out).
    'react/jsx-dev-runtime': { Fragment: JsxRuntime.Fragment, jsxDEV: (type: React.ElementType, props: object, key?: React.Key) => JsxRuntime.jsx(type, props, key) },
    'react-dom': ReactDOM,
    'react-dom/client': ReactDOMClient,
    '@llamarun/ui': {
      ...UiKit,
      // Loaded before a panel's bundle runs (TsxView in PluginViewApp.tsx).
      get icons() {
        return allIcons
      }
    },
    '@llamarun/plugin': Runtime
  }
})

applySystemTheme()
createRoot(document.getElementById('root')!).render(<PluginViewApp />)
