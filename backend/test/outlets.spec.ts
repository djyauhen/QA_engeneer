import { outletFromCardName } from '../src/ai/materials';
import { assembleOutletReference, captureOutletReference, captureQaSurfaces, clipDocumentRegion } from '../src/ai/outlet-capture';
import { isAllowedOutletUrl, matchNamedOutlet, matchOutlet } from '../src/ai/outlets';

function referenceOutlet(cardName: string) {
  return matchNamedOutlet(outletFromCardName(cardName), cardName);
}

describe('outlet homepage match', () => {
  it('picks NOS from a repeated logo token or from the hostname', () => {
    expect(matchOutlet('NOS NOS NOS Nieuws')).toEqual({ name: 'NOS', url: 'https://nos.nl' });
    expect(matchOutlet('Bron: https://nos.nl/artikel')).toEqual({ name: 'NOS', url: 'https://nos.nl' });
    expect(matchOutlet('nos amis')).toBeNull();
    expect(matchOutlet('NOS')).toBeNull();
  });

  it('prefers the outlet named most often', () => {
    const text = 'NOS NOS NOS. BBC mentioned once.';
    expect(matchOutlet(text)?.name).toBe('NOS');
  });

  it('recognizes a distinctive masthead phrase', () => {
    expect(matchOutlet('Шапка De Telegraaf')).toEqual({ name: 'De Telegraaf', url: 'https://www.telegraaf.nl' });
  });

  it('does not treat the nav word MONDE or the French idiom as Le Monde', () => {
    const samples = [
      'MONDE',
      'ARGENT MONDE',
      'ACTUALITÉS OPINIONS ARGENT MONDE SPECTACLES SPORTS',
      'tout le monde',
      'dans le monde',
      'le monde',
      'Tout le monde',
      'Dans le monde',
      'du monde',
      'au monde',
      'Tout Le Monde',
      'Dans Le Monde',
      'du Le Monde',
      'au Le Monde',
      'de Le Monde',
    ];
    for (const text of samples) expect(matchOutlet(text)).toBeNull();
  });

  it('recognizes Le Journal de Montréal even when an idiom is nearby', () => {
    const journal = { name: 'Le Journal de Montréal', url: 'https://www.journaldemontreal.com' };
    expect(matchOutlet('Le Journal de Montréal')).toEqual(journal);
    expect(matchOutlet('Journal de Montréal')).toEqual(journal);
    expect(matchOutlet('Journal de Montreal')).toEqual(journal);
    expect(matchOutlet('Le Journal de Montreal')).toEqual(journal);
    expect(matchOutlet('https://www.journaldemontreal.com/actualites')).toEqual(journal);
    expect(matchOutlet('tout le monde. Le Journal de Montréal')).toEqual(journal);
    expect(matchOutlet('Le Journal de Montréal dans le monde')).toEqual(journal);
    expect(matchOutlet('Dans le monde puis Journal de Montréal')).toEqual(journal);
    expect(matchOutlet('Tout Le Monde. Journal de Montréal')).toEqual(journal);
  });

  it('recognizes the Le Monde masthead and hostname', () => {
    const monde = { name: 'Le Monde', url: 'https://www.lemonde.fr' };
    expect(matchOutlet('Le Monde')).toEqual(monde);
    expect(matchOutlet('Source https://www.lemonde.fr/article')).toEqual(monde);
    expect(matchOutlet('lemonde.fr')).toEqual(monde);
  });

  it('chooses the reference site from the card outlet field', () => {
    const journal = { name: 'Le Journal de Montréal', url: 'https://www.journaldemontreal.com' };
    const monde = { name: 'Le Monde', url: 'https://www.lemonde.fr' };
    const montreal = 'CA_fr|OD|Attack|Le journal de montreal|Guy Laliberté + Pierre-Yves McSween|250$';
    expect(outletFromCardName(montreal)).toBe('Le journal de montreal');
    expect(referenceOutlet(montreal)).toEqual(journal);
    expect(referenceOutlet('CA_fr|OD|Attack|Journal-de-Montreal|Guy Laliberté + Pierre-Yves McSween|250$')).toEqual(journal);
    expect(referenceOutlet('CA_fr|OD|Attack|Le Monde|Guy Laliberté|250$')).toEqual(monde);
    expect(referenceOutlet('HR|VI|Templ1|Index|Josip Kelemen|250$')).toBeNull();
    expect(referenceOutlet('HR|VI|Le Monde|Index|Josip Kelemen|250$')).toBeNull();
    expect(referenceOutlet('Charles-Emond Le Monde')).toEqual(monde);
    expect(referenceOutlet('FR_Georges_Karam')).toBeNull();
    expect(matchNamedOutlet('Index', 'Le Monde')).toBeNull();
  });

  it('allows only catalog homepages', () => {
    expect(isAllowedOutletUrl('https://nos.nl')).toBe(true);
    expect(isAllowedOutletUrl('https://nos.nl?t=secret')).toBe(false);
    expect(isAllowedOutletUrl('https://nos.nl/')).toBe(true);
    expect(isAllowedOutletUrl('https://www.nos.nl')).toBe(false);
    expect(isAllowedOutletUrl('https://nos.nl/nieuws')).toBe(false);
    expect(isAllowedOutletUrl('https://nos.nl.evil.test')).toBe(false);
    expect(isAllowedOutletUrl('http://nos.nl')).toBe(false);
    expect(isAllowedOutletUrl('https://user:pass@nos.nl')).toBe(false);
    expect(isAllowedOutletUrl('https://www.journaldemontreal.com')).toBe(true);
    expect(isAllowedOutletUrl('https://www.journaldemontreal.com/')).toBe(true);
  });
});

