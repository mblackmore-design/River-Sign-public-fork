import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { frameAncestorsFor } from "@/lib/embed-origin";

const DEFAULT_PERMISSIONS_POLICY = [
  "accelerometer=()",
  "camera=()",
  "geolocation=()",
  "gyroscope=()",
  "microphone=()",
  "payment=()",
  "publickey-credentials-get=()",
  "serial=()",
  "usb=()",
].join(", ");

function isProductionEnvironment() {
  return process.env.NODE_ENV === "production";
}

function buildContentSecurityPolicy(frameAncestors: string) {
  const directives: Array<[name: string, sources: Array<string | false>]> = [
    ["default-src", ["'self'"]],
    ["base-uri", ["'self'"]],
    ["frame-ancestors", [frameAncestors]],
    ["form-action", ["'self'"]],
    ["object-src", ["'none'"]],
    ["img-src", ["'self'", "data:", "blob:"]],
    ["font-src", ["'self'", "data:"]],
    [
      "connect-src",
      [
        "'self'",
        // The field editor reads the just-uploaded PDF back from a blob: URL.
        "blob:",
      ],
    ],
    ["frame-src", ["'none'"]],
    ["worker-src", ["'self'", "blob:"]],
    ["style-src", ["'self'", "'unsafe-inline'"]],
    [
      "script-src",
      [
        "'self'",
        "'unsafe-inline'",
        !isProductionEnvironment() && "'unsafe-eval'",
      ],
    ],
  ];

  return directives
    .map(
      ([name, sources]) =>
        `${name} ${sources.filter((source) => source !== false).join(" ")}`,
    )
    .join("; ");
}

function applySecurityHeaders(
  response: NextResponse,
  pathname: string,
  searchParams: URLSearchParams,
) {
  // Only an embedded signing page may be framed, and only by the site its
  // link names (see src/lib/embed-origin.ts). Everything else, never.
  const frameAncestors = frameAncestorsFor(pathname, searchParams);

  response.headers.set(
    "Content-Security-Policy",
    buildContentSecurityPolicy(frameAncestors),
  );
  response.headers.set("Permissions-Policy", DEFAULT_PERMISSIONS_POLICY);
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  response.headers.set("X-Content-Type-Options", "nosniff");

  if (frameAncestors === "'none'") {
    response.headers.set("X-Frame-Options", "DENY");
  }

  if (isProductionEnvironment()) {
    response.headers.set(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains",
    );
  }

  if (
    !pathname.startsWith("/sign/") &&
    !pathname.startsWith("/embed/sign/") &&
    !pathname.startsWith("/api/signing/") &&
    !pathname.startsWith("/api/download/") &&
    !pathname.startsWith("/download/")
  ) {
    return response;
  }

  response.headers.set("Referrer-Policy", "no-referrer");
  response.headers.set("X-Robots-Tag", "noindex, nofollow");

  if (!response.headers.has("Cache-Control")) {
    response.headers.set("Cache-Control", "private, no-store");
  }

  return response;
}

// The sign-in and sign-up pages send someone already signed in on to their
// documents themselves (redirectIfSignedIn), after asking the auth server.
// This proxy does not: the cookie cache can still vouch for a session for a
// few minutes after it was ended or passed the install's session limits,
// and trusting it here would bounce that visitor between /login and
// /dashboard until it ran out.

export function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  return applySecurityHeaders(
    NextResponse.next(),
    pathname,
    request.nextUrl.searchParams,
  );
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml).*)",
  ],
};
