import type { StreamChunk } from "@deepseek-ai/dsh-llm";
interface Annotation {
    type?: string;
    url?: string;
}
interface Part {
    annotations?: Annotation[];
}
interface Item {
    type?: string;
    status?: string;
    content?: Part[];
}
export interface ResponsesEvent {
    type?: string;
    annotation?: Annotation;
    part?: Part;
    item?: Item;
    response?: {
        output?: Item[];
    };
}
/** pi-ai emits answer text but omits Responses URL annotations from DSH blocks. */
export declare class ResponsesCitations {
    private readonly links;
    private add;
    observe(event: ResponsesEvent): void;
    render(chunks: AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk>;
}
export {};
