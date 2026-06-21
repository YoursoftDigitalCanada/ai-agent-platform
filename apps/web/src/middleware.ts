import { NextResponse, type NextRequest } from "next/server";

const ADMIN_HOST = "admin-agent.zodo.ca";

export function middleware(request: NextRequest) {
  const host = request.headers.get("host")?.split(":")[0] ?? "";
  const path = request.nextUrl.pathname;
  const isAdminPath = path === "/admin" || path.startsWith("/admin/") || path === "/admin-login";
  const isAdminHost = host === ADMIN_HOST || host === "localhost";

  if (host === ADMIN_HOST && path === "/") {
    return NextResponse.redirect(new URL("/admin", request.url));
  }

  if (isAdminPath && !isAdminHost) {
    return NextResponse.redirect(new URL("/forbidden", request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/", "/admin/:path*", "/admin-login"],
};
