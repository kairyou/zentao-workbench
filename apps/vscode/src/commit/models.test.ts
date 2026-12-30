import { expect, it, vi } from "vitest";
import { listModels, normalizeModelField } from "./models";

it.each(["chat-completions", "responses", "anthropic"] as const)(
  "lists %s models with its protocol headers without a generation request",
  async (protocol) => {
    const request = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            data: [{ id: "beta" }, { id: "alpha" }, { id: "beta" }, { name: "invalid" }],
          }),
        ),
    );
    expect(
      await listModels(
        { baseUrl: "http://gateway.example/v1", model: "", protocol },
        "fake-key",
        new AbortController().signal,
        request,
      ),
    ).toMatchObject({
      models: [
        { value: "alpha", id: "alpha" },
        { value: "beta", id: "beta" },
      ],
      skipped: 1,
    });
    expect(request.mock.calls[0]?.[0]).toBe("http://gateway.example/v1/models");
    const init = request.mock.calls[0]?.[1];
    expect(init?.body).toBeUndefined();
    expect(init?.redirect).toBe("error");
    expect(init?.headers).toHaveProperty(protocol === "anthropic" ? "x-api-key" : "Authorization");
  },
);
it("offers manual entry without leaking upstream errors", async () => {
  const request = vi.fn<typeof fetch>(async () => new Response("secret upstream", { status: 404 }));
  await expect(
    listModels(
      { baseUrl: "http://gateway.example/v1", model: "", protocol: "responses" },
      "fake",
      new AbortController().signal,
      request,
    ),
  ).rejects.toThrow("手动填写");
  expect(request).toHaveBeenCalledTimes(1);
});
it("accepts custom field names, defaults blanks to id and reads only own string values", async () => {
  expect(normalizeModelField(" ")).toBe("id");
  expect(() => normalizeModelField(12)).toThrow();
  const request = vi.fn<typeof fetch>(
    async () =>
      new Response(
        JSON.stringify({
          data: [{ id: "original", deployment_name: "custom-route" }, { id: "missing" }],
        }),
      ),
  );
  const config = {
    baseUrl: "http://gateway.example/v1",
    model: "",
    protocol: "responses" as const,
  };
  expect(
    await listModels(
      { ...config, modelField: " deployment_name " },
      "fake",
      new AbortController().signal,
      request,
    ),
  ).toMatchObject({ models: [{ value: "custom-route", id: "original" }], skipped: 1 });
  expect(
    (
      await listModels(
        { ...config, modelField: "constructor" },
        "fake",
        new AbortController().signal,
        request,
      )
    ).models,
  ).toEqual([]);
});
it("uses route names without falling back to id or request_model and reports skipped rows", async () => {
  const request = vi.fn<typeof fetch>(
    async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "vendor/demo-model",
              route_name: "route-demo-model",
              request_model: "vendor/demo-model",
            },
            { id: "id-only" },
            { id: "empty", route_name: " " },
            { id: "duplicate", route_name: "route-demo-model" },
          ],
        }),
      ),
  );
  const result = await listModels(
    {
      baseUrl: "http://gateway.example/v1",
      model: "",
      protocol: "responses",
      modelField: "route_name",
    },
    "fake",
    new AbortController().signal,
    request,
  );
  expect(result).toMatchObject({
    models: [{ value: "route-demo-model", id: "vendor/demo-model" }],
    skipped: 2,
  });
  expect(result.fields.find((entry) => entry.field === "route_name")).toEqual({
    field: "route_name",
    example: "route-demo-model",
    models: result.models,
    skipped: 2,
  });
});

it("discovers valid string fields across rows even when the selected field is missing", async () => {
  const request = vi.fn<typeof fetch>(
    async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "first",
              created: 123,
              metadata: { name: "hidden" },
              empty: " ",
              bad: "line\nbreak",
            },
            null,
            ["array-value"],
            { id: "second", route_name: "route-two", " spaced ": "invalid-field" },
          ],
        }),
      ),
  );
  const result = await listModels(
    {
      baseUrl: "https://gateway.example/v1",
      model: "",
      protocol: "responses",
      modelField: "unknown",
    },
    "fake",
    new AbortController().signal,
    request,
  );
  expect(result.models).toEqual([]);
  expect(result.skipped).toBe(4);
  expect(result.fields).toEqual([
    {
      field: "id",
      example: "first",
      models: [
        { value: "first", id: "first" },
        { value: "second", id: "second" },
      ],
      skipped: 2,
    },
    {
      field: "route_name",
      example: "route-two",
      models: [{ value: "route-two", id: "second" }],
      skipped: 3,
    },
  ]);
  expect(request).toHaveBeenCalledTimes(1);
});
