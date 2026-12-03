import { lazy, Suspense } from 'react'
import Landing, { describeFeed, type Target } from './Landing'
import { LiveParkingPage, PortalShell } from './Portal'
import { navigate, useRoute } from './hooks/useRoute'
import { useParking } from './hooks/useSupabaseParking'
import { useSession } from './hooks/useSession'
import ReservePage from './customer/ReservePage'
import MyReservationsPage from './customer/MyReservationsPage'
import AccountPage from './customer/AccountPage'
import SignInPage from './customer/SignInPage'
import OperatorSignIn from './customer/OperatorSignIn'
import AboutPage from './customer/AboutPage'
import NotFoundPage from './customer/NotFoundPage'
import { Loading, Toaster } from './ui'

const ConsoleApp = lazy(() => import('./console/ConsoleApp'))
const PATHS: Record<Target, string> = { home: '/', availability: '/live', reserve: '/reserve', lookup: '/reservations', about: '/about' }

export default function App() {
  const route = useRoute()
  const parking = useParking()
  const { session, loading } = useSession()
  const feedProps = { backendStatus: parking.status, realtime: parking.realtime, syncedAt: parking.syncedAt }
  const ready = parking.status === 'demo' || parking.status === 'connected'
  const go = (view: Target) => navigate(PATHS[view])
  // One "Login" entry point that becomes the right destination once signed in.
  const login = session?.isAdmin ? { label: 'Console', to: '/console' } : session ? { label: 'Account', to: '/account' } : { label: 'Login', to: '/login' }
  const [root, sub] = route.segments

  if (root === 'console') {
    if (loading) return <div className="ps"><Loading label="Checking your session…" /></div>
    if (!session?.isAdmin) return <><PortalShell current="console" {...feedProps} onNavigate={go} onLogin={() => navigate(login.to)} loginLabel={login.label}><OperatorSignIn session={session} /></PortalShell><Toaster /></>
    return <><Suspense fallback={<div className="ps"><Loading label="Opening the operator console…" /></div>}>
      <ConsoleApp section={sub} ctx={{ slots: parking.slots, parkingReady: ready, feed: describeFeed(parking.status, parking.realtime, parking.syncedAt), backendStatus: parking.status, session }} />
    </Suspense><Toaster /></>
  }

  if (route.path === '/') return <><Landing slots={parking.slots} {...feedProps} onNavigate={go} onLogin={() => navigate(login.to)} loginLabel={login.label} /><Toaster /></>

  const current = root === 'live' ? 'availability' : root === 'reservations' ? 'lookup' : root === 'account' || root === 'login' ? 'login' : root
  const page = root === 'live' ? <LiveParkingPage slots={parking.slots} {...feedProps} onReserve={slotId => navigate(slotId ? `/reserve?slot=${slotId}` : '/reserve')} />
    : root === 'reserve' ? <ReservePage slots={parking.slots} ready={ready} session={session} preselect={route.query.get('slot')} />
    : root === 'reservations' ? <MyReservationsPage session={session} sessionLoading={loading} />
    : root === 'account' ? <AccountPage session={session} sessionLoading={loading} />
    : root === 'login' ? <SignInPage session={session} next={route.query.get('next')} mode={route.query.get('mode') === 'signup' ? 'signup' : 'signin'} />
    : root === 'about' ? <AboutPage />
    : <NotFoundPage />
  return <><PortalShell current={current} {...feedProps} onNavigate={go} onLogin={() => navigate(login.to)} loginLabel={login.label}>{page}</PortalShell><Toaster /></>
}
