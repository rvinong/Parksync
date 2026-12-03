import { ArrowRight, Home } from 'lucide-react'
import { PageHeader } from '../ui'
import '../styles/customer.css'

export default function NotFoundPage() {
  return <div className="ui-page is-narrow">
    <PageHeader eyebrow="Page not found" title="This page doesn't exist." body="The link may be out of date or mistyped. Try one of these instead." />
    <div className="cu-links">
      <a className="ps-btn ps-btn-primary" href="#/live">Live parking <ArrowRight size={16} /></a>
      <a className="ps-btn ps-btn-ghost" href="#/"><Home size={16} /> Home</a>
    </div>
  </div>
}
