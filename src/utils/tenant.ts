/**
 * A tenant id the caller has been proven to have access to.
 *
 * It is a plain string at runtime. The brand exists only for the compiler: services and the vector
 * store accept `AuthorizedTenant`, and only two functions produce one (middlewares/auth.ts), one
 * per kind of caller: `authorizeTenant` for the API keys of /v1 and `authorizeAdminTenant` for
 * the sessions of the admin panel. A route that forgets the access check therefore does not
 * compile.
 */
export type AuthorizedTenant = string & { readonly __brand: "AuthorizedTenant" };

export const TENANT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
