import { createGalaxyContext } from "@galaxyproject/galaxy-ops/browser";
import { HttpError } from "@galaxyproject/orbit-browser/agent";

type Answer = (method: string, path: string, body: unknown) => unknown;

export function fakeGalaxyContext(answer: Answer, baseUrl = "http://galaxy.test") {
  const base = baseUrl.replace(/\/+$/, "");
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = decodeURIComponent(request.url.slice(base.length + 1));
    const body = request.method === "GET" ? undefined : await request.json();
    let status = 200;
    let reply: unknown;
    try {
      reply = await answer(request.method, path, body);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      status = error.status;
      reply = { err_msg: error.message, err_code: error.status * 1000 };
    }
    return new Response(JSON.stringify(reply ?? null), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return createGalaxyContext({ baseUrl: base, apiKey: "k", fetchImpl: fetchImpl as typeof fetch });
}
