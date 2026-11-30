import { toNextJsHandler } from "better-auth/next-js";

/** Initialize authentication only when a request reaches this route. */
export const { GET, POST, PUT, PATCH, DELETE } = toNextJsHandler(
  async (request) => {
    const { auth } = await import("@/backend/authentication/auth");
    return auth.handler(request);
  },
);
