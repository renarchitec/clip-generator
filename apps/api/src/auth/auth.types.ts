import type { UserRole } from '@clipper/shared';

/** Pengguna terautentikasi yang ditempel guard ke request. */
export interface AuthUser {
  id: string;
  email: string;
  name: string | null;
  role: UserRole;
  authProvider: string;
  avatarUrl: string | null;
}

/** Cara request diautentikasi: cookie/Bearer sesi login, atau token API `dc_…`. */
export type AuthKind = 'session' | 'api_token';

declare module 'express' {
  interface Request {
    user?: AuthUser;
    authKind?: AuthKind;
  }
}
