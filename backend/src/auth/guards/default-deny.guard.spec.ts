import 'reflect-metadata';
import { Controller, ExecutionContext, Get, UnauthorizedException, UseGuards } from '@nestjs/common';
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  MODULE_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { APP_GUARD } from '@nestjs/core';
import { AppModule } from '../../app.module';
import { Public } from '../../common/decorators/public.decorator';
import { JwtAuthGuard } from './jwt-auth.guard';
import { classifyRouteAccess, DefaultDenyGuard } from './default-deny.guard';

type Ctor = new (...args: never[]) => unknown;

/** Every controller reachable from AppModule (static + dynamic modules). */
async function collectControllers(root: unknown): Promise<Ctor[]> {
  const seen = new Set<unknown>();
  const controllers = new Set<Ctor>();
  const visit = async (entry: any) => {
    // Dynamic modules may be promises (ConfigModule.forRoot).
    const resolved = await (entry?.forwardRef ? entry.forwardRef() : entry);
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    const moduleClass = typeof resolved === 'function' ? resolved : resolved.module;
    if (typeof moduleClass !== 'function') return;
    const dynamic = typeof resolved === 'function' ? {} : resolved;
    for (const controller of [
      ...(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, moduleClass) ?? []),
      ...(dynamic.controllers ?? []),
    ]) {
      controllers.add(controller);
    }
    for (const imported of [
      ...(Reflect.getMetadata(MODULE_METADATA.IMPORTS, moduleClass) ?? []),
      ...(dynamic.imports ?? []),
    ]) {
      await visit(imported);
    }
  };
  await visit(root);
  return [...controllers];
}

function routesOf(controller: Ctor): Array<{ name: string; handler: unknown }> {
  const proto = controller.prototype as Record<string, unknown>;
  return Object.getOwnPropertyNames(proto)
    .filter((name) => name !== 'constructor' && typeof proto[name] === 'function')
    .filter((name) => Reflect.getMetadata(METHOD_METADATA, proto[name] as object) !== undefined)
    .map((name) => ({ name: `${controller.name}.${name}`, handler: proto[name] }));
}

describe('default-deny route gate (Kit F87)', () => {
  let controllers: Ctor[] = [];
  let routes: Array<{ name: string; handler: unknown; controller: Ctor }> = [];
  beforeAll(async () => {
    controllers = await collectControllers(AppModule);
    routes = controllers.flatMap((controller) =>
      routesOf(controller).map((route) => ({ ...route, controller })),
    );
  });

  it('sees the real route table', () => {
    expect(controllers.length).toBeGreaterThan(30);
    expect(routes.length).toBeGreaterThan(150);
    expect(controllers.every((c) => Reflect.getMetadata(PATH_METADATA, c) !== undefined)).toBe(true);
  });

  it('every route is either behind an authenticating guard or explicitly @Public()', () => {
    const unprotected = routes
      .filter((route) => classifyRouteAccess(route.handler, route.controller) === 'unprotected')
      .map((route) => route.name);
    expect(unprotected).toEqual([]);
  });

  it('the anonymous surface is exactly the reviewed list (adding one is a visible diff)', () => {
    const anonymous = routes
      .filter((route) => classifyRouteAccess(route.handler, route.controller) === 'public')
      .map((route) => route.name)
      .sort();
    expect(anonymous).toEqual(
      [
        'AuthController.localLogin',
        'AuthController.localLoginEnabled',
        'AuthController.logout',
        'HealthController.check',
        'HealthController.liveness',
        'HealthController.readiness',
        'MailAutoconfigController.autodiscover',
        'MailAutoconfigController.thunderbirdVhost',
        'MailAutoconfigController.thunderbirdWellKnown',
        'McpManifestController.manifest',
        'McpManifestController.wellKnown',
        'OAuthDiscoveryController.optionsMcp',
        'OAuthDiscoveryController.optionsRoot',
        'OAuthDiscoveryController.getRootMetadata',
        'OAuthDiscoveryController.getMcpMetadata',
        'UnsubscribeController.oneClick',
        'UnsubscribeController.page',
      ].sort(),
    );
  });

  it('AppModule registers DefaultDenyGuard as an APP_GUARD', () => {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AppModule) as any[];
    expect(
      providers.some((p) => p?.provide === APP_GUARD && p?.useClass === DefaultDenyGuard),
    ).toBe(true);
  });

  describe('classification', () => {
    class FeatureFlagGuard {
      canActivate() {
        return true;
      }
    }
    @Controller('forgotten')
    class ForgottenController {
      @Get() open() {}
      @Get('flag') @UseGuards(FeatureFlagGuard) flagOnly() {}
      @Get('pub') @Public() pub() {}
      @Get('jwt') @UseGuards(JwtAuthGuard) jwt() {}
    }
    @Controller('fenced')
    @UseGuards(JwtAuthGuard)
    class FencedController {
      @Get() list() {}
    }
    const context = (controller: Ctor, method: string) =>
      ({
        getType: () => 'http',
        getClass: () => controller,
        getHandler: () => (controller.prototype as Record<string, unknown>)[method],
      }) as unknown as ExecutionContext;

    it('refuses (401) a route with no guard, and one with only a non-auth guard', () => {
      const guard = new DefaultDenyGuard();
      expect(Reflect.getMetadata(GUARDS_METADATA, ForgottenController.prototype.flagOnly)).toEqual([
        FeatureFlagGuard,
      ]);
      expect(() => guard.canActivate(context(ForgottenController, 'open'))).toThrow(
        UnauthorizedException,
      );
      expect(() => guard.canActivate(context(ForgottenController, 'flagOnly'))).toThrow(
        UnauthorizedException,
      );
    });

    it('lets @Public() and authenticating-guard routes through to their own guards', () => {
      const guard = new DefaultDenyGuard();
      expect(guard.canActivate(context(ForgottenController, 'pub'))).toBe(true);
      expect(guard.canActivate(context(ForgottenController, 'jwt'))).toBe(true);
      expect(guard.canActivate(context(FencedController, 'list'))).toBe(true);
    });
  });
});
