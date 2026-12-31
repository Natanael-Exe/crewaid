import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, Patch, Put } from '@nestjs/common';
import {
  SetProviderCredentialBodySchema,
  UpdateUserSettingsBodySchema,
  type DecisionStatusResponse,
  type Principal,
  type SetProviderCredentialBody,
  type UpdateUserSettingsBody,
  type UserSettingsResponse,
} from '@crewaid/shared';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { ProviderConnectionsService } from './provider-connections.service.js';

/**
 * `GET /settings`, `PATCH /settings`, and decision-layer configuration routes.
 *
 * No `@OwnedResource` marker and no exemption entry needed: none of these
 * routes carry an id in their path. Ownership IS the `where: { userId }`
 * clause on the principal's own row.
 */
@Controller('settings')
export class SettingsController {
  constructor(
    @Inject(ProviderConnectionsService) private readonly providers: ProviderConnectionsService,
  ) {}

  @Get()
  async get(@CurrentUser() principal: Principal): Promise<UserSettingsResponse> {
    return { settings: await this.providers.settings(principal.userId) };
  }

  @Patch()
  async update(
    @Body({ schema: UpdateUserSettingsBodySchema }) body: UpdateUserSettingsBody,
    @CurrentUser() principal: Principal,
  ): Promise<UserSettingsResponse> {
    return { settings: await this.providers.updateSettings(principal.userId, body) };
  }

  @Get('decision')
  decisionStatus(@CurrentUser() principal: Principal): Promise<DecisionStatusResponse> {
    return this.providers.decisionStatus(principal.userId);
  }

  @Put('decision/credential')
  @HttpCode(HttpStatus.NO_CONTENT)
  async setDecisionCredential(
    @Body({ schema: SetProviderCredentialBodySchema }) body: SetProviderCredentialBody,
    @CurrentUser() principal: Principal,
  ): Promise<void> {
    await this.providers.setDecisionCredential(principal.userId, body.apiKey);
  }

  @Delete('decision/credential')
  @HttpCode(HttpStatus.NO_CONTENT)
  async clearDecisionCredential(@CurrentUser() principal: Principal): Promise<void> {
    await this.providers.clearDecisionCredential(principal.userId);
  }
}
