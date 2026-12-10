export interface Resource {
  value: string;
  etag: string; // strong ETag like '"v1"' or weak ETag like 'W/"v1"'
  version: number;
}

export interface HttpResponse {
  status: 200 | 404 | 412;
  etag?: string;
  value?: string;
}

function stripWeak(tag: string): string {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}

export class ResourceStore {
  private items = new Map<string, Resource>();

  putInitial(id: string, value: string, weak = false): Resource {
    const etag = weak ? 'W/"v1"' : '"v1"';
    const res = { value, etag, version: 1 };
    this.items.set(id, res);
    return { ...res };
  }

  get(id: string, ifMatch?: string): HttpResponse {
    const current = this.items.get(id);
    if (!current) return { status: 404 };
    if (ifMatch !== undefined && ifMatch !== '*') {
      const tags = ifMatch.split(',').map((s) => s.trim());
      if (!tags.some((t) => stripWeak(t) === stripWeak(current.etag))) {
        return { status: 412 };
      }
    }
    return { status: 200, etag: current.etag, value: current.value };
  }

  async conditionalPut(id: string, ifMatch: string | undefined, newValue: string): Promise<HttpResponse> {
    const current = this.items.get(id);

    if (ifMatch !== undefined) {
      if (ifMatch === '*') {
        if (!current) return { status: 412 };
      } else {
        if (!current) return { status: 412 };
        const tags = ifMatch.split(',').map((s) => s.trim());
        const matched = tags.some((t) => stripWeak(t) === stripWeak(current.etag));
        if (!matched) return { status: 412 };
      }
    }

    // Simulate async persistence / validation latency before committing
    await Promise.resolve();

    const nextVersion = (current?.version ?? 0) + 1;
    const next: Resource = {
      value: newValue,
      etag: `"v${nextVersion}"`,
      version: nextVersion,
    };
    this.items.set(id, next);
    return { status: 200, etag: next.etag, value: next.value };
  }
}
