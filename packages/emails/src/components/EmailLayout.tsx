import type { ReactElement, ReactNode } from 'react';
import {
  Body,
  Column,
  Container,
  Head,
  Html,
  Img,
  Link,
  Preview,
  Row,
  Section,
  Tailwind,
  Text,
  pixelBasedPreset,
} from 'react-email';
import { CREWAID_EMAIL_BRAND, EMAIL_FONT_STACK, EMAIL_PALETTE } from '../brand.js';

export type EmailLayoutProps = {
  readonly preview: string;
  readonly children: ReactNode;
};

const RESPONSIVE_CSS = `
@media only screen and (max-width: 600px) {
  .crewaid-body { padding: 0 !important; }
  .crewaid-body > table > tbody > tr > td { padding: 0 0 32px !important; }
  .crewaid-card { border-top-left-radius: 0 !important; border-top-right-radius: 0 !important; }
  .crewaid-hero > tbody > tr > td { padding: 35px 24px !important; }
  .crewaid-heading { font-size: 27px !important; line-height: 31px !important; letter-spacing: -0.5px !important; }
  .crewaid-security > tbody > tr > td { padding: 22px 20px !important; }
  .crewaid-detail > tbody > tr > td { padding: 35px 24px !important; }
  .crewaid-footer > tbody > tr > td { padding: 28px 24px !important; }
  .crewaid-footer-col { display: block !important; width: 100% !important; text-align: left !important; }
  .crewaid-footer-links { padding-top: 14px !important; }
}
`;

export function EmailLayout({ preview, children }: EmailLayoutProps): ReactElement {
  return (
    <Html lang="en">
      <Head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Arimo:wght@400;700&display=swap"
          rel="stylesheet"
        />
        <style>{RESPONSIVE_CSS}</style>
      </Head>
      <Preview>{preview}</Preview>
      <Tailwind config={{ presets: [pixelBasedPreset] }}>
        <Body
          className="crewaid-body"
          style={{
            margin: 0,
            padding: '24px 0 48px',
            backgroundColor: EMAIL_PALETTE.canvas,
            color: EMAIL_PALETTE.inkPrimary,
            fontFamily: EMAIL_FONT_STACK,
            WebkitFontSmoothing: 'antialiased',
          }}
        >
          <Container
            className="crewaid-card"
            style={{
              width: '100%',
              maxWidth: '560px',
              margin: '0 auto',
              borderTopLeftRadius: '5px',
              borderTopRightRadius: '5px',
              overflow: 'hidden',
              backgroundColor: EMAIL_PALETTE.canvas,
            }}
          >
            {/* Band 1: Black Header */}
            <Section
              style={{
                backgroundColor: EMAIL_PALETTE.black,
                padding: '11px 17px',
              }}
            >
              <Row>
                <Column style={{ width: '42px', verticalAlign: 'middle' }}>
                  <Img
                    src={CREWAID_EMAIL_BRAND.appIconUrl}
                    alt={CREWAID_EMAIL_BRAND.name}
                    width={32}
                    height={32}
                    style={{
                      display: 'block',
                      width: '32px',
                      height: '32px',
                      borderRadius: '7px',
                    }}
                  />
                </Column>
                <Column style={{ verticalAlign: 'middle' }}>
                  <Text
                    style={{
                      margin: 0,
                      fontFamily: EMAIL_FONT_STACK,
                      fontSize: '26px',
                      lineHeight: '26px',
                      fontWeight: 700,
                      letterSpacing: '-1px',
                      color: EMAIL_PALETTE.inkOnBlack,
                    }}
                  >
                    {CREWAID_EMAIL_BRAND.name}
                  </Text>
                </Column>
              </Row>
            </Section>

            {children}

            {/* Band 5: Black Footer */}
            <Section
              className="crewaid-footer"
              style={{
                backgroundColor: EMAIL_PALETTE.black,
                padding: '88px 45px 20px',
              }}
            >
              <Row>
                <Column
                  className="crewaid-footer-col"
                  style={{ verticalAlign: 'bottom', textAlign: 'left' }}
                >
                  <Text
                    style={{
                      margin: 0,
                      fontFamily: EMAIL_FONT_STACK,
                      fontSize: '14px',
                      lineHeight: '18px',
                      fontWeight: 700,
                      letterSpacing: '-0.3px',
                      color: EMAIL_PALETTE.inkOnBlack,
                    }}
                  >
                    &copy; {CREWAID_EMAIL_BRAND.copyrightYear} {CREWAID_EMAIL_BRAND.name} &bull;{' '}
                    <Link
                      href={CREWAID_EMAIL_BRAND.websiteUrl}
                      style={{
                        color: EMAIL_PALETTE.inkOnBlack,
                        textDecoration: 'none',
                      }}
                    >
                      crewaid.io
                    </Link>
                  </Text>
                </Column>
                <Column
                  className="crewaid-footer-col crewaid-footer-links"
                  style={{ verticalAlign: 'bottom', textAlign: 'right' }}
                >
                  <Link
                    href={CREWAID_EMAIL_BRAND.privacyUrl}
                    style={{
                      fontFamily: EMAIL_FONT_STACK,
                      fontSize: '11px',
                      lineHeight: '14px',
                      fontWeight: 400,
                      color: EMAIL_PALETTE.inkOnBlack,
                      textDecoration: 'none',
                    }}
                  >
                    Privacy
                  </Link>
                  <Link
                    href={CREWAID_EMAIL_BRAND.termsUrl}
                    style={{
                      fontFamily: EMAIL_FONT_STACK,
                      fontSize: '11px',
                      lineHeight: '14px',
                      fontWeight: 400,
                      color: EMAIL_PALETTE.inkOnBlack,
                      textDecoration: 'none',
                      marginLeft: '12px',
                    }}
                  >
                    Terms of Service
                  </Link>
                </Column>
              </Row>
            </Section>
          </Container>
        </Body>
      </Tailwind>
    </Html>
  );
}
