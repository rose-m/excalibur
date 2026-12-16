import type { OperationContext } from "../auth/context.js";

export type HttpEnv = {
  Bindings: { incoming?: import("node:http").IncomingMessage };
  Variables: {
    context: OperationContext;
  };
};
