/// <reference types="vite/client" />

import type { OrangeDeskApi } from '../preload/index'

declare global {
  interface Window {
    orangedesk: OrangeDeskApi
  }
}

export {}
