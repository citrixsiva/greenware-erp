import { lazy, Suspense, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth, useCan } from './lib/auth';
import { Shell } from './components/Shell';
import { EmptyState, LoadingState } from './components/ui';
import Login from './pages/Login';
import ChangePassword, { ForcedPasswordChange } from './pages/ChangePassword';

const Pipeline = lazy(() => import('./pages/Pipeline'));
const Enquiries = lazy(() => import('./pages/Enquiries'));
const Enquiry360 = lazy(() => import('./pages/Enquiry360'));
const Procurement = lazy(() => import('./pages/Procurement'));
const ProcurementDetail = lazy(() => import('./pages/ProcurementDetail'));
const Estimation = lazy(() => import('./pages/Estimation'));
const EstimationDetail = lazy(() => import('./pages/EstimationDetail'));
const Quotations = lazy(() => import('./pages/Quotations'));
const QuotationBuilder = lazy(() => import('./pages/QuotationBuilder'));
const PriceHistory = lazy(() => import('./pages/PriceHistory'));
const DealDesk = lazy(() => import('./pages/DealDesk'));
const LeadDetail = lazy(() => import('./pages/LeadDetail'));
const Campaigns = lazy(() => import('./pages/Campaigns'));
const Customers = lazy(() => import('./pages/Customers'));
const Suppliers = lazy(() => import('./pages/Suppliers'));
const Products = lazy(() => import('./pages/Products'));
const Reports = lazy(() => import('./pages/Reports'));
const Approvals = lazy(() => import('./pages/Approvals'));
const Admin = lazy(() => import('./pages/Admin'));
const Tickets = lazy(() => import('./pages/Tickets'));
const TicketDetail = lazy(() => import('./pages/TicketDetail'));
const Contracts = lazy(() => import('./pages/Contracts'));
const ContractDetailPage = lazy(() => import('./pages/Contracts').then((m) => ({ default: m.ContractDetailPage })));
const Licences = lazy(() => import('./pages/Licences'));
const LicenceDetailPage = lazy(() => import('./pages/Licences').then((m) => ({ default: m.LicenceDetailPage })));
const Vendors = lazy(() => import('./pages/Vendors'));
const Knowledge = lazy(() => import('./pages/Knowledge'));
const KbArticle = lazy(() => import('./pages/Knowledge').then((m) => ({ default: m.KbArticle })));
const KbEditor = lazy(() => import('./pages/Knowledge').then((m) => ({ default: m.KbEditor })));
const SlaSettings = lazy(() => import('./pages/SlaSettings'));
const Orders = lazy(() => import('./pages/Orders'));
const OrderDetail = lazy(() => import('./pages/Orders').then((m) => ({ default: m.OrderDetail })));
const Projects = lazy(() => import('./pages/Projects'));
const ProjectDetailPage = lazy(() => import('./pages/Projects').then((m) => ({ default: m.ProjectDetailPage })));
const Timesheets = lazy(() => import('./pages/Timesheets'));

/** The route renders only if the user holds the permission; otherwise a plain explanation, never a blank page. */
function Gate({ perm, children }: { perm: string; children: ReactNode }) {
  const can = useCan(perm);
  if (!can) {
    return (
      <div className="panel">
        <EmptyState title="Not available to your role" hint={`This screen needs the “${perm}” permission. Ask an administrator if you should have it.`} />
      </div>
    );
  }
  return <>{children}</>;
}

function Home() {
  const { user } = useAuth();
  const order: [string, string][] = [
    ['enquiries.view', '/pipeline'],
    ['leads.view', '/deal-desk'],
    ['procurement_requests.view', '/procurement'],
    ['technical_estimations.view', '/estimation'],
    ['quotations.view', '/quotations'],
    ['price_history.view', '/price-history'],
    ['tickets.view', '/tickets'],
    ['customers.view', '/customers'],
    ['reports.view', '/reports'],
    ['admin.view', '/admin'],
  ];
  const first = order.find(([k]) => user?.permissions[k] !== undefined);
  return first ? <Navigate to={first[1]} replace /> : <EmptyState title="Welcome" hint="Your role has no screens assigned yet. Ask an administrator." />;
}

function Protected() {
  const { user, booting } = useAuth();
  const loc = useLocation();
  if (booting) return <div style={{ padding: 32 }}><LoadingState label="Restoring your session" /></div>;
  if (!user) return <Navigate to="/login" replace state={{ from: loc.pathname + loc.search }} />;
  if (user.mustChangePassword) return <ForcedPasswordChange />;
  return <Shell />;
}

