// Resolve the three host-provided modules to local stubs (Node >= 22.15).
import { registerHooks } from 'node:module'

const map = {
  '@hermes/plugin-sdk': new URL('./stubs/sdk.mjs', import.meta.url).href,
  react: new URL('./stubs/react.mjs', import.meta.url).href,
  'react/jsx-runtime': new URL('./stubs/jsx-runtime.mjs', import.meta.url).href
}

registerHooks({
  resolve(specifier, context, next) {
    if (specifier in map) return { url: map[specifier], shortCircuit: true }
    return next(specifier, context)
  }
})
