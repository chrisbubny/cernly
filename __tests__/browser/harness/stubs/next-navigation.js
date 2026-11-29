// Test stub for next/navigation. The slug and query come from window.__HARNESS__.
const cfg = () => (typeof window !== 'undefined' && window.__HARNESS__) || {};
export const useParams = () => ({ slug: cfg().slug });
export const useSearchParams = () => new URLSearchParams(cfg().search || '');
export const useRouter = () => ({ push: u => { (window.__NAV__ ||= []).push(u); }, replace() {}, back() {}, refresh() {}, prefetch() {} });
export const usePathname = () => `/report/${cfg().slug}`;
