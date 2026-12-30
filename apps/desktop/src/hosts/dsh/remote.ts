import type {
  TypertRemoteCodecSpec,
  TypertRemoteMethodSpec,
} from "@deepseek-ai/dsh-typert-protocol";
import { createTypertRemoteInfo } from "@deepseek-ai/dsh-typert-protocol/remote-info";
import { z } from "zod";

export const packageName = "zentao-workbench";
export const namespace = "zentaoWorkbench";

function panelMethod(): TypertRemoteMethodSpec {
  const codec = (typeSymbol: string, schema: z.ZodType): TypertRemoteCodecSpec => ({
    mode: "strict",
    typeSymbol: `${packageName}#${typeSymbol}`,
    create: () => schema,
  });
  const input = codec("panelRequest", z.json());
  return {
    service: namespace,
    invocation: { kind: "direct" },
    parameters: [{ name: "message", source: "json", codec: input, strictCodec: input }],
    result: codec("panelEvents", z.array(z.json())),
  };
}

export const remoteInfo = createTypertRemoteInfo(
  {
    package: packageName,
    methods: {
      [`${namespace}/panel`]: panelMethod(),
    },
  },
  z,
);
