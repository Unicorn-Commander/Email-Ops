import { SetMetadata } from '@nestjs/common';

/** Metadata key JwtAuthGuard and DefaultDenyGuard both read. */
export const IS_PUBLIC_KEY = 'isPublic';

/**
 * Marks a controller or handler as deliberately anonymous. With the
 * default-deny APP_GUARD, a route that carries neither this marker nor a
 * recognised authenticating guard is refused, so "public" is always a visible
 * decision in the source, never the silent result of a forgotten @UseGuards.
 */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
