// Test stub for @clerk/nextjs client hooks (auth is enforced server-side; not under test here).
export const useClerk = () => ({ signOut: cb => cb && cb(), openSignIn() {}, openUserProfile() {} });
export const useUser = () => ({ isLoaded: true, isSignedIn: true, user: { id: 'owner' } });
export const useAuth = () => ({ isLoaded: true, isSignedIn: true, userId: 'owner' });
export const SignedIn = ({ children }) => children;
export const SignedOut = () => null;
export const UserButton = () => null;
