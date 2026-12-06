import { SetMetadata, type CustomDecorator } from '@nestjs/common';

export const FRESH_SESSION = 'crewaid:fresh-session';
export const RequireFreshSession = (): CustomDecorator<string> => SetMetadata(FRESH_SESSION, true);
