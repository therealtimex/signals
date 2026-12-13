/** A standalone reply must identify exactly one source post in its audited spine. */
export function xReplySourceId(sources: readonly { kind: string; url?: string }[]) {
  const ids = new Set(sources.flatMap(source => {
    if (source.kind !== "url" || !source.url) return [];
    const match = /^https:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/(?:\w+|i\/web)\/status\/(\d+)(?:[/?#].*)?$/i.exec(source.url);
    return match ? [match[1]] : [];
  }));
  return ids.size === 1 ? [...ids][0] : null;
}
