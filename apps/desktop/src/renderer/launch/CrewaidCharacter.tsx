import armUrl from '@crewaid/brand/assets/mascots/crewaid-arm.webp';
import bodyUrl from '@crewaid/brand/assets/mascots/crewaid-body.webp';
import sparksUrl from '@crewaid/brand/assets/mascots/crewaid-sparks.webp';

/**
 * The character from the app icon, out of its box. Three layers cut from one
 * picture, so its arm can wave while the rest of it stands there breathing.
 *
 * Decorative: the words under it carry the meaning.
 */
export function CrewaidCharacter({ waving }: { readonly waving: boolean }) {
  const layer = { width: 680, height: 580 };
  return (
    <svg viewBox="0 0 680 580" aria-hidden className="crewaid-character" data-waving={waving}>
      <image href={sparksUrl} className="crewaid-character-sparks" {...layer} />
      <g className="crewaid-character-figure">
        <image href={armUrl} className="crewaid-character-arm" {...layer} />
        <image href={bodyUrl} {...layer} />
      </g>
    </svg>
  );
}
