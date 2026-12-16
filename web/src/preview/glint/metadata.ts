// Adapted from jarredbarber/glint (src/renderer/metadata.ts)

import { escapeHtml } from './html';
import { allowedUrl } from './rehype-content-policy';

export interface RenderMetadataOptions {
  resolveAssetSrc?: (src: string) => string;
}

const DATE_FMT: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
  timeZone: 'UTC',
};

export const formatDate = (rawDate: unknown): string | null => {
  if (!rawDate) return null;
  if (rawDate instanceof Date) {
    return rawDate.toLocaleDateString('en-US', DATE_FMT);
  }
  if (typeof rawDate === 'string') {
    const parsed = new Date(rawDate);
    return Number.isNaN(parsed.getTime()) ? rawDate : parsed.toLocaleDateString('en-US', DATE_FMT);
  }
  return String(rawDate);
};

export const renderMetadata = (
  frontmatter: Record<string, unknown>,
  options: RenderMetadataOptions = {},
): string => {
  const date = formatDate(frontmatter.date);
  const updated = formatDate(frontmatter.updated || frontmatter.modified);
  const author = frontmatter.author as string | undefined;
  const category = frontmatter.category as string | undefined;
  const tags = frontmatter.tags as string[] | string | undefined;
  const description = (frontmatter.description || frontmatter.summary) as string | undefined;
  const readingTime = frontmatter['reading-time'] as string | undefined;
  const validatedImage =
    allowedUrl(frontmatter.image, 'image') ?? allowedUrl(frontmatter.thumbnail, 'image');
  const image = validatedImage
    ? options.resolveAssetSrc
      ? options.resolveAssetSrc(validatedImage)
      : validatedImage
    : undefined;
  const isDraft = frontmatter.draft === true;

  const hasAnyMeta =
    date || author || updated || category || tags || description || readingTime || isDraft;
  if (!hasAnyMeta && !image) return '';

  let html = '';

  if (image) {
    html += `<img class="featured-image" src="${escapeHtml(image)}" alt="Featured image">`;
  }

  if (isDraft) {
    html += '<div class="draft-badge">Draft</div>';
  }

  const metaParts: string[] = [];
  if (date) metaParts.push(`<span class="meta-date">${escapeHtml(date)}</span>`);
  if (updated && updated !== date) {
    metaParts.push(`<span class="meta-updated">Updated ${escapeHtml(updated)}</span>`);
  }
  if (author) metaParts.push(`<span class="meta-author">by ${escapeHtml(author)}</span>`);
  if (category) metaParts.push(`<span class="meta-category">${escapeHtml(category)}</span>`);
  if (readingTime) {
    metaParts.push(`<span class="meta-reading-time">${escapeHtml(readingTime)}</span>`);
  }

  if (metaParts.length > 0) {
    html += `<div class="article-meta">${metaParts.join(' · ')}</div>`;
  }

  if (tags) {
    const tagList = Array.isArray(tags) ? tags : tags.split(',').map((t) => t.trim());
    const tagHtml = tagList.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join('');
    html += `<div class="article-tags">${tagHtml}</div>`;
  }

  if (description) {
    html += `<p class="article-description">${escapeHtml(description)}</p>`;
  }

  return html;
};