export default function App() {
  return (
    <Suspense fallback={<div style={{ padding: 32 }}><LoadingState /></div>}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route element={<Protected />}>
          <Route index element={<Home />} />
          <Route path="pipeline" element={<Gate perm="enquiries.view"><Pipeline /></Gate>} />
          <Route path="enquiries" element={<Gate perm="enquiries.view"><Enquiries /></Gate>} />
          <Route path="enquiries/:id" element={<Gate perm="enquiries.view"><Enquiry360 /></Gate>} />
          <Route path="procurement" element={<Gate perm="procurement_requests.view"><Procurement /></Gate>} />
          <Route path="procurement/:id" element={<Gate perm="procurement_requests.view"><ProcurementDetail /></Gate>} />
          <Route path="estimation" element={<Gate perm="technical_estimations.view"><Estimation /></Gate>} />
          <Route path="estimation/:id" element={<Gate perm="technical_estimations.view"><EstimationDetail /></Gate>} />
          <Route path="quotations" element={<Gate perm="quotations.view"><Quotations /></Gate>} />
          <Route path="quotations/:id" element={<Gate perm="quotations.view"><QuotationBuilder /></Gate>} />
          <Route path="price-history" element={<Gate perm="price_history.view"><PriceHistory /></Gate>} />
          <Route path="deal-desk" element={<Gate perm="leads.view"><DealDesk /></Gate>} />
          <Route path="deal-desk/:id" element={<Gate perm="leads.view"><LeadDetail /></Gate>} />
          <Route path="campaigns" element={<Gate perm="campaigns.view"><Campaigns /></Gate>} />
          <Route path="customers" element={<Gate perm="customers.view"><Customers /></Gate>} />
          <Route path="suppliers" element={<Gate perm="suppliers.view"><Suppliers /></Gate>} />
          <Route path="products" element={<Gate perm="products.view"><Products /></Gate>} />
          <Route path="reports" element={<Gate perm="reports.view"><Reports /></Gate>} />
          <Route path="approvals" element={<Gate perm="quotations.approve"><Approvals /></Gate>} />
          <Route path="orders" element={<Gate perm="customer_pos.view"><Orders /></Gate>} />
          <Route path="orders/:id" element={<Gate perm="customer_pos.view"><OrderDetail /></Gate>} />
          <Route path="projects" element={<Gate perm="projects.view"><Projects /></Gate>} />
          <Route path="projects/:id" element={<Gate perm="projects.view"><ProjectDetailPage /></Gate>} />
          <Route path="timesheets" element={<Gate perm="projects.view"><Timesheets /></Gate>} />
          <Route path="tickets" element={<Gate perm="tickets.view"><Tickets /></Gate>} />
          <Route path="tickets/:id" element={<Gate perm="tickets.view"><TicketDetail /></Gate>} />
          <Route path="contracts" element={<Gate perm="contracts.view"><Contracts /></Gate>} />
          <Route path="contracts/:id" element={<Gate perm="contracts.view"><ContractDetailPage /></Gate>} />
          <Route path="licences" element={<Gate perm="licences.view"><Licences /></Gate>} />
          <Route path="licences/:id" element={<Gate perm="licences.view"><LicenceDetailPage /></Gate>} />
          <Route path="vendors" element={<Gate perm="licences.view"><Vendors /></Gate>} />
          <Route path="kb" element={<Gate perm="knowledge.view"><Knowledge /></Gate>} />
          <Route path="kb/new" element={<Gate perm="knowledge.create"><KbEditor /></Gate>} />
          <Route path="kb/:id" element={<Gate perm="knowledge.view"><KbArticle /></Gate>} />
          <Route path="kb/:id/edit" element={<Gate perm="knowledge.edit"><KbEditor /></Gate>} />
          <Route path="sla" element={<Gate perm="tickets.view"><SlaSettings /></Gate>} />
          <Route path="account/password" element={<ChangePassword />} />
          <Route path="admin" element={<Gate perm="admin.view"><Admin /></Gate>} />
          <Route path="*" element={<EmptyState title="Page not found" hint="Use the navigation on the left." />} />
        </Route>
      </Routes>
    </Suspense>
  );
}
