import { t } from './ui';
import { frenchTypography } from './typography';

type MdNode = {
  type: string;
  url?: string;
  alt?: string | null;
  title?: string | null;
  value?: string;
  children?: MdNode[];
};

const shots = new Set([
  'desk',
  'record',
  'catalogue',
  'holds',
  'settings',
  'opac-loans',
  'deposits',
  'acquisitions',
  'weeding',
  'inventory',
  'patrons',
  'transits',
]);

function escapeAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function figure(locale: 'fr' | 'en', name: string, alt: string, caption: string): string {
  const text = locale === 'fr' ? frenchTypography : (value: string) => value;
  const safeCaption = escapeAttr(text(caption || alt));
  const desktopAlt = escapeAttr(t(locale, 'shot.altDesktop', { alt: text(alt) }));
  const mobileAlt = escapeAttr(t(locale, 'shot.altMobile', { alt: text(alt) }));
  const openDesktop = escapeAttr(t(locale, 'shot.openDesktop', { alt: text(alt) }));
  const openMobile = escapeAttr(t(locale, 'shot.openMobile', { alt: text(alt) }));
  const desktopLabel = escapeAttr(t(locale, 'shot.desktop'));
  const mobileLabel = escapeAttr(t(locale, 'shot.mobile'));
  const light = `/screens/${locale}/light/${name}.webp`;
  const dark = `/screens/${locale}/dark/${name}.webp`;
  const lightMobile = `/screens/${locale}/light/${name}-mobile.webp`;
  const darkMobile = `/screens/${locale}/dark/${name}-mobile.webp`;
  return `<figure class="shot" data-shot-group="${name}">
<div class="shot-pair">
<a class="shot-open shot-open-desktop" href="${light}" data-shot data-variant="desktop" data-alt="${desktopAlt}" data-caption="${safeCaption}" data-light="${light}" data-dark="${dark}" data-light-mobile="${lightMobile}" data-dark-mobile="${darkMobile}" aria-label="${openDesktop}">
<span class="shot-device">${desktopLabel}</span>
<picture>
<source srcset="${dark}" media="(prefers-color-scheme: dark)" type="image/webp" />
<img src="${light}" alt="${desktopAlt}" width="1440" height="900" loading="lazy" decoding="async" />
</picture>
</a>
<a class="shot-open shot-open-mobile" href="${lightMobile}" data-shot data-variant="mobile" data-alt="${mobileAlt}" data-caption="${safeCaption}" data-light="${light}" data-dark="${dark}" data-light-mobile="${lightMobile}" data-dark-mobile="${darkMobile}" aria-label="${openMobile}">
<span class="shot-device">${mobileLabel}</span>
<picture>
<source srcset="${darkMobile}" media="(prefers-color-scheme: dark)" type="image/webp" />
<img src="${lightMobile}" alt="${mobileAlt}" width="780" height="1688" loading="lazy" decoding="async" />
</picture>
</a>
</div>
<figcaption>${safeCaption}</figcaption>
</figure>`;
}

function localeFrom(source: string): 'fr' | 'en' | null {
  if (source.includes('/docs/fr/') || source.includes('/dev/fr/') || source.includes('\\docs\\fr\\') || source.includes('\\dev\\fr\\')) {
    return 'fr';
  }
  if (source.includes('/docs/en/') || source.includes('/dev/en/') || source.includes('\\docs\\en\\') || source.includes('\\dev\\en\\')) {
    return 'en';
  }
  return null;
}

/** Turn `![alt](screen:desk "caption")` into the existing lightbox screenshot. */
export function remarkScreenshots() {
  return (tree: MdNode, file: { path?: string; history?: string[] }) => {
    const source = String(file.path ?? file.history?.[0] ?? '');
    const locale = localeFrom(source);
    if (!locale) return;
    if (!source.includes('/content/docs/') && !source.includes('/content/dev/') && !source.includes('\\content\\docs\\') && !source.includes('\\content\\dev\\')) {
      return;
    }
    const visit = (node: MdNode) => {
      const children = node.children;
      if (!children) return;
      for (let index = 0; index < children.length; index += 1) {
        const child = children[index];
        if (child.type === 'paragraph' && child.children?.length === 1 && child.children[0].type === 'image') {
          const image = child.children[0];
          const url = image.url ?? '';
          if (url.startsWith('screen:')) {
            const name = url.slice('screen:'.length);
            if (shots.has(name)) {
              children[index] = {
                type: 'html',
                value: figure(locale, name, image.alt ?? '', image.title ?? ''),
              };
              continue;
            }
          }
        }
        visit(child);
      }
    };
    visit(tree);
  };
}
