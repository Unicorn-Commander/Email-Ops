import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { PatsController } from './pats.controller';
import { PatService } from './pat.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { KeycloakStrategy } from './strategies/keycloak.strategy';
import { ExplicitCredentialGuard } from './guards/explicit-credential.guard';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { WorkspaceModule } from '../common/workspace/workspace.module';
import { KeycloakBrokerService } from './keycloak-broker.service';
import { AccountLinkService } from './account-link.service';
import { CalendarCoreClient } from '../calendar/core.client';

@Module({
  imports: [
    WorkspaceModule,
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: async (configService: ConfigService) => ({
        secret: configService.get('JWT_SECRET'),
        signOptions: {
          expiresIn: configService.get('JWT_EXPIRES_IN', '1d'),
        },
      }),
      inject: [ConfigService],
    }),
  ],
  controllers: [AuthController, PatsController],
  providers: [
    AuthService,
    JwtStrategy,
    KeycloakStrategy,
    KeycloakBrokerService,
    AccountLinkService,
    CalendarCoreClient,
    PatService,
    JwtAuthGuard,
    ExplicitCredentialGuard,
  ],
  exports: [
    AuthService,
    JwtModule,
    JwtAuthGuard,
    ExplicitCredentialGuard,
    KeycloakBrokerService,
    AccountLinkService,
    CalendarCoreClient,
    PatService,
  ],
})
export class AuthModule {}
