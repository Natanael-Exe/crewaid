import { Logger, Module } from '@nestjs/common';
import { ARTIFACT_STORE } from './artifact-store.js';
import { createArtifactStore, readArtifactStorage } from './artifact-store.config.js';
import { readEdition } from '../common/edition.config.js';

/**
 * Where artifact bytes live, decided once at boot. A production cloud
 * server without R2, or any server with only some of its keys, refuses to
 * start here rather than at its first upload.
 */
function artifactStoreFactory() {
  const choice = readArtifactStorage(process.env, readEdition(process.env));
  const logger = new Logger('ArtifactStoreModule');
  if (choice.kind === 'r2') logger.log(`artifacts are stored in R2 bucket ${choice.bucket}`);
  else if (choice.cloudOutsideProduction)
    logger.warn(
      'cloud edition without R2: artifacts go under ARTIFACT_DIR outside production only',
    );
  else logger.log('artifacts are stored under ARTIFACT_DIR');
  return createArtifactStore(choice);
}

@Module({
  providers: [{ provide: ARTIFACT_STORE, useFactory: artifactStoreFactory }],
  exports: [ARTIFACT_STORE],
})
export class ArtifactStoreModule {}
