// Browser harness: renders the PRODUCTION report client (app/report/[slug]/ReportClient.js,
// which includes the production GuidedFix drawer). Only Next routing and Clerk client hooks
// are stubbed; all data arrives through fetch('/api/…'), which Playwright intercepts.
import { createRoot } from 'react-dom/client';
import ReportClient from '@/app/report/[slug]/ReportClient.js';

const cfg = window.__HARNESS__ || {};
createRoot(document.getElementById('root')).render(
  <ReportClient isPro={cfg.isPro ?? true} userName="Test Owner" userAvatar={null} />
);
