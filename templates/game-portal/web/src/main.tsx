import { StrictMode } from 'react'
import { createRoot, hydrateRoot } from 'react-dom/client'
import { App } from './App'
import './styles/globals.css'

const rootEl = document.getElementById('root')
if (rootEl) {
  const tree = (
    <StrictMode>
      <App />
    </StrictMode>
  )
  if (rootEl.firstElementChild) {
    hydrateRoot(rootEl, tree)
  } else {
    createRoot(rootEl).render(tree)
  }
}
