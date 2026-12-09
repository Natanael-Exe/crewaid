import { Body, Controller, Delete, HttpCode, Inject, Post, Res } from '@nestjs/common';
import {
  ConfirmAccountActionBodySchema,
  LEGACY_RESET_ITEMS,
  ResetAccountBodySchema,
  type ConfirmAccountActionBody,
  type Principal,
  type ResetAccountBody,
} from '@crewaid/shared';
import { auth } from '../auth/better-auth.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequireFreshSession } from '../auth/fresh-session.decorator.js';
import { expiredSessionCookies } from '../auth/session-cookies.js';
import { AccountService } from './account.service.js';

@Controller('account')
@RequireFreshSession()
export class AccountController {
  constructor(@Inject(AccountService) private readonly accounts: AccountService) {}

  @Post('reset')
  @HttpCode(204)
  reset(
    @CurrentUser() principal: Principal,
    @Body({ schema: ResetAccountBodySchema }) body: ResetAccountBody,
  ): Promise<void> {
    return this.accounts.reset(principal.userId, body.email, body.items ?? LEGACY_RESET_ITEMS);
  }

  @Delete()
  @HttpCode(204)
  async remove(
    @CurrentUser() principal: Principal,
    @Body({ schema: ConfirmAccountActionBodySchema }) body: ConfirmAccountActionBody,
    @Res({ passthrough: true }) response: { append(name: string, values: string[]): void },
  ): Promise<void> {
    await this.accounts.remove(principal.userId, body.email);
    const { authCookies } = await auth.$context;
    response.append('Set-Cookie', expiredSessionCookies(authCookies));
  }
}
