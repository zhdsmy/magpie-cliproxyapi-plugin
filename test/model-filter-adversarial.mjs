import plugin from "../index.ts";

const { catalog, modelFilter } = JSON.parse(process.argv[2]);
const baseURL = "https://cpa.example.invalid";

globalThis.fetch = async (_url, init) => {
  const headers = new Headers(init?.headers);
  if (headers.has("anthropic-version")) {
    return Response.json({
      data: catalog.map(id => ({ id, type: "model", display_name: "Name " + id })),
      has_more: false,
    });
  }
  return Response.json({
    object: "list",
    data: catalog.map(id => ({ id, object: "model", owned_by: "anthropic" })),
  });
};

const models = await (await plugin()).provider.models({}, {
  auth: { type: "api", key: "test-biz-key-filter-LEAKCHECK", metadata: { baseURL, modelFilter } },
});
process.stdout.write(JSON.stringify(Object.keys(models)));
