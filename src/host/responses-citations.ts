import type { StreamChunk } from "@deepseek-ai/dsh-llm";

interface Annotation { type?: string; url?: string }
interface Part { annotations?: Annotation[] }
interface Item { type?: string; status?: string; content?: Part[] }
export interface ResponsesEvent {
  type?: string;
  annotation?: Annotation;
  part?: Part;
  item?: Item;
  response?: { output?: Item[] };
}

/** pi-ai emits answer text but omits Responses URL annotations from DSH blocks. */
export class ResponsesCitations {
  private readonly links = new Map<string, string>();

  private add(annotation?: Annotation) {
    if (annotation?.type !== "url_citation" || this.links.size >= 32) return;
    const raw = annotation.url;
    if (typeof raw !== "string" || raw.length > 4096 || !/^https?:\/\//i.test(raw)) return;
    if (!URL.canParse(raw)) return;
    const url = new URL(raw);
    if (url.username || url.password || !/^[a-z0-9.-]+$/i.test(url.hostname)) return;
    this.links.set(url.href, url.hostname);
  }

  observe(event: ResponsesEvent) {
    const part = (p?: Part) => {
      if (Array.isArray(p?.annotations)) for (const a of p.annotations) this.add(a);
    };
    const message = (item?: Item) => {
      if (item?.type === "message" && Array.isArray(item.content)) item.content.forEach(part);
    };
    if (event.type === "response.output_text.annotation.added") this.add(event.annotation);
    if (event.type === "response.content_part.done") part(event.part);
    if (event.type === "response.output_item.done") message(event.item);
    if (event.type === "response.completed" && Array.isArray(event.response?.output)) {
      event.response.output.forEach(message);
    }
  }

  // Some endpoints only attach citations to response.completed. Pass deltas
  // through immediately and hold the last text closing chunk until usage.
  // Keep block indices/count intact for pi-ai's replay metadata.
  async *render(chunks: AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
    let pending: Extract<StreamChunk, { type: "block-end" }> | undefined;
    let text = "";
    for await (const chunk of chunks) {
      if (pending) {
        if ((chunk.type === "usage" || chunk.type === "finish") && pending.block.type === "text") {
          const missing: string[] = [];
          for (const [url, host] of this.links) {
            if (!text.includes(url)) missing.push(`[${missing.length + 1} · ${host}](<${url.replaceAll("&", "&amp;")}>)`);
          }
          if (missing.length) {
            const suffix = "\n\n" + missing.join(" · ");
            yield { type: "text-delta", index: pending.index, text: suffix };
            pending = { ...pending, block: { ...pending.block, text: pending.block.text + suffix } };
          }
        }
        yield pending;
        pending = undefined;
      }
      if (chunk.type === "block-end" && chunk.block.type === "text") {
        text += chunk.block.text;
        pending = chunk;
      } else {
        yield chunk;
      }
    }
    if (pending) yield pending;
  }
}
