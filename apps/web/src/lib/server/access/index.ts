import { createServerFn } from "@tanstack/react-start";
import { runEffect } from "@/lib/server/runtime";
import { requireAuth } from "@/lib/server/session/require-auth";
import {
  AccessTokenIdInput,
  CreateAccessTokenInput,
  handleCreateAccessToken,
  handleGetAccessTokens,
  handleRevokeAccessToken,
} from "./tokens";

export const getAccessTokens = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(runEffect(handleGetAccessTokens));

export const createAccessToken = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(CreateAccessTokenInput)
  .handler(runEffect(handleCreateAccessToken));

export const revokeAccessToken = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(AccessTokenIdInput)
  .handler(runEffect(handleRevokeAccessToken));
