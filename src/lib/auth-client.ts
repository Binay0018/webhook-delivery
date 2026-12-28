"use client";

import { createAuthClient } from "better-auth/react";

/**
 * Browser auth client. Same-origin requests default to /api/auth; OAuth
 * redirects and sign-out are handled by Better Auth.
 */
export const authClient = createAuthClient();