describe('outlet capture guard', () => {
  it('does not launch a browser for an unknown site or an empty chrome path', async () => {
    await expect(
      captureOutletReference({ chromePath: 'C:\\missing\\chrome.exe', outletUrl: 'https://evil.test', standUrl: 'http://127.0.0.1' }),
    ).resolves.toBeNull();
    await expect(
      captureOutletReference({ chromePath: '  ', outletUrl: 'https://nos.nl', standUrl: null }),
    ).resolves.toBeNull();
    await expect(
      captureQaSurfaces({
        chromePath: '  ',
        outletUrl: 'https://nos.nl',
        standUrl: 'http://127.0.0.1/preview/1/index.html?t=secret',
      }),
    ).resolves.toBeNull();
    await expect(
      captureQaSurfaces({ chromePath: 'C:\\missing\\chrome.exe', outletUrl: 'https://evil.test', standUrl: null }),
    ).resolves.toBeNull();
  });

  it('carries the stand header crop when both outlet frames exist', () => {
    const header = Buffer.from('outlet-header');
    const footer = Buffer.from('outlet-footer');
    const landingHeader = Buffer.from('landing-header');
    const landingFooter = Buffer.from('landing-footer');
    expect(assembleOutletReference({ header, footer, landingHeader, landingFooter })).toEqual({
      header,
      footer,
      landingHeader,
      landingFooter,
    });
    expect(assembleOutletReference({ header: null, footer, landingHeader, landingFooter })).toBeNull();
    expect(assembleOutletReference({ header, footer: Buffer.alloc(0), landingHeader, landingFooter })).toBeNull();
  });

  it('clips a region in page coordinates, including content below the viewport', () => {
    expect(clipDocumentRegion({ x: 0, y: 7707, width: 2000, height: 4000 }, 1350)).toEqual({
      x: 0,
      y: 7707,
      width: 1350,
      height: 900,
    });
    expect(clipDocumentRegion({ x: 1400, y: 10, width: 100, height: 100 }, 1350)).toBeNull();
  });
});
