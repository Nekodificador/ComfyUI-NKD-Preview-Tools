/**
 * What a viewer input is showing, in words a compositor recognises: the file it was loaded
 * from when there is one upstream (`SH010_plate`), otherwise the title of the node that feeds
 * it (`Klein Edit`). Same walk as `%source%` in nkd_video.py, but on the live graph.
 */

const MEDIA_FILE = /\.(mp4|mov|webm|mkv|avi|m4v|gif|webp|png|jpe?g|exr|tiff?|dpx)(\s*\[\w+\])?$/i;

const stem = (value: string): string =>
  value.replace(/\s*\[\w+\]$/, "").split(/[\\/]/).pop()!.replace(/\.[^.]+$/, "");

export function sourceName(node: any, inputName: string): string | null {
  const graph = node?.graph;
  const linkOf = (n: any, name?: string) => {
    const inputs = (n?.inputs || []).filter((i: any) => i.link != null && (!name || i.name === name));
    return inputs.map((i: any) => graph?.links?.get?.(i.link) ?? graph?.links?.[i.link]).filter(Boolean);
  };
  const first = linkOf(node, inputName)[0];
  if (!first) return null;
  const direct = graph.getNodeById(first.origin_id);
  // Breadth first, so with two plates in a comp the one wired most directly wins.
  const queue = [direct];
  const seen = new Set<number>();
  while (queue.length && seen.size < 64) {
    const n = queue.shift();
    if (!n || seen.has(n.id)) continue;
    seen.add(n.id);
    const file = (n.widgets || []).find((w: any) => typeof w.value === "string" && MEDIA_FILE.test(w.value));
    if (file) return stem(file.value);
    for (const l of linkOf(n)) queue.push(graph.getNodeById(l.origin_id));
  }
  return direct?.title || direct?.type || null;
}
