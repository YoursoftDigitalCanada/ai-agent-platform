import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import type { FastifyRequest } from "fastify";
import type { JwtPayload } from "../../modules/auth/auth.types";

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FastifyRequest & { user?: unknown }>();
    const rawHeader = request.headers.authorization;
    const header = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : null;

    if (!token) {
      throw new UnauthorizedException("Missing bearer token");
    }

    try {
      const payload = await this.jwtService.verifyAsync<JwtPayload & { tokenUse?: string }>(token, {
        secret: this.config.getOrThrow<string>("jwt.accessSecret"),
      });
      if (
        payload.tokenUse === "admin" ||
        !payload.userId ||
        !payload.organizationId ||
        !payload.email ||
        !["OWNER", "ADMIN", "MEMBER"].includes(payload.role)
      ) {
        throw new UnauthorizedException("Invalid tenant token");
      }
      request.user = payload;
    } catch {
      throw new UnauthorizedException("Invalid or expired token");
    }
    return true;
  }
}
