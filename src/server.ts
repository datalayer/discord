import {
  answerHealth,
  type ReadinessChecks,
} from "@datalayer/agent-runtimes/lib/portable/hosts";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

/** A route's handler: it answers the request itself. */
export type Route = (
  request: IncomingMessage,
  response: ServerResponse,
) => Promise<void>;

/**
 * Routes by `"<METHOD> <path>"`, the path without its query. A segment of
 * the path may be a parameter (`/datalayer/deliveries/:hostUid`,
 * `/datalayer/deliveries/:hostUid/post`): it matches one non-empty, plain
 * segment, handed to the route as `request.params`.
 */
export type Routes = Readonly<Record<string, Route>>;

const PLAIN_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

/** The route for a request, and its parameters when the route names some. */
export function routeOf(
  routes: Routes,
  method: string | undefined,
  path: string,
): { route: Route; params?: Record<string, string> } | undefined {
  const exact = routes[`${method} ${path}`];
  if (exact) return { route: exact };
  const segments = path.split("/");
  for (const [key, route] of Object.entries(routes)) {
    const [keyMethod, keyPath = ""] = key.split(" ");
    if (keyMethod !== method || !keyPath.includes("/:")) continue;
    const pattern = keyPath.split("/");
    if (pattern.length !== segments.length) continue;
    const params: Record<string, string> = {};
    const matches = pattern.every((part, at) => {
      const segment = segments[at] ?? "";
      if (!part.startsWith(":")) return part === segment;
      if (!PLAIN_SEGMENT.test(segment)) return false;
      params[part.slice(1)] = segment;
      return true;
    });
    if (matches) return { params, route };
  }
  return undefined;
}

/**
 * The service's HTTP server: `/healthz` and `/readyz`
 * on every role; the ingress adds each application's interactions (`POST
 * /discord/interactions/:applicationId`, DC-102), the install of an
 * application a person brings (`POST /discord/apps/install`) and
 * Datalayer's signed routes (`POST /datalayer/deliveries/:hostUid`, DC-301,
 * with its `/post` and `/place`).
 * Anything else is 404; a route that throws answers 500 and says nothing
 * more.
 */
export function createHttpServer(
  checks: ReadinessChecks,
  routes: Routes = {},
  onError: (error: unknown) => void = () => {},
): Server {
  return createServer((request, response) => {
    if (answerHealth(checks, request, response)) return;
    const path = (request.url ?? "/").split("?")[0] ?? "/";
    const found = routeOf(routes, request.method, path);
    if (!found) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "not found" }));
      return;
    }
    if (found.params)
      (
        request as IncomingMessage & { params?: Record<string, string> }
      ).params = found.params;
    found.route(request, response).catch((error: unknown) => {
      onError(error);
      if (!response.headersSent) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "internal error" }));
      } else response.end();
    });
  });
}
