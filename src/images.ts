import { createHash } from 'node:crypto';
import type { ImageContent } from '@earendil-works/pi-ai';
import { formatDimensionNote, resizeImage, type ExtensionContext, type ToolResultEvent } from '@earendil-works/pi-coding-agent';
import { isImage, ref } from './core/images.ts';
import { isMime, type Store } from './core/store.ts';

/** Kept images fit 2048 px on the long side and ~1.5 MB (2 MB as base64), re-encoded as JPEG 85 only when they don't already. */
export const IMAGE_LIMITS = { maxWidth: 2048, maxHeight: 2048, maxBytes: 2 * 1024 * 1024, jpegQuality: 85 };

const hash = (image: ImageContent) => createHash('sha256').update(image.data).digest('hex').slice(0, 16);
/** How a message's image reads in memory: named by the image as the message holds it, before any shrinking, so it always gets the same name. */
export const imageRef = (image: ImageContent) => ref(hash(image));

/** Pi's resizer leaves small images alone and returns null if it can't decode. */
function shrink(image: ImageContent, limits = IMAGE_LIMITS) {
  return resizeImage(Buffer.from(image.data, 'base64'), image.mimeType, limits);
}

/** Pi normalizes tool results again after this hook. Fit both limits in one pass so the
 * coordinate note describes the original screenshot, not an intermediate resize. */
export async function shrinkToolImages(event: ToolResultEvent, ctx: ExtensionContext) {
  if (!Array.isArray(event.content) || !event.content.some(isImage)) return;
  const model = ctx.model?.inputLimits?.images?.resize;
  const limits = {
    ...IMAGE_LIMITS,
    maxWidth: Math.min(IMAGE_LIMITS.maxWidth, model?.maxWidth ?? 2000),
    maxHeight: Math.min(IMAGE_LIMITS.maxHeight, model?.maxHeight ?? 2000),
    maxBytes: Math.min(IMAGE_LIMITS.maxBytes, model?.maxBytes ?? Infinity),
  };
  const content: ToolResultEvent['content'] = [];
  let changed = false;
  for (const block of event.content) {
    const resized = isImage(block) && await shrink(block, limits);
    if (!resized || !resized.wasResized) { content.push(block); continue; }
    changed = true;
    content.push({ ...block, data: resized.data, mimeType: resized.mimeType });
    if (resized.width !== resized.originalWidth || resized.height !== resized.originalHeight) {
      const note = formatDimensionNote(resized);
      if (note) content.push({ type: 'text', text: note });
    }
  }
  // Pi drops structured content when an extension replaces content alone.
  if (changed) return { content, structuredContent: event.structuredContent };
}

/** Keeps each image of a message's content in the store, once per distinct image, shrunk to IMAGE_LIMITS. */
export async function saveImages(store: Store, content: unknown) {
  if (!Array.isArray(content)) return;
  for (const image of content.filter(isImage)) {
    const name = hash(image);
    if (await store.image(name)) continue;
    const kept = await shrink(image) ?? image;
    if (isMime(kept.mimeType)) await store.putImage(name, kept.mimeType, Buffer.from(kept.data, 'base64'));
  }
}
