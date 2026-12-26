import App from './App'
import { isRelayAppShell } from './api/transport'
import { RelayWatermark } from './components/common/RelayWatermark'

export default function WebApp() {
  const watermark = isRelayAppShell() && document.querySelector('meta[name="halo-relay-watermark"]')
  return (
    <>
      <App />
      {watermark && <RelayWatermark />}
    </>
  )
}
